/**
 * Outbound guard. After installEgressGuard(), JavaScript in this process —
 * ours or any dependency's — can only open connections to WhatsApp's own
 * hostnames, cannot send DNS queries of its own, cannot open a UDP socket,
 * cannot start another program or thread, and cannot load native code.
 *
 * It is a backstop behind the code review, not a sandbox. It works by
 * replacing the functions Node exposes for these things, so it stops a
 * dependency that reaches for the network in any ordinary way; it would not
 * stop code written specifically to defeat it from inside this process. The
 * systemd unit adds limits the process cannot remove.
 *
 * With a proxy configured (WA_MCP_PROXY=1, see proxy.js) the rule is stricter
 * still: no destination at all can be dialled in the ordinary way. The proxy
 * is the only address the process can reach, through one function that the
 * guard hands to its caller, and proxy.js asks it for WhatsApp hosts only.
 */
import dns from 'node:dns';
import net from 'node:net';
import dgram from 'node:dgram';
import childProcess from 'node:child_process';
import workerThreads from 'node:worker_threads';
import { syncBuiltinESMExports } from 'node:module';

const WHATSAPP_SUFFIXES = ['.whatsapp.net', '.whatsapp.com'];
const WHATSAPP_EXACT = new Set(['whatsapp.net', 'whatsapp.com']);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

const clean = hostname => (typeof hostname === 'string' ? hostname.toLowerCase().replace(/\.$/, '').replace(/^\[(.*)\]$/, '$1') : '');
const isLoopback = h => LOOPBACK.has(clean(h));
/** A WhatsApp hostname (never an IP address). */
export function isWhatsAppHost(hostname) {
  const h = clean(hostname);
  if (!h || !/^[a-z0-9.-]+$/.test(h) || net.isIP(h)) return false;
  return WHATSAPP_EXACT.has(h) || WHATSAPP_SUFFIXES.some(s => h.endsWith(s));
}

const RESOLVE = ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr',
  'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTlsa', 'resolveTxt', 'reverse',
  'setServers', 'setLocalAddress'];
const SPAWN = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];

let installed = false;
/**
 * @param onBlock            (what) => void, told about every refusal
 * @param options.whatsapp   allow connections to WhatsApp hostnames (the bridge)
 * @param options.loopback   allow connections to this machine (the MCP server, which talks to the bridge)
 * @param options.proxy      { host, port } of the HTTP proxy to go through (proxy.js). With it, NO destination
 *                           can be dialled in the ordinary way, not WhatsApp and not the proxy either. The proxy
 *                           is reachable through the one function returned here, and by nothing else.
 * @returns { connectToProxy }  null unless options.proxy was given
 */
export function installEgressGuard(onBlock = () => {}, { whatsapp = true, loopback = false, proxy = null } = {}) {
  if (installed) return { connectToProxy: null };
  installed = true;
  const direct = whatsapp && !proxy;

  const deny = what => {
    try { onBlock(what); } catch { /* reporting must not break the guard */ }
    const err = new Error(`blocked: "${String(what).slice(0, 80)}" — not a destination this process may reach`);
    err.code = 'EGRESS_BLOCKED';
    return err;
  };
  const mayConnect = host => (direct && isWhatsAppHost(host)) || (loopback && isLoopback(host));
  // Resolving a loopback name is always harmless, and listen('127.0.0.1') needs it.
  const mayResolve = host => (direct && isWhatsAppHost(host)) || isLoopback(host);

  // Name resolution through the system resolver (what net, tls, http, fetch and ws all use).
  const origLookup = dns.lookup;
  const guardedLookup = function guardedLookup(hostname, options, callback) {
    const cb = typeof options === 'function' ? options : callback;
    if (!mayResolve(hostname)) { const e = deny(hostname); if (typeof cb !== 'function') throw e; process.nextTick(cb, e); return {}; }
    return origLookup.call(dns, hostname, options, callback);
  };
  dns.lookup = guardedLookup;
  const origPromiseLookup = dns.promises.lookup;
  dns.promises.lookup = function guardedPromiseLookup(hostname, ...rest) {
    if (!mayResolve(hostname)) return Promise.reject(deny(hostname));
    return origPromiseLookup.call(dns.promises, hostname, ...rest);
  };

  // Direct DNS queries, and choosing which DNS server answers: nothing here
  // needs either, and a query is itself a message to a server of the caller's choice.
  for (const [target, promised] of [[dns, false], [dns.Resolver.prototype, false], [dns.promises, true], [dns.promises.Resolver.prototype, true]]) {
    for (const name of RESOLVE) {
      if (typeof target[name] !== 'function') continue;
      target[name] = function guardedResolver(...args) {
        const e = deny(`dns.${name}`);
        const cb = args[args.length - 1];
        if (promised && !name.startsWith('set')) return Promise.reject(e);
        if (typeof cb !== 'function' || name.startsWith('set')) throw e;
        process.nextTick(cb, e); return {};
      };
    }
  }

  // Every TCP and TLS connection, by name or by address, ends up here.
  const origConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const list = Array.isArray(args[0]) ? args[0] : args;
    const first = list[0];
    let options, cb = typeof list[list.length - 1] === 'function' ? list[list.length - 1] : undefined;
    if (first && typeof first === 'object') {
      // Copied once, so a getter cannot show one host here and another to Node.
      options = { ...first };
    } else if (typeof first === 'string' && !/^\d+$/.test(first)) {
      options = { path: first };                           // connect(path)
    } else {
      options = { port: first, host: typeof list[1] === 'string' ? list[1] : undefined };   // connect(port[, host])
    }
    if (options.path != null) {
      // A Unix socket leads to another program on this machine.
      if (!loopback) { const err = deny('unix socket'); process.nextTick(() => this.destroy(err)); return this; }
    } else {
      const host = options.host == null || options.host === '' ? 'localhost' : String(options.host);
      if (!mayConnect(host)) {
        const err = deny(host);
        process.nextTick(() => this.destroy(err));
        return this;
      }
      options.host = host;
      // A caller-supplied resolver could answer with any address for an allowed name.
      options.lookup = guardedLookup;
    }
    return cb ? origConnect.call(this, options, cb) : origConnect.call(this, options);
  };

  // Nothing here uses UDP, other programs, other threads or native add-ons.
  // (A thread gets its own, unguarded, copy of every module above.)
  dgram.createSocket = () => { throw deny('udp socket'); };
  dgram.Socket = class { constructor() { throw deny('udp socket'); } };
  for (const name of SPAWN) childProcess[name] = (cmd) => { throw deny(`child process ${typeof cmd === 'string' ? cmd.split(/[\s/]/).pop() : ''}`); };
  workerThreads.Worker = class { constructor() { throw deny('worker thread'); } };
  for (const name of ['binding', '_linkedBinding', 'dlopen']) {
    try { Object.defineProperty(process, name, { value: () => { throw deny(`process.${name}`); }, writable: false, configurable: false }); }
    catch { /* not present on this Node version */ }
  }

  syncBuiltinESMExports();   // `import { lookup } from 'node:dns'` style imports see the guarded versions too

  if (!proxy) return { connectToProxy: null };
  // The way out when a proxy is configured. It takes no argument: it leads to
  // that one address and nowhere else, and only the caller of this function
  // holds it. What may be asked of the proxy is decided in proxy.js.
  const proxyHost = String(proxy.host), proxyPort = Number(proxy.port);
  const lookupProxyOnly = (hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    if (clean(hostname) !== clean(proxyHost)) { process.nextTick(cb, deny(hostname)); return {}; }
    return origLookup.call(dns, hostname, options, callback);
  };
  return {
    connectToProxy() {
      const socket = new net.Socket();
      origConnect.call(socket, { host: proxyHost, port: proxyPort, lookup: lookupProxyOnly });
      return socket;
    },
  };
}
