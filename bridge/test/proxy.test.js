// WA_MCP_PROXY=1: WhatsApp through an HTTP proxy. What must hold:
//   - the proxy is asked for WhatsApp hosts on port 443 and for nothing else;
//   - TLS ends at WhatsApp, checked against public authorities only (an inspecting proxy is refused);
//   - any proxy failure is a failed connection, never a direct one;
//   - the proxy's address and credentials appear in no message;
//   - with the switch off, the proxy variables do nothing.
// The proxy and the "WhatsApp" server are stand-ins on 127.0.0.1 (fake-proxy.mjs). Nothing leaves this machine.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import https from 'node:https';
import { pipeline } from 'node:stream/promises';
import { Writable } from 'node:stream';
import { ROOT, MEDIA_KEY, run, useFreshEnv } from './helpers.js';
import { startFakeProxy, startFakeOrigin, TEST_CA } from './fake-proxy.mjs';
import { TEST_CA_PATH } from './make-fixtures.mjs';
import { encryptMedia } from './fake-cdn.mjs';

useFreshEnv();
const { proxyFromEnv, createTunnel, describeProxyResult, PROXY_VARIABLES } = await import('../src/proxy.js');
const { openMedia } = await import('../src/media.js');

const PLAIN = Buffer.from('a voice note, as the sender encrypted it');
let origin, proxy, mode = 'tunnel';
const originSaw = [];
before(async () => {
  origin = await startFakeOrigin(async (req, res) => {
    originSaw.push({ method: req.method, url: req.url, host: req.headers.host, headers: req.headers });
    if (req.url === '/redirect') { res.writeHead(302, { location: 'https://example.com/elsewhere' }); return res.end(); }
    if (req.url === '/missing') { res.writeHead(404); return res.end('gone'); }
    if (req.url === '/empty') { res.writeHead(204); return res.end(); }
    if (req.url === '/slow') return;                                    // never answers
    if (req.url.startsWith('/v/audio.enc')) return res.end(await encryptMedia(PLAIN, MEDIA_KEY, 'audio'));
    res.setHeader('x-origin', 'stand-in'); res.end('hello from the stand-in');
  });
  proxy = await startFakeProxy({ behaviour: () => mode, upstream: () => origin.port });
});
after(async () => { await proxy.close(); await origin.close(); });

const SECRET_USER = 'proxy-user', SECRET_PASS = 'ZZ-proxy-pass/with:odd@chars-ZZ';
const BASIC = `Basic ${Buffer.from(`${SECRET_USER}:${SECRET_PASS}`).toString('base64')}`;
const address = () => `http://${encodeURIComponent(SECRET_USER)}:${encodeURIComponent(SECRET_PASS)}@127.0.0.1:${proxy.port}`;
/** A tunnel as the bridge builds it, except that the test names the proxy and (where it says so) the trusted authority. */
function tunnelFor({ env = { HTTPS_PROXY: address() }, ca, timeoutMs = 1500 } = {}) {
  const conf = proxyFromEnv(env);
  const results = [], blocked = [];
  const t = createTunnel({
    proxy: conf, connectToProxy: () => net.connect(conf.port, conf.host), timeoutMs, ...(ca ? { ca } : {}),
    onBlock: w => blocked.push(w), onResult: (code, status) => results.push(status ? `${code} ${status}` : code),
  });
  return { ...t, conf, results, blocked };
}
const fresh = () => { proxy.seen.length = 0; originSaw.length = 0; mode = 'tunnel'; };
const rejected = async p => { try { await p; } catch (e) { return e; } assert.fail('was not refused'); };
const noSecrets = (text, what) => {
  for (const s of [SECRET_PASS, SECRET_USER, encodeURIComponent(SECRET_PASS), BASIC.slice(6), String(proxy.port)]) {
    assert.ok(!String(text).includes(s), `${what} contains ${s === String(proxy.port) ? 'the proxy port' : 'a proxy credential'}`);
  }
};
const get = (agent, path, host = 'mmg.whatsapp.net') => new Promise((resolve, reject) => {
  https.get({ agent, host, port: 443, path }, res => { let b = ''; res.on('data', d => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); }).on('error', reject);
});

/* ------------------------------------------------------------- the address */

test('the proxy address comes from HTTPS_PROXY, then ALL_PROXY; only http:// proxies; errors never repeat the address', () => {
  assert.deepEqual(PROXY_VARIABLES, ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']);
  const p = proxyFromEnv({ HTTPS_PROXY: 'http://198.51.100.7:3128', ALL_PROXY: 'http://203.0.113.9:1' });
  assert.deepEqual({ ...p }, { host: '198.51.100.7', port: 3128, source: 'HTTPS_PROXY' });
  assert.equal(p.authorization, null);
  assert.equal(proxyFromEnv({ https_proxy: 'http://a.example:8080' }).source, 'https_proxy');
  assert.equal(proxyFromEnv({ ALL_PROXY: 'http://a.example:8080' }).source, 'ALL_PROXY');
  assert.equal(proxyFromEnv({ all_proxy: 'http://a.example:8080', HTTP_PROXY: 'http://ignored:1' }).source, 'all_proxy');
  assert.deepEqual({ ...proxyFromEnv({ HTTPS_PROXY: 'proxy.internal:3128' }) }, { host: 'proxy.internal', port: 3128, source: 'HTTPS_PROXY' }, 'no scheme means http, as for curl');
  assert.equal(proxyFromEnv({ HTTPS_PROXY: 'http://proxy.internal' }).port, 80);
  assert.equal(proxyFromEnv({ HTTPS_PROXY: 'http://[::1]:3128/' }).host, '::1');

  // Credentials are decoded, sent as Basic, and kept out of anything that might be printed.
  const withAuth = proxyFromEnv({ HTTPS_PROXY: address() });
  assert.equal(withAuth.authorization, BASIC);
  const printed = JSON.stringify(withAuth) + Object.keys(withAuth).join() + Object.values(withAuth).join() + String(withAuth);
  noSecrets(printed.replaceAll(String(proxy.port), ''), 'the parsed proxy, printed');
  assert.ok(Object.isFrozen(withAuth));

  const bad = {
    'nothing set': {},
    'only HTTP_PROXY and NO_PROXY': { HTTP_PROXY: address(), NO_PROXY: '*' },
    'socks5': { ALL_PROXY: `socks5://${SECRET_USER}:${encodeURIComponent(SECRET_PASS)}@127.0.0.1:${proxy.port}` },
    'https proxy': { HTTPS_PROXY: `https://${SECRET_USER}:${encodeURIComponent(SECRET_PASS)}@127.0.0.1:${proxy.port}` },
    'not an address': { HTTPS_PROXY: `http://${SECRET_USER}:${encodeURIComponent(SECRET_PASS)}@:${proxy.port}` },
    'bad port': { HTTPS_PROXY: `http://${SECRET_USER}:${encodeURIComponent(SECRET_PASS)}@127.0.0.1:99999` },
    'bad escape': { HTTPS_PROXY: `http://${SECRET_USER}:%E0%A4%A@127.0.0.1:${proxy.port}` },
    'line break in the password': { HTTPS_PROXY: `http://${SECRET_USER}:x%0d%0aX-Injected:%20y@127.0.0.1:${proxy.port}` },
  };
  for (const [what, env] of Object.entries(bad)) {
    assert.throws(() => proxyFromEnv(env), e => { noSecrets(e.message, `the error for "${what}"`); assert.match(e.message, /HTTPS_PROXY|ALL_PROXY/); return true; }, what);
  }
});

/* --------------------------------------------------------------- the tunnel */

test('the proxy is sent one CONNECT for a WhatsApp host on port 443, with the credentials, and nothing else', async () => {
  fresh();
  const t = tunnelFor();
  const sock = await t.open('web.whatsapp.com', 443);
  sock.destroy();
  assert.equal(proxy.seen.length, 1);
  assert.equal(proxy.seen[0].raw, `CONNECT web.whatsapp.com:443 HTTP/1.1\r\nHost: web.whatsapp.com:443\r\nProxy-Authorization: ${BASIC}`);
  assert.deepEqual(t.results, ['ok']);

  fresh();
  const anonymous = tunnelFor({ env: { ALL_PROXY: `http://127.0.0.1:${proxy.port}` } });
  (await anonymous.open('MMG.WhatsApp.net.')).destroy();
  assert.equal(proxy.seen[0].raw, 'CONNECT mmg.whatsapp.net:443 HTTP/1.1\r\nHost: mmg.whatsapp.net:443', 'no credentials, no header');
});

test('any other destination is refused before the proxy is contacted at all', async () => {
  fresh();
  const t = tunnelFor();
  const others = [['example.com', 443], ['whatsapp.com.evil.example', 443], ['evilwhatsapp.net', 443], ['web.whatsapp.com.', 80], ['web.whatsapp.com', 5222],
    ['web.whatsapp.com', 80], ['157.240.0.60', 443], ['127.0.0.1', 443], ['localhost', 443], ['::1', 443], ['', 443], [undefined, 443], ['web.whatsapp.com:443\r\nHost: x', 443],
    ['web.whatsapp.com@example.com', 443], ['example.com#.whatsapp.net', 443], ['a b.whatsapp.net', 443]];
  for (const [host, port] of others) {
    const e = await rejected(t.open(host, port));
    assert.equal(e.code, 'EGRESS_BLOCKED', `${host}:${port}`);
  }
  for (const url of ['https://example.com/', 'http://mmg.whatsapp.net/x', 'https://mmg.whatsapp.net:8443/x', 'https://user:pw@mmg.whatsapp.net/x', 'https://127.0.0.1/x', 'ftp://mmg.whatsapp.net/x']) {
    const e = await rejected(t.fetch(url));
    assert.ok(e instanceof TypeError && e.cause?.code === 'EGRESS_BLOCKED', url);
  }
  // Only downloads: nothing can be uploaded or posted through the stand-in fetch.
  for (const init of [{ method: 'POST' }, { method: 'PUT', body: 'x' }, { method: 'GET', body: 'x' }, { method: 'DELETE' }, { method: 'HEAD' }]) {
    assert.equal((await rejected(t.fetch('https://mmg.whatsapp.net/x', init))).cause?.code, 'EGRESS_BLOCKED', JSON.stringify(init));
  }
  assert.equal(await new Promise(r => https.get({ agent: t.agent, host: 'example.com', port: 443, path: '/' }, () => r('ANSWERED')).on('error', e => r(e.code))), 'EGRESS_BLOCKED');
  assert.equal(await new Promise(r => https.get({ agent: t.agent, host: 'web.whatsapp.com', port: 8443, path: '/' }, () => r('ANSWERED')).on('error', e => r(e.code))), 'EGRESS_BLOCKED');
  assert.deepEqual(proxy.seen, [], 'the proxy never heard about any of them');
  assert.equal(t.blocked.length, others.length + 6 + 5 + 2, 'every refusal was reported');
  assert.deepEqual(t.results, []);
});

test('a proxy that refuses, stalls, hangs up or answers with something else fails the connection — closed, with no credential in the error', async () => {
  const expectations = { 403: ['PROXY_REFUSED', 403], 407: ['PROXY_REFUSED', 407], garbage: ['PROXY_BAD_ANSWER'], silent: ['PROXY_TIMEOUT'], close: ['PROXY_CLOSED'],
    chatty: ['PROXY_BAD_ANSWER'], endless: ['PROXY_BAD_ANSWER'] };
  for (const [m, [code, status]] of Object.entries(expectations)) {
    fresh(); mode = m;
    const t = tunnelFor({ timeoutMs: 400 });
    const e = await rejected(t.open('web.whatsapp.com'));
    assert.equal(e.code, code, m);
    assert.equal(e.status, status, m);
    noSecrets(`${e.message} ${e.stack} ${JSON.stringify(e)} ${describeProxyResult(e.code, e.status)}`, `the ${m} error`);
    assert.deepEqual(t.results, [status ? `${code} ${status}` : code]);
    // The same through the agent (what the WhatsApp socket uses) and through fetch (what downloads use).
    assert.equal(await new Promise(r => https.get({ agent: t.agent, host: 'web.whatsapp.com', port: 443, path: '/' }, () => r('ANSWERED')).on('error', x => r(x.code))), code, `${m} via the agent`);
    const f = await rejected(t.fetch('https://mmg.whatsapp.net/x'));
    assert.ok(f instanceof TypeError && f.cause?.code === code, `${m} via fetch`);
    noSecrets(`${f.message} ${f.cause?.message}`, `the ${m} fetch error`);
    assert.equal(proxy.seen.length, 3, 'three attempts, three connections to the proxy, none anywhere else');
    assert.equal(originSaw.length, 0);
  }
  // An unreachable proxy.
  const dead = await startFakeProxy(); const deadPort = dead.port; await dead.close();
  const t = tunnelFor({ env: { HTTPS_PROXY: `http://${SECRET_USER}:${encodeURIComponent(SECRET_PASS)}@127.0.0.1:${deadPort}` } });
  const e = await rejected(t.open('web.whatsapp.com'));
  assert.equal(e.code, 'PROXY_UNREACHABLE');
  noSecrets(`${e.message} ${e.stack}`.replaceAll(String(deadPort), ''), 'the unreachable error');
  assert.ok(!`${e.message}`.includes(String(deadPort)) && !`${e.message}`.includes('127.0.0.1'), 'not even the address');
  for (const [code, status] of [['PROXY_REFUSED', 403], ['PROXY_REFUSED', 407], ['PROXY_TIMEOUT'], ['PROXY_UNREACHABLE'], ['PROXY_CLOSED'], ['PROXY_BAD_ANSWER'], ['PROXY_TLS']]) {
    assert.match(describeProxyResult(code, status), /^proxy: /);
  }
  assert.equal(describeProxyResult('ok'), null);
});

/* ------------------------------------------------------- TLS ends at WhatsApp */

test('through the tunnel, TLS is with the far end and must be vouched for by a public authority: an inspecting proxy is refused', async () => {
  fresh();
  // The stand-in server's certificate names the right hosts but comes from an authority nobody trusts — which is
  // exactly what a proxy that opens TLS and re-signs it presents.
  const strict = tunnelFor();
  const e = await rejected(get(strict.agent, '/'));
  assert.match(String(e.code), /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT/);
  assert.deepEqual(strict.results, ['ok', 'PROXY_TLS'], 'the tunnel opened; what came through it was not WhatsApp');
  const f = await rejected(strict.fetch('https://mmg.whatsapp.net/v/audio.enc'));
  assert.ok(f instanceof TypeError);
  assert.equal(originSaw.length, 0, 'no request was sent over the refused session');
  assert.deepEqual(proxy.lines(), ['CONNECT mmg.whatsapp.net:443 HTTP/1.1', 'CONNECT mmg.whatsapp.net:443 HTTP/1.1']);

  // With the test authority passed in by hand, the same path works end to end…
  fresh();
  const trusting = tunnelFor({ ca: [TEST_CA] });
  assert.deepEqual(await get(trusting.agent, '/hello'), { status: 200, body: 'hello from the stand-in' });
  assert.deepEqual(originSaw.map(r => `${r.method} ${r.host} ${r.url}`), ['GET mmg.whatsapp.net /hello']);
  // …but only for the names in the certificate: a tunnel that leads to some other server is refused.
  const wrongName = await rejected(get(trusting.agent, '/', 'g.whatsapp.net'));
  assert.equal(wrongName.code, 'ERR_TLS_CERT_ALTNAME_INVALID');
  assert.deepEqual(proxy.lines(), ['CONNECT mmg.whatsapp.net:443 HTTP/1.1', 'CONNECT g.whatsapp.net:443 HTTP/1.1']);
});

test('an authority added through NODE_EXTRA_CA_CERTS does not make an inspecting proxy acceptable', async () => {
  fresh();
  const script = `
    import net from 'node:net'; import https from 'node:https'; import tls from 'node:tls';
    const { proxyFromEnv, createTunnel } = await import('./src/proxy.js');
    const conf = proxyFromEnv(process.env);
    const t = createTunnel({ proxy: conf, connectToProxy: () => net.connect(conf.port, conf.host) });
    const viaTunnel = await new Promise(r => https.get({ agent: t.agent, host: 'mmg.whatsapp.net', port: 443, path: '/hello' }, res => r('ANSWERED ' + res.statusCode)).on('error', e => r(e.code)));
    // Control: the extra authority IS in effect for ordinary TLS in this process.
    const ordinary = await new Promise(r => { const s = tls.connect({ host: '127.0.0.1', port: Number(process.env.ORIGIN_PORT), servername: 'mmg.whatsapp.net' }, () => { r(s.authorized ? 'TRUSTED' : 'UNTRUSTED'); s.destroy(); }); s.on('error', e => r(e.code)); });
    process.stdout.write(JSON.stringify({ viaTunnel, ordinary }) + '\\n'); process.exit(0);`;
  const r = await run(['--input-type=module', '-e', script], { env: { HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`, ORIGIN_PORT: String(origin.port),
    NODE_EXTRA_CA_CERTS: TEST_CA_PATH } });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.ordinary, 'TRUSTED', 'the control shows the extra authority was loaded');
  assert.match(out.viaTunnel, /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT/);
  assert.equal(originSaw.length, 0);
});

/* ---------------------------------------------------------------- downloads */

test('downloads through the tunnel: GET only, the caller\'s headers, no redirects, errors as ordinary failures', async () => {
  fresh();
  const t = tunnelFor({ ca: [TEST_CA] });
  const res = await t.fetch('https://mmg.whatsapp.net/hello?x=1', { headers: { origin: 'https://web.whatsapp.com' }, redirect: 'error' });
  assert.ok(res instanceof Response && res.ok);
  assert.equal(res.headers.get('x-origin'), 'stand-in');
  assert.equal(await res.text(), 'hello from the stand-in');
  assert.equal(originSaw[0].url, '/hello?x=1');
  assert.deepEqual(Object.keys(originSaw[0].headers).sort(), ['accept', 'connection', 'host', 'origin', 'user-agent'], 'nothing is added beyond what a plain fetch sends');
  assert.equal(originSaw[0].headers.origin, 'https://web.whatsapp.com');
  assert.ok(!('proxy-authorization' in originSaw[0].headers), 'the proxy credentials stay with the proxy');

  assert.equal((await t.fetch(new URL('https://mmg.whatsapp.net/missing'))).status, 404);
  const empty = await t.fetch('https://mmg.whatsapp.net/empty');
  assert.equal(empty.status, 204); assert.equal(empty.body, null);
  const redirect = await rejected(t.fetch('https://mmg.whatsapp.net/redirect'));
  assert.ok(redirect instanceof TypeError, 'a redirect is an error, whatever the caller asked for');
  const aborted = await rejected(t.fetch('https://mmg.whatsapp.net/slow', { signal: AbortSignal.timeout(200) }));
  assert.ok(aborted instanceof TypeError);
  assert.ok(proxy.lines().every(l => l === 'CONNECT mmg.whatsapp.net:443 HTTP/1.1'), proxy.lines().join('\n'));
  assert.equal(proxy.seen.length, 5);
});

test('the bridge\'s own downloader works unchanged over the tunnel: fetched from mmg.whatsapp.net, authenticated, decrypted', async () => {
  fresh();
  const t = tunnelFor({ ca: [TEST_CA] });
  const real = globalThis.fetch;
  globalThis.fetch = t.fetch;                       // what bridge.js does when WA_MCP_PROXY=1
  try {
    const chunks = [];
    const stages = await openMedia({ keyType: 'audio', mediaKey: MEDIA_KEY, directPath: '/v/audio.enc?ccb=1&oh=abc', url: 'https://evil.example/elsewhere' });
    await pipeline(...stages, new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } }));
    assert.deepEqual(Buffer.concat(chunks), PLAIN);
    assert.deepEqual(proxy.lines(), ['CONNECT mmg.whatsapp.net:443 HTTP/1.1']);
    assert.deepEqual(originSaw.map(r => `${r.method} ${r.host} ${r.url}`), ['GET mmg.whatsapp.net /v/audio.enc?ccb=1&oh=abc']);
    // And when the proxy says no, the download fails like any other network failure.
    mode = '403';
    await assert.rejects(openMedia({ keyType: 'audio', mediaKey: MEDIA_KEY, directPath: '/v/audio.enc' }), e => { assert.equal(e.status, 502); noSecrets(e.message, 'the download error'); return true; });
  } finally { globalThis.fetch = real; }
});

/* ------------------------------------------------- the guard, in a real process */

const PROBE = `
import net from 'node:net'; import tls from 'node:tls'; import dns from 'node:dns'; import http from 'node:http'; import https from 'node:https';
const PORT = Number(process.env.PROXY_PORT), MODE = process.env.PROBE_MODE;
// Stand-in resolver, installed before the guard: no name ever reaches a real DNS server from this probe.
const realLookup = dns.lookup, resolved = [];
dns.lookup = (h, o, cb) => { if (net.isIP(h) || h === 'localhost') return realLookup(h, o, cb); resolved.push(h); (typeof o === 'function' ? o : cb)(Object.assign(new Error('stub'), { code: 'ENOTFOUND' })); return {}; };
const blocked = [];
const { installEgressGuard } = await import('./src/egress.js');
const { createTunnel } = await import('./src/proxy.js');
const conf = { host: '127.0.0.1', port: PORT, authorization: null, source: 'HTTPS_PROXY' };
const { connectToProxy } = installEgressGuard(h => blocked.push(String(h)), MODE === 'proxy' ? { proxy: conf } : undefined);
const second = installEgressGuard(() => {}, { proxy: { host: '127.0.0.1', port: PORT } });
const code = e => e?.cause?.code || e?.code || e?.cause?.cause?.code || String(e);
const viaSock = s => new Promise(r => { s.on('error', e => r(code(e))); s.on('connect', () => { r('CONNECTED'); s.destroy(); }); });
const viaCb = f => new Promise(r => f(e => r(e ? code(e) : 'OK')));
const out = { capability: typeof connectToProxy, capabilityAgain: typeof second.connectToProxy };
// Every ordinary way of reaching something, including the proxy itself and WhatsApp itself.
out.proxyByAddress = await viaSock(net.connect(PORT, '127.0.0.1'));
out.proxyByName = await viaSock(net.connect({ port: PORT, host: 'localhost' }));
out.proxyHttp = await new Promise(r => http.request({ host: '127.0.0.1', port: PORT, method: 'CONNECT', path: 'example.com:443' }).on('connect', () => r('TUNNEL')).on('error', e => r(code(e))).end());
out.whatsappDirect = await viaSock(net.connect(443, 'web.whatsapp.com'));
out.whatsappTls = await viaSock(tls.connect({ host: 'web.whatsapp.com', port: 443 }));
out.whatsappLookup = await viaCb(cb => dns.lookup('web.whatsapp.com', cb));
out.fetchWhatsApp = await fetch('https://mmg.whatsapp.net/x').then(() => 'OK', code);
out.fetchOther = await fetch('https://example.com/').then(() => 'OK', code);
out.httpsOther = await new Promise(r => https.get('https://example.com/', () => r('OK')).on('error', e => r(code(e))));
out.otherByAddress = await viaSock(net.connect(443, '93.184.216.34'));
if (connectToProxy) {
  const t = createTunnel({ proxy: conf, connectToProxy, timeoutMs: 2000 });
  out.tunnelWhatsApp = await t.open('web.whatsapp.com').then(s => { s.destroy(); return 'TUNNEL'; }, code);
  out.tunnelOther = await t.open('example.com').then(s => { s.destroy(); return 'TUNNEL'; }, code);
  out.tunnelFetchOther = await t.fetch('https://example.com/').then(() => 'OK', code);
  // The capability takes no destination: whatever it is handed, it leads to the proxy.
  out.capabilityIgnoresArguments = await new Promise(r => { const s = connectToProxy({ host: 'example.com', port: 443 }, 443, 'example.com'); s.on('connect', () => { r(s.remoteAddress + ':' + (s.remotePort === PORT ? 'PROXY' : s.remotePort)); s.destroy(); }); s.on('error', e => r(code(e))); });
}
process.stdout.write(JSON.stringify({ out, blocked, resolved }) + '\\n');
process.exit(0);
`;

test('with the proxy on, nothing in the process can dial anything — not WhatsApp, not the proxy — except through the tunnel', async () => {
  fresh();
  for (const extra of [{}, { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`, HTTP_PROXY: `http://127.0.0.1:${proxy.port}` }]) {
    proxy.seen.length = 0;
    const r = await run(['--input-type=module', '-e', PROBE], { env: { PROBE_MODE: 'proxy', PROXY_PORT: String(proxy.port), ...extra } });
    assert.equal(r.code, 0, r.stderr);
    const { out, blocked, resolved } = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.deepEqual(resolved, [], 'no name was handed to the resolver: the proxy does the resolving');
    const { capability, capabilityAgain, tunnelWhatsApp, capabilityIgnoresArguments, ...refused } = out;
    assert.equal(capability, 'function');
    assert.equal(capabilityAgain, 'object', 'a second caller of the guard gets nothing');
    for (const [what, got] of Object.entries(refused)) assert.equal(got, 'EGRESS_BLOCKED', `${what} -> ${got} (${JSON.stringify(extra)})`);
    assert.equal(tunnelWhatsApp, 'TUNNEL');
    assert.equal(capabilityIgnoresArguments, '127.0.0.1:PROXY');
    // The proxy heard one request, for WhatsApp. (The last connection is the bare capability probe, which asked for nothing.)
    assert.deepEqual(proxy.lines(), ['CONNECT web.whatsapp.com:443 HTTP/1.1', null]);
    assert.ok(blocked.length >= Object.keys(refused).length - 2, 'refusals were reported');
  }
});

test('with the switch off, the proxy variables do nothing: the proxy is never contacted, even when Node itself is told to use it', async () => {
  fresh();
  const r = await run(['--input-type=module', '-e', PROBE], { env: { PROBE_MODE: 'direct', PROXY_PORT: String(proxy.port),
    NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`, HTTP_PROXY: `http://127.0.0.1:${proxy.port}`, ALL_PROXY: `http://127.0.0.1:${proxy.port}` } });
  assert.equal(r.code, 0, r.stderr);
  const { out, resolved } = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.capability, 'object', 'no way to the proxy is handed out');
  for (const k of ['proxyByAddress', 'proxyByName', 'proxyHttp', 'fetchOther', 'httpsOther', 'otherByAddress']) assert.equal(out[k], 'EGRESS_BLOCKED', k);
  // WhatsApp names are dialled directly in this mode: they get as far as the resolver (a stub here, so nothing is contacted).
  // Where this Node routes its own fetch through the proxy variables, that attempt is refused on the way to the proxy instead.
  for (const k of ['whatsappDirect', 'whatsappTls', 'whatsappLookup']) assert.equal(out[k], 'ENOTFOUND', `${k} -> ${out[k]}`);
  assert.match(out.fetchWhatsApp, /^(ENOTFOUND|EGRESS_BLOCKED)$/);
  assert.ok(resolved.every(h => /\.whatsapp\.(net|com)$/.test(h)), resolved.join());
  assert.deepEqual(proxy.seen, [], 'not one connection reached the proxy');
});
