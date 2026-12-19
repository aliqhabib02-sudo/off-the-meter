// What does the pinned Baileys report when the connection under the session fails, and what does the bridge make of it?
//
// Strictly local, and nothing here is WhatsApp. The egress guard is installed in proxy mode, as src/bridge.js
// installs it, so no host can be dialled directly; the only proxy is a stand-in on 127.0.0.1 that refuses, hangs up,
// is not there, or leads to a local server whose certificate no public authority signed. The real Baileys socket,
// built by src/socket.js, is given the bridge's own tunnel (src/proxy.js) and run by src/wa.js. No login can take
// place: no connection ever gets as far as a server.
//
// TRANSPORT_MODE=407 | 403 | close | unreachable | tunnel
// Prints one JSON line: { decision, fatal, lines, lastError, asked, said, blocked }.
await import('../src/quiet.js');
const MODE = process.env.TRANSPORT_MODE || '407';
const { startFakeProxy, startFakeOrigin } = await import('./fake-proxy.mjs');
const origin = MODE === 'tunnel' ? await startFakeOrigin() : null;
const fakeProxy = await startFakeProxy({ behaviour: () => (MODE === 'unreachable' ? 'close' : MODE), upstream: () => origin?.port ?? 0 });
const proxyPort = fakeProxy.port;
if (MODE === 'unreachable') await fakeProxy.close();

const blocked = [], said = [];
const { installEgressGuard } = await import('../src/egress.js');
const { proxyFromEnv, createTunnel, describeProxyResult } = await import('../src/proxy.js');
const conf = proxyFromEnv({ HTTPS_PROXY: `http://harness-user:ZZHARNESSPASSZZ@127.0.0.1:${proxyPort}` });
// "tunnel" alone opens this machine to itself: the stand-in proxy lives in this process and has to reach the stand-in
// server behind it. In every mode WhatsApp, like any other host, can be reached through the proxy or not at all.
const { connectToProxy } = installEgressGuard(what => blocked.push(String(what)), { proxy: conf, loopback: MODE === 'tunnel' });
const tunnel = createTunnel({ proxy: conf, connectToProxy, onBlock: what => blocked.push(String(what)), onResult: (code, status) => said.push(describeProxyResult(code, status)) });

const { initAuthCreds } = await import('baileys');
const { makeBridgeSocket } = await import('../src/socket.js');
const { makeLogger } = await import('../src/log.js');
const { createConnection } = await import('../src/wa.js');

// Credentials of a linked companion device, generated here and linked to nothing.
const creds = initAuthCreds();
creds.me = { id: '15550001111:7@s.whatsapp.net', name: 'Owner' };
creds.account = { details: Buffer.alloc(8), accountSignatureKey: Buffer.alloc(32), accountSignature: Buffer.alloc(64), deviceSignature: Buffer.alloc(64) };
const kept = {};
const keys = { get: async (type, ids) => Object.fromEntries(ids.filter(id => kept[type]?.[id] != null).map(id => [id, kept[type][id]])), set: async () => {} };

const state = { conn: 'closed', me: null, lastError: null };
const lines = [];
const result = await new Promise(resolve => {
  const connection = createConnection({
    makeSocket: auth => makeBridgeSocket(auth, { logger: makeLogger('silent', { write() {} }), agent: tunnel.agent }),
    loadAuth: async () => ({ state: { creds, keys }, saveCreds: async () => {} }),
    state, say: line => lines.push(line),
    // The first decision is the answer; nothing is run after it, so there is exactly one attempt.
    setTimer: (fn, ms) => { resolve({ decision: 'reconnect', delayMs: ms }); connection.stop(); return 0; },
    clearTimer: () => {},
    onFatal: (reason, { code } = {}) => resolve({ decision: 'exit', fatal: { reason, code: code ?? null } }),
  });
  connection.start();
  setTimeout(() => { connection.stop(); resolve({ decision: 'none within 20 s' }); }, 20_000).unref();
});
process.stdout.write(`${JSON.stringify({ ...result, lines, lastError: state.lastError, asked: MODE === 'unreachable' ? [] : fakeProxy.lines(), said: said.filter(Boolean), blocked })}\n`);
if (MODE !== 'unreachable') await fakeProxy.close();
if (origin) await origin.close();
process.exit(0);
