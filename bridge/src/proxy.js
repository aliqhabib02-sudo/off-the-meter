/**
 * Optional: reach WhatsApp through an HTTP proxy, for a machine that has no
 * direct route to the internet. Off unless WA_MCP_PROXY=1.
 *
 * What it does, and all it does: open a TCP connection to the one proxy named
 * in the environment, ask it (HTTP CONNECT) for a tunnel to a WhatsApp host on
 * port 443, and run TLS through that tunnel to WhatsApp itself.
 *
 *   - The proxy is asked for WhatsApp hostnames and nothing else. A request for
 *     any other host, or any other port, is refused here before the proxy is
 *     contacted at all.
 *   - The TLS session ends at WhatsApp, not at the proxy, and is checked
 *     against the public certificate authorities that ship with Node only. A
 *     proxy that opens the traffic and re-signs it is refused, even when its
 *     own authority has been added to this machine or to NODE_EXTRA_CA_CERTS.
 *   - There is no fallback. If the proxy is down, refuses, or answers with
 *     anything but a tunnel, the connection fails; nothing is ever dialled
 *     directly (egress.js allows no direct destination in this mode).
 *   - The proxy's address and credentials are never written anywhere: errors
 *     carry a fixed description and, at most, the proxy's status code.
 */
import https from 'node:https';
import tls from 'node:tls';
import { Readable } from 'node:stream';
import { isWhatsAppHost } from './egress.js';

/** Where the address is read from, in this order. NO_PROXY is not consulted: with the switch on, everything goes through the proxy. */
export const PROXY_VARIABLES = ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
const CONNECT_TIMEOUT_MS = 20_000;
const ANSWER_MAX = 16 * 1024;

/**
 * The proxy to use, from the standard environment variables.
 * Throws an Error whose message is safe to print: it names the variable, never its value.
 */
export function proxyFromEnv(env = process.env) {
  const source = PROXY_VARIABLES.find(v => typeof env[v] === 'string' && env[v].trim());
  if (!source) throw new Error('WA_MCP_PROXY=1 but neither HTTPS_PROXY nor ALL_PROXY is set');
  const unreadable = () => new Error(`the proxy address in ${source} could not be read`);
  const raw = env[source].trim();
  let u, user, pass;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
    user = decodeURIComponent(u.username); pass = decodeURIComponent(u.password);
  } catch { throw unreadable(); }
  if (u.protocol !== 'http:') throw new Error(`the proxy in ${source} is not an http:// proxy; only HTTP CONNECT proxies are supported`);
  const host = u.hostname.replace(/^\[(.*)\]$/, '$1');
  const port = u.port ? Number(u.port) : 80;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || /[\x00-\x1f\x7f]/.test(user + pass)) throw unreadable();
  const proxy = { host, port, source };
  // Not enumerable: it does not show up if the object is ever printed or serialised.
  Object.defineProperty(proxy, 'authorization', {
    value: user || pass ? `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` : null, enumerable: false });
  return Object.freeze(proxy);
}

const DESCRIPTION = {
  PROXY_UNREACHABLE: 'the proxy could not be reached',
  PROXY_TIMEOUT: 'the proxy did not answer in time',
  PROXY_CLOSED: 'the proxy closed the connection without opening a tunnel',
  PROXY_BAD_ANSWER: 'the proxy gave an answer that is not a tunnel',
  PROXY_REFUSED: 'the proxy refused to open the tunnel',
};
const failure = (code, status) => {
  const e = new Error(status ? `${DESCRIPTION[code]} (HTTP ${status})` : DESCRIPTION[code]);
  e.code = code;
  if (status) e.status = status;
  return e;
};
const notWhatsApp = () => Object.assign(new Error('blocked: not a WhatsApp destination'), { code: 'EGRESS_BLOCKED' });
const hostOf = h => (typeof h === 'string' ? h.toLowerCase().replace(/\.$/, '') : '');
const CERTIFICATE_PROBLEM = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|ALTNAME/;

/**
 * @param proxy           from proxyFromEnv()
 * @param connectToProxy  () => net.Socket being connected to the proxy — the one capability egress.js hands out
 * @param ca              certificate authorities WhatsApp's certificate must chain to. Default: Node's bundled
 *                        public ones. Tests pass their own to reach a stand-in server; the bridge passes nothing.
 * @param onBlock         (host) => void, told when something other than a WhatsApp host was asked for
 * @param onResult        (code, status) => void: 'ok', a PROXY_* code, or 'PROXY_TLS'. For one status line, no details.
 * @returns { open, agent, fetch }
 */
export function createTunnel({ proxy, connectToProxy, ca = tls.rootCertificates, timeoutMs = CONNECT_TIMEOUT_MS, onBlock = () => {}, onResult = () => {} }) {
  const report = (...a) => { try { onResult(...a); } catch { /* reporting must not break a connection */ } };
  const blocked = what => { try { onBlock(String(what).slice(0, 80)); } catch { /* same */ } return notWhatsApp(); };

  /** A raw tunnel to `host`:443. Resolves with the socket once the proxy has answered 2xx. */
  function open(host, port = 443) {
    return new Promise((resolve, reject) => {
      const h = hostOf(host);
      if (!isWhatsAppHost(h) || Number(port) !== 443) return reject(blocked(h ? `${h}:${port}` : 'no host'));
      let sock;
      try { sock = connectToProxy(); } catch { report('PROXY_UNREACHABLE'); return reject(failure('PROXY_UNREACHABLE')); }
      let answer = Buffer.alloc(0), settled = false;
      const settle = err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.off('data', onData); sock.off('error', onError); sock.off('close', onClose);
        if (err) { sock.on('error', () => {}); sock.destroy(); report(err.code, err.status); reject(err); }
        else { report('ok'); resolve(sock); }
      };
      const timer = setTimeout(() => settle(failure('PROXY_TIMEOUT')), timeoutMs);
      const onError = () => settle(failure('PROXY_UNREACHABLE'));
      const onClose = () => settle(failure('PROXY_CLOSED'));
      const onData = chunk => {
        answer = Buffer.concat([answer, chunk]);
        const end = answer.indexOf('\r\n\r\n');
        if (end < 0) { if (answer.length > ANSWER_MAX) settle(failure('PROXY_BAD_ANSWER')); return; }
        const status = /^HTTP\/1\.[01] (\d{3})(?: |\r\n)/.exec(answer.subarray(0, end + 2).toString('latin1'))?.[1];
        if (!status) return settle(failure('PROXY_BAD_ANSWER'));
        if (status[0] !== '2') return settle(failure('PROXY_REFUSED', Number(status)));
        // TLS speaks first, so a proxy has nothing to say after its answer. Anything more is not a tunnel.
        if (answer.length !== end + 4) return settle(failure('PROXY_BAD_ANSWER'));
        sock.pause();
        settle(null);
      };
      sock.on('data', onData); sock.on('error', onError); sock.on('close', onClose);
      sock.once('connect', () => {
        sock.write(`CONNECT ${h}:443 HTTP/1.1\r\nHost: ${h}:443\r\n` +
          (proxy.authorization ? `Proxy-Authorization: ${proxy.authorization}\r\n` : '') + '\r\n');
      });
    });
  }

  /** For the WhatsApp socket and for downloads: every connection is a tunnel with TLS to WhatsApp inside it. */
  const agent = new https.Agent({ keepAlive: false });
  let trusted = null;      // built once: which authorities may vouch for WhatsApp
  agent.createConnection = (options, callback) => {
    const host = hostOf(options?.host ?? options?.hostname);
    open(host, options?.port ?? 443).then(raw => {
      let secure;
      try {
        trusted ??= tls.createSecureContext({ ca });
        secure = tls.connect({ socket: raw, servername: host, secureContext: trusted, rejectUnauthorized: true,
          ...(options.ALPNProtocols ? { ALPNProtocols: options.ALPNProtocols } : {}) });
      } catch (e) { raw.destroy(); return callback(e); }
      secure.on('error', e => { if (CERTIFICATE_PROBLEM.test(String(e?.code))) report('PROXY_TLS'); });
      callback(null, secure);
    }, callback);
  };

  /**
   * Stands in for fetch() while the proxy is on: GET, https, WhatsApp hosts,
   * no redirects — which is everything this bridge and the library download.
   * A redirect is never followed: it fails the request, or, for a caller that
   * asked for redirect: 'manual', comes back as the bare 3xx answer.
   */
  async function fetchThroughProxy(input, init = {}) {
    let u;
    try { u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : String(input?.url)); }
    catch { throw new TypeError('fetch failed'); }
    const method = String(init?.method ?? 'GET').toUpperCase();
    if (u.protocol !== 'https:' || !isWhatsAppHost(u.hostname) || (u.port && u.port !== '443') || u.username || u.password ||
        method !== 'GET' || init?.body != null) {
      throw Object.assign(new TypeError('fetch failed'), { cause: blocked(`${method} ${u.protocol}//${u.host}`) });
    }
    const headers = { accept: '*/*', 'user-agent': 'node' };
    for (const [k, v] of new Headers(init?.headers ?? {})) headers[k] = v;
    return new Promise((resolve, reject) => {
      const fail = cause => reject(Object.assign(new TypeError('fetch failed'), { cause }));
      let req;
      try {
        req = https.request({ agent, host: hostOf(u.hostname), port: 443, path: u.pathname + u.search, method: 'GET', headers,
          ...(init?.signal ? { signal: init.signal } : {}) });
      } catch (e) { return fail(e); }
      req.on('error', fail);
      req.on('response', res => {
        const status = res.statusCode;
        const redirect = status >= 300 && status < 400 && status !== 304;
        if (redirect && init?.redirect !== 'manual') { res.destroy(); return fail(new Error('unexpected redirect')); }
        const empty = redirect || status === 204 || status === 205 || status === 304;
        if (empty) res.resume();
        const answered = new Headers();
        for (const [k, v] of Object.entries(res.headers)) for (const x of [].concat(v)) { try { answered.append(k, x); } catch { /* not a header fetch can carry */ } }
        try { resolve(new Response(empty ? null : Readable.toWeb(res), { status, headers: answered })); }
        catch (e) { res.destroy(); fail(e); }
      });
      req.end();
    });
  }

  return Object.freeze({ open, agent, fetch: fetchThroughProxy });
}

/** One line for the operator about a proxy failure. Never the address, never credentials. */
export function describeProxyResult(code, status) {
  if (code === 'PROXY_TLS') return 'proxy: the connection it opened did not present WhatsApp\'s own certificate; a proxy that inspects TLS is not accepted';
  if (code === 'PROXY_REFUSED' && status === 407) return 'proxy: asked for credentials, or did not accept the ones in the proxy address (HTTP 407)';
  if (code === 'PROXY_REFUSED') return `proxy: refused to open a tunnel to WhatsApp (HTTP ${Number(status) || 0}); its policy has to allow web.whatsapp.com and mmg.whatsapp.net on port 443`;
  return DESCRIPTION[code] ? `proxy: ${DESCRIPTION[code].replace(/^the proxy /, '')}` : null;
}
