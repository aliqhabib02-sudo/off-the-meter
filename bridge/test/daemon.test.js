// The real bridge process (src/bridge.js), started exactly as systemd would,
// with the WhatsApp socket swapped for a fake. Covers start-up failures,
// permissions, a full connect → ingest → download → drop → reconnect → stop run,
// and proves the process never tries to reach any host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { ROOT, TOKEN, GROUP, BOB, tmpDataDir, request, authed, textMsg, voiceMsg, imageMsg, unreadableMsg } from './helpers.js';
import { startFakeProxy, startFakeOrigin } from './fake-proxy.mjs';

const PRELOAD = path.join(ROOT, 'test/fake-baileys-preload.mjs');
const BRIDGE = path.join(ROOT, 'src/bridge.js');
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const b64 = o => JSON.parse(JSON.stringify(o, (k, v) => (v && v.type === 'Buffer' ? Buffer.from(v.data).toString('base64') : v)));

/** Start the bridge. Returns handles to its output, its exit, and its fake-socket log. */
async function bridge({ args = [], env = {}, script = [], linked = true, data = tmpDataDir('daemon'), prepare } = {}) {
  const fake = tmpDataDir('fake');
  const port = await freePort();
  fs.writeFileSync(path.join(fake, 'script.json'), JSON.stringify(b64(script)));
  fs.writeFileSync(path.join(fake, 'log'), '');
  if (linked) {
    fs.mkdirSync(path.join(data, 'auth'), { recursive: true });
    fs.writeFileSync(path.join(data, 'auth', 'creds.json'), JSON.stringify(linked === 'half'
      ? { me: { id: '15550009999@s.whatsapp.net', name: '~' }, pairingCode: 'ZZPAIRCODEZZ' }
      : { me: { id: '15550009999:7@s.whatsapp.net', name: 'Assistant' }, account: { details: 'x' } }));
  }
  prepare?.(data);
  const child = spawn(process.execPath, ['--import', PRELOAD, BRIDGE, ...args], {
    cwd: ROOT,
    // WA_MCP_MIN_FREE_MB: the data directory of a test lives in the system's temporary directory, which on some
    // machines is a small memory-backed file system. The default reserve (500 MB free) would then refuse every
    // download for a reason that has nothing to do with the test. The reserve itself is tested below and in api.test.js.
    env: { PATH: process.env.PATH, WA_MCP_NO_DOTENV: '1', TZ: 'UTC', WA_MCP_DATA: data, WA_MCP_PORT: String(port), WA_MCP_TOKEN: TOKEN,
      WA_MCP_MIN_FREE_MB: '1', WA_FAKE_DIR: fake, WA_TEST_NETLOG: path.join(fake, 'net'), ...env },
  });
  let out = '';
  child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  const exited = new Promise(r => child.on('close', (code, signal) => r({ code, signal })));
  const kill = setTimeout(() => child.kill('SIGKILL'), 40_000);
  exited.then(() => clearTimeout(kill));
  const h = {
    child, port, data, exited,
    get out() { return out; },
    log: () => fs.readFileSync(path.join(fake, 'log'), 'utf8').split('\n').filter(Boolean),
    net: () => (fs.existsSync(path.join(fake, 'net')) ? fs.readFileSync(path.join(fake, 'net'), 'utf8') : ''),
    status: () => request(port, { path: '/status', headers: authed() }).then(r => r.json).catch(() => null),
    /** Change what the stand-in for web.whatsapp.com/sw.js answers from now on (see fake-baileys-preload.mjs). */
    setSwjs: mode => fs.writeFileSync(path.join(fake, 'swjs'), mode),
    async until(fn, what, ms = 15000) {
      const end = Date.now() + ms;
      for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${out}\n${h.log().join('\n')}`); await new Promise(r => setTimeout(r, 40)); }
    },
  };
  return h;
}
/** Addresses a TCP port is listening on, from the kernel's socket table (Linux). null where that is unavailable. */
function listeningAddresses(port) {
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  const found = []; let readable = false;
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text; try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    readable = true;
    for (const line of text.split('\n').slice(1)) {
      const [, local, , st] = line.trim().split(/\s+/);
      if (st !== '0A' || !local) continue;                        // 0A = LISTEN
      const cut = local.lastIndexOf(':');
      if (local.slice(cut + 1).toUpperCase() !== hexPort) continue;
      const addr = local.slice(0, cut);
      // IPv4 addresses are little-endian hex; anything else (IPv6) is reported raw and fails the comparison.
      found.push(addr.length === 8 ? addr.match(/../g).reverse().map(b => parseInt(b, 16)).join('.') : `ipv6:${addr}`);
    }
  }
  return readable ? found : null;
}
const sockets = h => h.log().filter(l => l.startsWith('socket ')).length;
const noLeaks = h => {
  assert.ok(!h.out.includes(TOKEN), 'token never appears in output');
  assert.deepEqual(h.log().filter(l => l.startsWith('SENT')), [], 'no sending function was ever called');
  assert.equal(h.net(), '', 'no outbound lookup or connection was attempted');
  assert.ok(!h.out.includes('blocked an outbound attempt'), 'and none was refused by the guard either');
};
const mode = p => fs.statSync(p).mode & 0o777;
/** The WhatsApp Web version the pinned library carries, read from the library itself. */
const BUNDLED = /const version = \[(\d+), (\d+), (\d+)\];/.exec(fs.readFileSync(path.join(ROOT, 'node_modules/baileys/lib/Defaults/index.js'), 'utf8')).slice(1).join('.');
const LOOKUP_LINE = 'lookup GET https://web.whatsapp.com/sw.js redirect=manual headers=sec-fetch-site+user-agent body=none';
const BUNDLED_LIST = BUNDLED.split('.').map(Number);
const lookups = h => h.log().filter(l => l.startsWith('lookup '));
const socketConfig = (h, n) => JSON.parse(h.log().find(l => l.startsWith(`socket ${n} `)).slice(`socket ${n} `.length));

/* -------------------------------------------------------- start-up gates */

test('token unset: refuses to start, before touching disk, network or WhatsApp', async () => {
  const data = path.join(tmpDataDir('unset'), 'data');
  const h = await bridge({ env: { WA_MCP_TOKEN: '' }, data, linked: false });
  assert.deepEqual(await h.exited, { code: 78, signal: null });
  assert.match(h.out, /WA_MCP_TOKEN is not set/);
  assert.ok(!fs.existsSync(data), 'data directory was not even created');
  assert.deepEqual(h.log(), []);
  assert.equal(await h.status(), null, 'nothing is listening');
  noLeaks(h);
});

test('weak token: refuses to start', async () => {
  for (const t of ['hunter2', 'x'.repeat(31)]) {
    const h = await bridge({ env: { WA_MCP_TOKEN: t } });
    assert.equal((await h.exited).code, 78);
    assert.match(h.out, /at least 32 characters/);
    assert.ok(!h.out.includes(t));
    assert.equal(sockets(h), 0);
  }
});

test('not linked: exits without creating a socket or asking for a pairing code', async () => {
  const h = await bridge({ linked: false });
  assert.equal((await h.exited).code, 78);
  assert.match(h.out, /not linked/);
  assert.equal(sockets(h), 0);
  assert.ok(!h.log().some(l => l.startsWith('requestPairingCode')));
  assert.ok(!fs.existsSync(path.join(h.data, 'bridge.pid')), 'pid file removed');
  noLeaks(h);
});

test('login needs an explicit phone number; a linked bridge refuses --login', async () => {
  const a = await bridge({ linked: false, args: ['--login'] });
  assert.equal((await a.exited).code, 78); assert.match(a.out, /phone number/); assert.equal(sockets(a), 0);
  const b = await bridge({ linked: true, args: ['--login', '--phone', '15550001111'] });
  assert.equal((await b.exited).code, 78); assert.match(b.out, /already linked/); assert.equal(sockets(b), 0);
});

test('leftovers of an unfinished link attempt do not count as linked', async () => {
  const h = await bridge({ linked: 'half' });
  assert.equal((await h.exited).code, 78);
  assert.match(h.out, /never completed/);
  assert.match(h.out, /not linked/);
  assert.equal(sockets(h), 0, 'no login is attempted with half-made credentials');
  assert.ok(fs.existsSync(path.join(h.data, 'auth.stale', 'creds.json')) && !fs.existsSync(path.join(h.data, 'auth', 'creds.json')));
  assert.ok(!h.out.includes('ZZPAIRCODEZZ'));
  // ...and a new --login starts from scratch instead of being refused as "already linked".
  const again = await bridge({ linked: 'half', args: ['--login', '--phone', '15550001111'], script: [[{ at: 30, emit: ['connection.update', { qr: 'r1' }] }, { at: 90, close: 401 }]] });
  assert.equal((await again.exited).code, 78);
  assert.deepEqual(again.log().filter(l => l.startsWith('requestPairingCode')), ['requestPairingCode 15550001111']);
  noLeaks(again);
});

test('a blocklist entry that cannot work stops the bridge, and is not echoed', async () => {
  for (const bad of ['5550', '07700 900123', 'ab', 'Client Group,x@', '120363000000000001@g.us,+1']) {
    const h = await bridge({ env: { WA_MCP_BLOCKLIST: bad } });
    assert.equal((await h.exited).code, 78, bad);
    assert.match(h.out, /WA_MCP_BLOCKLIST entry \d/);
    for (const piece of bad.split(',')) assert.ok(piece.length < 3 || !h.out.includes(piece), `output repeats "${piece}"`);
    assert.equal(sockets(h), 0);
    assert.ok(!fs.existsSync(path.join(h.data, 'whatsapp.db')), 'nothing was opened');
  }
});

test('login: one pairing code, then give up after three closed sockets instead of looping', async () => {
  const wait = [{ at: 30, emit: ['connection.update', { qr: 'r1' }] }, { at: 60, emit: ['connection.update', { qr: 'r2' }] }, { at: 120, close: 408 }];
  const h = await bridge({ linked: false, args: ['--login', '--phone', '+1 (555) 000-1111'], script: [wait, wait, wait, wait, wait] });
  assert.equal((await h.exited).code, 78);
  assert.match(h.out, /Pairing code: FAKE-CODE/);
  assert.match(h.out, /Linking was not completed/);
  assert.deepEqual(h.log().filter(l => l.startsWith('requestPairingCode')), ['requestPairingCode 15550001111']);
  assert.equal(sockets(h), 3);
  noLeaks(h);
});

test('corrupt database: refuses to start, says what to do, prints none of the file', async () => {
  const junk = h => fs.writeFileSync(path.join(h, 'whatsapp.db'), Buffer.concat([Buffer.from('ZZJUNKMARKERZZ'), Buffer.alloc(8192, 0x41)]));
  const a = await bridge({ prepare: junk });
  assert.equal((await a.exited).code, 78);
  assert.match(a.out, /database could not be opened|failed its integrity check/);
  assert.ok(!a.out.includes('ZZJUNKMARKERZZ') && !a.out.includes('AAAA'));
  assert.equal(sockets(a), 0);

  // A database that opens but has damaged pages inside.
  const seed = tmpDataDir('seed');
  const made = await import('node:child_process').then(cp => cp.spawnSync(process.execPath, ['--input-type=module', '-e', `
    const s = await import('./src/db.js'); const { recordMessages } = await import('./src/ingest.js');
    recordMessages(Array.from({ length: 3000 }, (_, i) => ({ key: { remoteJid: '${GROUP}', id: 'S' + i, participant: '${BOB}' }, messageTimestamp: 1e9 + i, message: { conversation: 'row ' + i + ' ' + 'x'.repeat(200) } })));
    s.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');`], { cwd: ROOT, env: { PATH: process.env.PATH, WA_MCP_NO_DOTENV: '1', WA_MCP_DATA: seed } }));
  assert.equal(made.status, 0, String(made.stderr));
  const file = path.join(seed, 'whatsapp.db');
  const bytes = fs.readFileSync(file);
  for (let off = 4096 * 3; off < bytes.length - 4096; off += 4096 * 7) bytes.fill(0xff, off, off + 600);
  fs.writeFileSync(file, bytes);
  const b = await bridge({ data: seed });
  assert.equal((await b.exited).code, 78);
  assert.match(b.out, /database could not be opened|failed its integrity check/);
  assert.equal(sockets(b), 0);
  noLeaks(b);
});

test('a second bridge on the same data directory or port refuses to start', async () => {
  const first = await bridge({ script: [[{ at: 40, emit: ['connection.update', { connection: 'open' }] }]] });
  await first.until(async () => (await first.status())?.connected, 'first bridge up');
  const a = await bridge({ data: first.data });
  assert.equal((await a.exited).code, 78);
  assert.match(a.out, /another bridge \(pid \d+\) is already using/);
  assert.equal(sockets(a), 0);
  assert.equal(fs.readFileSync(path.join(first.data, 'bridge.pid'), 'utf8'), String(first.child.pid), 'the running bridge\'s lock is left alone');
  assert.equal((await first.status())?.connected, true);
  first.child.kill('SIGTERM');
  await first.exited;

  // A lock left by a crash — a dead pid, or a pid since reused by an unrelated program — does not block a start.
  for (const stale of ['999999999', String(process.pid), 'garbage']) {
    const c = await bridge({ prepare: d => fs.writeFileSync(path.join(d, 'bridge.pid'), stale), script: [[{ at: 40, emit: ['connection.update', { connection: 'open' }] }]] });
    await c.until(async () => (await c.status())?.connected, `start over a stale lock (${stale})`);
    assert.equal(fs.readFileSync(path.join(c.data, 'bridge.pid'), 'utf8'), String(c.child.pid));
    c.child.kill('SIGTERM');
    await c.exited;
  }

  const blocker = net.createServer();
  const port = await new Promise(r => blocker.listen(0, '127.0.0.1', () => r(blocker.address().port)));
  const b = await bridge({ env: { WA_MCP_PORT: String(port) } });
  assert.equal((await b.exited).code, 78);
  assert.match(b.out, /already in use/);
  assert.equal(sockets(b), 0, 'WhatsApp is not contacted unless the API port is held');
  blocker.close();
});

/* --------------------------------------------------------- full lifecycle */

const voice = voiceMsg({ from: BOB, name: 'Bob', ts: 1_750_000_100, id: 'VOICE1' });
const liveMessages = [textMsg('ZZDAEMONTEXTZZ tiles arrive Friday', { ts: 1_750_000_000, id: 'TEXT1' }), voice, imageMsg('ZZDAEMONCAPTIONZZ', { ts: 1_750_000_200, id: 'IMG1' })];
const up = [{ at: 40, emit: ['connection.update', { connection: 'open' }] }];

test('lifecycle: connect, ingest, download, survive a bad event, drop, back off, reconnect, stop on 440', async () => {
  const h = await bridge({
    env: { WA_MCP_LOG: 'trace', WA_MCP_HOST: '0.0.0.0', WA_MCP_READONLY: '0', WA_MCP_FULL_HISTORY: '', WA_MCP_PAIR_PHONE: '15550001111' },
    prepare: d => { fs.chmodSync(d, 0o755); fs.chmodSync(path.join(d, 'auth'), 0o755); },
    script: [
      [...up,
        { at: 80, emit: ['messaging-history.set', { chats: [{ id: GROUP, name: 'Riverside Fit-out', conversationTimestamp: 1_749_999_000 }], contacts: [{ id: BOB, name: 'Bob Builder', notify: 'Bob' }], messages: [textMsg('older history', { ts: 1_749_999_000, id: 'HIST1' })], isLatest: true, progress: 100 }] },
        { at: 120, emit: ['messages.upsert', { type: 'notify', messages: liveMessages }] },
        { at: 160, throw: 'messages.upsert' },
        { at: 200, emit: ['messages.upsert', { type: 'notify', messages: [null, { key: {} }, { key: { remoteJid: GROUP, id: '../../x' }, message: { conversation: { evil: 1 } } }] }] },
        { at: 2500, close: 428 }],
      [...up, { at: 2000, close: 440 }],
    ],
  });
  // 1 history + 3 live + 1 from the malformed batch (an empty shell with a hostile id; the two unusable entries are dropped).
  const s1 = await h.until(async () => { const s = await h.status(); return s?.connected && s.messages === 5 ? s : null; }, 'first connection with 5 messages');
  assert.deepEqual([s1.read_only, s1.connection, s1.me.id, s1.history_complete, s1.chats], [true, 'open', '15550009999@s.whatsapp.net', true, 1]);
  assert.deepEqual([s1.phone_resend, s1.unreadable, s1.unreadable_missing], ['on', 0, 0]);

  // Hardened settings reached the socket, whatever the environment asked for.
  const cfg = JSON.parse(h.log().find(l => l.startsWith('socket 1 ')).slice(9));
  assert.deepEqual(cfg, { markOnlineOnConnect: false, syncFullHistory: false, version: null, browser: ['Ubuntu', 'Chrome', '22.04.4'], linkPreview: false, syncsFull: false, syncsRecent: true,
    recentMessageCache: false, patchMessageBeforeSending: 'throws', cachedGroupMetadata: 'undefined', endpoint: null, agent: 'none' });
  assert.equal(s1.network, 'direct');
  assert.match(h.out, /network: direct connections to WhatsApp hosts only/);
  assert.deepEqual([s1.wa_version, s1.wa_version_source], [BUNDLED, 'bundled']);
  assert.ok(h.out.includes(`client version: ${BUNDLED} (the one the library carries); if WhatsApp rejects it, the current one is read from web.whatsapp.com (WA_MCP_VERSION_LOOKUP=0 turns this off)`), h.out);
  assert.ok(h.log().includes('getMessage undefined') && h.log().includes('askPhone never'));
  assert.ok(!h.log().some(l => l.startsWith('requestPairingCode')), 'a linked bridge never asks for a pairing code');

  // Permissions were tightened on directories that already existed, and on everything created.
  for (const d of ['', 'auth', 'media']) assert.equal(mode(path.join(h.data, d)), 0o700, d || 'data');
  for (const f of ['whatsapp.db', 'bridge.pid']) assert.equal(mode(path.join(h.data, f)), 0o600, f);

  // Listening on loopback only, despite WA_MCP_HOST=0.0.0.0. Ask the kernel which address the
  // port is bound to; a refused connection would prove the same thing, but not on machines
  // whose network layer accepts connections on behalf of ports nobody listens on.
  const bound = listeningAddresses(h.port);
  if (bound) assert.deepEqual(bound, ['127.0.0.1'], 'the API port is bound to IPv4 loopback and nothing else');
  const ext = Object.values((await import('node:os')).networkInterfaces()).flat().find(i => !i.internal && i.family === 'IPv4')?.address;
  if (ext) {
    // Whatever answers on the external address (normally nothing), it is not the bridge.
    const viaExt = await Promise.race([
      request(h.port, { path: '/status', headers: authed(), connectTo: ext }).catch(() => null),
      new Promise(r => setTimeout(r, 1500, null)),
    ]);
    const fromBridge = viaExt?.json && ('read_only' in viaExt.json || ['forbidden host', 'unauthorized'].includes(viaExt.json.error));
    assert.ok(!fromBridge, 'the bridge does not answer on a non-loopback address');
    if (!bound) assert.equal(viaExt, null, 'no kernel socket table here, so the connection itself must fail');
  }

  // Every send-shaped request fails with the right token; everything fails without it.
  for (const p of ['/send', '/send_file', '/read', '/presence', '/group_info']) {
    assert.equal((await request(h.port, { method: 'POST', path: p, headers: authed(), body: JSON.stringify({ jid: GROUP, text: 'x', path: '/etc/passwd', state: 'available' }) })).status, 404, p);
    assert.equal((await request(h.port, { method: 'POST', path: p, headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401, p);
  }
  assert.equal((await request(h.port, { path: '/status' })).status, 401);
  assert.equal((await request(h.port, { method: 'POST', path: '/download', headers: { ...authed(), authorization: `Bearer ${TOKEN}` }, body: '{}' })).status, 401, 'the bare token is not accepted');
  assert.equal((await request(h.port, { method: 'POST', path: '/download', headers: authed(), body: '{}', signWith: 'x'.repeat(40) })).status, 401);

  // Media download works, and makes no re-upload request to the sender.
  const dl = await request(h.port, { method: 'POST', path: '/download', headers: authed(), body: JSON.stringify({ jid: GROUP, id: 'VOICE1' }) });
  assert.equal(dl.status, 200, dl.text);
  assert.equal(fs.readFileSync(dl.json.path, 'utf8'), 'fake-voice-note-bytes');
  assert.ok(dl.json.path.startsWith(path.join(h.data, 'media') + path.sep));
  assert.equal(mode(dl.json.path), 0o600);
  assert.equal(dl.proven, true, 'the answer is signed by the bridge');
  assert.deepEqual(h.log().filter(l => l.startsWith('download')), ['download mmg.whatsapp.net redirect=error'], 'one request, to the media host, redirects refused');
  assert.ok(h.log().includes(`groupMetadata ${GROUP}`) === false, 'a group whose name is already known is not queried');

  // The drop: one reconnect, after a real delay, never two sockets at once.
  await h.until(() => h.out.includes('connection closed (428); reconnecting in'), 'the 428 drop');
  const droppedAt = Date.now();
  assert.equal(sockets(h), 1);
  const during = await h.status();
  assert.deepEqual([during.connected, during.messages], [false, 5], 'the API and stored history stay available while disconnected');
  await h.until(() => sockets(h) === 2, 'the reconnect');
  assert.ok(Date.now() - droppedAt >= 1500, `reconnected after ${Date.now() - droppedAt} ms, not instantly`);
  await h.until(async () => (await h.status())?.connected, 'second connection');

  // 440: another client took the session. Stop for good.
  assert.deepEqual(await h.exited, { code: 78, signal: null });
  assert.match(h.out, /Another client is using these credentials \(440/);
  assert.equal(sockets(h), 2);
  assert.ok(fs.existsSync(path.join(h.data, 'auth', 'creds.json')), 'credentials untouched on 440');
  assert.ok(!fs.existsSync(path.join(h.data, 'bridge.pid')));
  assert.equal(await h.status(), null, 'API is down');

  // Nothing sensitive reached the log, even with WA_MCP_LOG=trace requested.
  for (const s of ['ZZDAEMONTEXTZZ', 'ZZDAEMONCAPTIONZZ', 'ZZSECRETERRORZZ', 'older history', 'Bob', '15550009999', GROUP, 'creds']) assert.ok(!h.out.includes(s), `log contains ${s}`);
  assert.match(h.out, /could not store messages \(Error\)/, 'the bad event was reported by kind only');
  assert.deepEqual(lookups(h), [], 'web.whatsapp.com is asked after a 405, and at no other time');
  noLeaks(h);
});

test('an unreadable message: counted, and after a pause the owner\'s phone is asked once — unless WA_MCP_PHONE_RESEND=0, then only counted', async () => {
  const fresh = Math.floor(Date.now() / 1000) - 5;
  const script = [[...up,
    { at: 100, emit: ['messages.upsert', { type: 'notify', messages: [
      unreadableMsg({ from: BOB, name: 'Bob', ts: fresh, id: 'UNREAD1' }),
      // A view-once message: counted, never asked about.
      { key: { remoteJid: GROUP, id: 'ONCE1', fromMe: false, participant: BOB, isViewOnce: true }, messageTimestamp: fresh, pushName: 'Bob' },
      textMsg('ZZREADABLEZZ', { ts: fresh, id: 'TEXT9' })] }] },
    // The sender's device tries again and it is still unreadable: nothing is counted or asked twice.
    { at: 600, emit: ['messages.upsert', { type: 'notify', messages: [unreadableMsg({ from: BOB, name: 'Bob', ts: fresh, id: 'UNREAD1' })] }] }]];
  const [on, off] = await Promise.all([bridge({ script }), bridge({ script, env: { WA_MCP_PHONE_RESEND: '0' } })]);
  const counted = async h => { const s = await h.status(); return s?.unreadable === 2 && s.messages === 1 ? s : null; };
  const [s1, s2] = await Promise.all([on.until(() => counted(on), 'two notes (default)'), off.until(() => counted(off), 'two notes (strict)')]);
  assert.deepEqual([s1.phone_resend, s1.unreadable_missing, s2.phone_resend, s2.unreadable_missing], ['on', 2, 'off', 2]);
  assert.ok(!on.log().some(l => l.startsWith('PHONE')), 'not at once: the sender is given time to send it again');

  await on.until(() => on.log().some(l => l.startsWith('PHONE asked')), 'the request to the phone', 20_000);
  await new Promise(r => setTimeout(r, 700));
  assert.deepEqual(on.log().filter(l => l.startsWith('PHONE')), ['PHONE asked UNREAD1 to 15550009999@s.whatsapp.net keys=fromMe+id+participant+remoteJid']);
  assert.deepEqual(off.log().filter(l => l.startsWith('PHONE')), [], 'strict: the phone is never asked');
  for (const h of [on, off]) assert.ok(!h.log().some(l => l.startsWith('SENT')), 'no sending function was called');

  const rows = h => { const db = new DatabaseSync(path.join(h.data, 'whatsapp.db'), { readOnly: true }); try { return db.prepare('SELECT chat_jid, id, kind, asked_ts IS NOT NULL AS asked, resolved_ts FROM gaps ORDER BY id').all().map(r => ({ ...r })); } finally { db.close(); } };
  assert.deepEqual(rows(on), [{ chat_jid: GROUP, id: 'ONCE1', kind: 'view_once', asked: 0, resolved_ts: null }, { chat_jid: GROUP, id: 'UNREAD1', kind: 'undecryptable', asked: 1, resolved_ts: null }]);
  assert.deepEqual(rows(off).map(r => r.asked), [0, 0]);
  assert.match(on.out, /unreadable messages: the account's own phone is asked for a copy/);
  assert.match(off.out, /unreadable messages: counted only; this bridge sends no message of any kind/);
  // The strict bridge was configured with the unconditional refusal.
  for (const h of [on, off]) {
    assert.equal(JSON.parse(h.log().find(l => l.startsWith('socket 1 ')).slice(9)).patchMessageBeforeSending, 'throws');
    assert.ok(h.log().includes('askPhone never'));
    for (const s of ['UNREAD1', 'ONCE1', 'Bad MAC', 'ZZREADABLEZZ', 'Bob', GROUP]) assert.ok(!h.out.includes(s), `log contains ${s}`);
    assert.equal(h.net(), '', 'no host was resolved or contacted');
    h.child.kill('SIGTERM');
    assert.equal((await h.exited).code, 0);
  }
});

test('logged out (401): stop, set the dead credentials aside, never re-link by itself', async () => {
  const h = await bridge({ env: { WA_MCP_PAIR_PHONE: '15550001111' }, script: [[...up, { at: 150, close: 401 }]] });
  assert.equal((await h.exited).code, 78);
  assert.match(h.out, /logged out or unlinked/);
  assert.equal(sockets(h), 1);
  assert.ok(!fs.existsSync(path.join(h.data, 'auth')) && fs.existsSync(path.join(h.data, 'auth.stale', 'creds.json')));
  assert.equal(mode(path.join(h.data, 'auth.stale')), 0o700);
  assert.ok(!h.log().some(l => l.startsWith('requestPairingCode')));
  assert.deepEqual(lookups(h), [], 'web.whatsapp.com is asked after a 405, and at no other time');
  assert.ok(!fs.existsSync(path.join(h.data, 'refused.json')), 'nothing to note: without credentials the next start stops by itself');
  noLeaks(h);
});

test('banned or restricted (403): stop, keep everything, no retry', async () => {
  const h = await bridge({ script: [[...up, { at: 150, close: 403 }]] });
  assert.equal((await h.exited).code, 78);
  assert.match(h.out, /403 forbidden/);
  assert.equal(sockets(h), 1);
  assert.deepEqual(lookups(h), [], 'web.whatsapp.com is asked after a 405, and at no other time');
  noLeaks(h);
});

/* ------------------------- a refused login is not repeated by a restart */

const REFUSED = h => path.join(h.data, 'refused.json');

test('a login WhatsApp refused (403, 440, 411, 500) is noted in the data directory, and no later start contacts WhatsApp until a person acknowledges it', async () => {
  for (const code of [403, 440, 411, 500]) {
    const h = await bridge({ script: [[...up, { at: 150, close: code }]] });
    assert.equal((await h.exited).code, 78, String(code));
    const note = JSON.parse(fs.readFileSync(REFUSED(h), 'utf8'));
    assert.deepEqual(Object.keys(note).sort(), ['at', 'code', 'reason', 'setting'], 'the code, the time and the bridge\'s own sentence; nothing else');
    assert.equal(note.code, code);
    assert.equal(mode(REFUSED(h)), 0o600);
    assert.ok(!/15550009999|Assistant/.test(fs.readFileSync(REFUSED(h), 'utf8')), 'nothing about the account');

    // What a service manager, a watchdog or a rebuilt machine would do next: start it again. Three times.
    for (let i = 0; i < 3; i++) {
      const again = await bridge({ data: h.data, script: [up] });
      assert.deepEqual(await again.exited, { code: 78, signal: null }, `${code}, start ${i + 2}`);
      assert.equal(sockets(again), 0, 'no socket, so no login');
      assert.match(again.out, new RegExp(`WhatsApp refused this bridge's last login \\(status ${code}, .*npm run acknowledge`));
      assert.ok(!fs.existsSync(path.join(h.data, 'bridge.pid')));
      noLeaks(again);
    }
    assert.equal(JSON.parse(fs.readFileSync(REFUSED(h), 'utf8')).at, note.at, 'the note is the first refusal, not rewritten by the starts that were declined');

    // A person has looked.
    const ack = await bridge({ data: h.data, args: ['--acknowledge'] });
    assert.deepEqual(await ack.exited, { code: 0, signal: null });
    assert.match(ack.out, new RegExp(`acknowledged \\(status ${code}, `));
    assert.ok(!fs.existsSync(REFUSED(h)));
    assert.equal(sockets(ack), 0, 'acknowledging contacts nobody');
    const twice = await bridge({ data: h.data, args: ['--acknowledge'] });
    assert.equal((await twice.exited).code, 0);
    assert.match(twice.out, /nothing to acknowledge/);

    const ok = await bridge({ data: h.data, script: [up] });
    await ok.until(async () => (await ok.status())?.connected, 'the acknowledged bridge to connect');
    ok.child.kill('SIGTERM');
    assert.equal((await ok.exited).code, 0);
    noLeaks(ok);
  }
});

test('a note that cannot be read still holds, a stop that is not WhatsApp\'s verdict leaves none, and linking again is never held back', async () => {
  // Damaged, or not what the bridge wrote: it does not guess that all is well, and prints none of it.
  for (const text of ['', '{"code":"403"}', 'SECRET-LOOKING-GARBAGE \u0000', '[]']) {
    const h = await bridge({ script: [up], prepare: d => fs.writeFileSync(path.join(d, 'refused.json'), text) });
    assert.equal((await h.exited).code, 78, JSON.stringify(text));
    assert.equal(sockets(h), 0);
    assert.match(h.out, /could not be read/);
    assert.ok(!h.out.includes('SECRET-LOOKING-GARBAGE'));
  }
  // A dropped connection, a stop by signal, a bad setting: none of these is a refusal.
  const dropped = await bridge({ script: [[...up, { at: 150, close: 408 }], up] });
  await dropped.until(() => sockets(dropped) === 2, 'the reconnect', 20000);
  dropped.child.kill('SIGTERM');
  assert.equal((await dropped.exited).code, 0);
  assert.ok(!fs.existsSync(REFUSED(dropped)));
  // Linking is a person at the terminal. It is not held back by a note, and giving up on it writes none.
  const wait = [{ at: 30, emit: ['connection.update', { qr: 'r1' }] }, { at: 120, close: 408 }];
  const link = await bridge({ linked: false, args: ['--login', '--phone', '15550001111'], script: [wait, wait, wait],
    prepare: d => fs.writeFileSync(path.join(d, 'refused.json'), JSON.stringify({ code: 403, at: '2026-01-01T00:00:00.000Z', reason: 'x', setting: '' })) });
  assert.equal((await link.exited).code, 78);
  assert.match(link.out, /Pairing code: FAKE-CODE/);
  assert.ok(sockets(link) >= 1);
  assert.ok(!link.out.includes('refused this bridge\'s last login'));
  assert.equal(JSON.parse(fs.readFileSync(REFUSED(link), 'utf8')).code, 403, 'an unfinished link changes nothing on record');
  // A link that WhatsApp accepts ends it.
  const linked = await bridge({ linked: false, args: ['--login', '--phone', '15550001111'], script: [up],
    prepare: d => fs.writeFileSync(path.join(d, 'refused.json'), JSON.stringify({ code: 500, at: '2026-01-01T00:00:00.000Z', reason: 'x', setting: '' })) });
  await linked.until(() => !fs.existsSync(REFUSED(linked)), 'the note to go once WhatsApp accepted a login');
  linked.child.kill('SIGTERM'); await linked.exited;
});

test('acknowledging needs nothing but the data directory: no token, no proxy, no network; and it says so when pointed at the wrong place', async () => {
  const note = JSON.stringify({ code: 403, at: '2026-01-01T00:00:00.000Z', reason: 'refused', setting: '' });
  // The shell of a person who has just been told to run it: none of the bridge's settings, or settings that would stop a start.
  for (const env of [{ WA_MCP_TOKEN: '' }, { WA_MCP_TOKEN: 'short' }, { WA_MCP_PROXY: '1' }, { WA_MCP_PROXY: 'yes' }, { WA_MCP_BLOCKLIST: 'not a jid' }]) {
    const ack = await bridge({ args: ['--acknowledge'], env, prepare: d => fs.writeFileSync(path.join(d, 'refused.json'), note) });
    assert.deepEqual(await ack.exited, { code: 0, signal: null }, `${JSON.stringify(env)}\n${ack.out}`);
    assert.match(ack.out, /acknowledged \(status 403, /);
    assert.ok(!fs.existsSync(REFUSED(ack)));
    assert.deepEqual(fs.readdirSync(ack.data).sort(), ['auth'], 'nothing created: no database, no lock, no media directory');
    assert.equal(sockets(ack), 0);
    noLeaks(ack);
  }
  // A data directory that is not there is not created, and "nothing on record" is not said about it.
  const missing = path.join(tmpDataDir('daemon'), 'not-the-bridge-s');
  const wrong = await bridge({ data: missing, linked: false, args: ['--acknowledge'] });
  assert.deepEqual(await wrong.exited, { code: 1, signal: null });
  assert.match(wrong.out, /nothing to acknowledge: there is no data directory at .*not-the-bridge-s\. Is WA_MCP_DATA set as it is for the bridge\?/);
  assert.ok(!fs.existsSync(missing));
  // A note that will not go is not reported as gone.
  const stuck = await bridge({ args: ['--acknowledge'], prepare: d => { fs.mkdirSync(path.join(d, 'refused.json')); fs.writeFileSync(path.join(d, 'refused.json', 'x'), ''); } });
  assert.equal((await stuck.exited).code, 1);
  assert.match(stuck.out, /could not be removed/);
  assert.ok(!stuck.out.includes('acknowledged ('));
});

test('the connection failing under the session is not WhatsApp refusing: the bridge reconnects, notes nothing, and never advises a new link', async () => {
  // What the library reports when the proxy says no, a certificate is wrong or nobody answers: its own status 500.
  // In WhatsApp's answers 500 means a bad session, and stops the bridge for good. Here it must not.
  const h = await bridge({ script: [[...up, { at: 150, transport: { code: 'PROXY_REFUSED' } }], [{ at: 60, transport: {} }], up] });
  await h.until(async () => sockets(h) === 3 && (await h.status())?.connected, 'two failures waited out and a third login up', 30000);
  assert.match(h.out, /could not reach WhatsApp \(PROXY_REFUSED\); reconnecting in \d+s \(attempt 1\)/);
  assert.match(h.out, /could not reach WhatsApp \(no connection\); reconnecting in \d+s \(attempt 2\)/);
  assert.ok(!fs.existsSync(REFUSED(h)), 'nothing on record: WhatsApp refused nothing');
  assert.ok(!/stopping:|bad session|Link again|ZZTRANSPORTDETAILZZ/.test(h.out), h.out);
  h.child.kill('SIGTERM');
  assert.deepEqual(await h.exited, { code: 0, signal: null });
  noLeaks(h);

  // A server at WhatsApp's address turning the connection itself away: a stop, said as what it is. Not a refusal of the
  // login (there was none), so no note; and for a 401 the credentials are not set aside as if WhatsApp had logged the device out.
  for (const http of [403, 401]) {
    const away = await bridge({ script: [[...up, { at: 150, transport: { http } }], up] });
    assert.deepEqual(await away.exited, { code: 78, signal: null });
    assert.match(away.out, new RegExp(`stopping: WhatsApp's server turned the connection away before any login \\(HTTP ${http}\\)`));
    assert.equal(sockets(away), 1);
    assert.ok(!fs.existsSync(REFUSED(away)));
    assert.ok(fs.existsSync(path.join(away.data, 'auth', 'creds.json')) && !fs.existsSync(path.join(away.data, 'auth.stale')), 'the link is untouched');
    noLeaks(away);
  }
});

test('nobody reading the bridge\'s status lines any more does not end the bridge', async () => {
  // A log collector that restarts, or a supervisor that was killed: the pipe the lines go into has no reader.
  const h = await bridge({ script: [[...up, { at: 600, close: 408 }], up] });
  await h.until(async () => (await h.status())?.connected, 'connected');
  h.child.stderr.destroy(); h.child.stdout.destroy();
  // The drop makes it write lines into the broken pipe; it must reconnect all the same.
  await h.until(() => sockets(h) === 2, 'the reconnect after the drop', 20000);
  const s = await h.until(async () => { const x = await h.status(); return x?.connected ? x : null; }, 'connected again');
  assert.equal(s.connected, true);
  h.child.kill('SIGTERM');
  assert.deepEqual(await h.exited, { code: 0, signal: null });
});

/* ------------------------------------------- 405: the client version */

test('a rejected client version is on record at once: stopped while the current one is still unknown, the bridge does not announce the rejected one again at any later start', async () => {
  const waiting = h => h.until(() => /No login is attempted meanwhile; asking again in/.test(h.out), 'a lookup that did not get through');
  const first = await bridge({ script: [[{ at: 60, close: 405 }], up] });        // web.whatsapp.com cannot be reached (the default here)
  await waiting(first);
  const note = JSON.parse(fs.readFileSync(REFUSED(first), 'utf8'));
  assert.deepEqual([note.code, note.pending, note.version, note.setting], [405, true, BUNDLED, '']);
  assert.equal(mode(REFUSED(first)), 0o600);
  first.child.kill('SIGKILL');                                                    // the machine is rebuilt, or the supervisor restarts it
  await first.exited;
  assert.equal(sockets(first), 1);

  // Whatever starts it again, and however often: the question is asked first, and there is no login.
  for (const signal of ['SIGTERM', 'SIGKILL', 'SIGTERM']) {
    const again = await bridge({ data: first.data, script: [up] });
    await waiting(again);
    assert.equal(sockets(again), 0, 'no login with the version WhatsApp rejected');
    assert.ok(again.out.includes(`WhatsApp rejected client version ${BUNDLED} (405, ${note.at}) and the current one had not been found when the bridge stopped. It is not announced again: the current one is looked up first.`), again.out);
    assert.ok(lookups(again).length >= 1 && lookups(again).every(l => l === LOOKUP_LINE));
    const s = await again.status();
    assert.deepEqual([s.connected, s.connection], [false, 'closed'], 'running, answering, waiting');
    assert.equal(JSON.parse(fs.readFileSync(REFUSED(again), 'utf8')).pending, true);
    again.child.kill(signal);
    await again.exited;
    noLeaks(again);
  }

  // The question gets through: one login, with the version it named. Accepted, so nothing stays on record but the version.
  const answered = await bridge({ data: first.data, env: { WA_FAKE_SWJS: 'rev:1058888057' }, script: [up] });
  const s = await answered.until(async () => { const x = await answered.status(); return x?.connected ? x : null; }, 'the login with the version found');
  assert.deepEqual([s.wa_version, s.wa_version_source], ['2.3000.1058888057', 'looked-up']);
  assert.equal(sockets(answered), 1);
  assert.deepEqual(socketConfig(answered, 1).version, [2, 3000, 1058888057]);
  assert.ok(!fs.existsSync(REFUSED(answered)));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(answered.data, 'wa-version.json'), 'utf8')).version, [2, 3000, 1058888057]);
  answered.child.kill('SIGTERM');
  assert.equal((await answered.exited).code, 0);
  noLeaks(answered);

  const pending = d => fs.writeFileSync(path.join(d, 'refused.json'), JSON.stringify({ code: 405, at: '2026-01-01T00:00:00.000Z', reason: 'rejected', setting: '', version: BUNDLED, pending: true }));
  // The answer is the version that was rejected: nothing to log in with. From here on it is a refusal like any other.
  const same = await bridge({ env: { WA_FAKE_SWJS: `rev:${BUNDLED.split('.')[2]}` }, script: [up], prepare: pending });
  assert.equal((await same.exited).code, 78);
  assert.equal(sockets(same), 0);
  assert.equal(JSON.parse(fs.readFileSync(REFUSED(same), 'utf8')).pending, undefined, 'no longer an open question');
  const held = await bridge({ data: same.data, env: { WA_FAKE_SWJS: 'rev:1058888057' }, script: [up] });
  assert.equal((await held.exited).code, 78);
  assert.match(held.out, /WhatsApp refused this bridge's last login \(status 405, /);
  assert.deepEqual([sockets(held), lookups(held).length], [0, 0], 'neither a login nor a lookup');
  // With the lookup switched off nobody will answer the question, so it holds; and it says which settings help.
  const off = await bridge({ env: { WA_MCP_VERSION_LOOKUP: '0' }, script: [up], prepare: pending });
  assert.equal((await off.exited).code, 78);
  assert.match(off.out, /looking up the current one is switched off \(WA_MCP_VERSION_LOOKUP=0\)\. Set WA_MCP_WA_VERSION/);
  assert.deepEqual([sockets(off), lookups(off).length], [0, 0]);
  assert.equal(JSON.parse(fs.readFileSync(REFUSED(off), 'utf8')).pending, undefined);
  // A different version in use than the one on record (a new setting, or a new library): the note is about something else.
  for (const [env, prepare] of [
    [{ WA_MCP_WA_VERSION: '2.3000.1023223821' }, pending],
    [{}, d => fs.writeFileSync(path.join(d, 'refused.json'), JSON.stringify({ code: 405, at: '2026-01-01T00:00:00.000Z', reason: 'rejected', setting: '', version: '2.2000.1', pending: true }))],
  ]) {
    const moved = await bridge({ env, script: [up], prepare });
    await moved.until(async () => (await moved.status())?.connected, 'a login with the version now in use');
    assert.equal(sockets(moved), 1);
    assert.deepEqual(lookups(moved), []);
    assert.ok(!fs.existsSync(REFUSED(moved)));
    moved.child.kill('SIGTERM'); await moved.exited;
  }
});

test('client version rejected (405): the current one is read from web.whatsapp.com, once; the next login uses it, and once that is accepted it is saved', async () => {
  const NEW = '2.3000.1058888057', asList = [2, 3000, 1058888057];
  // Rejected at login, before the connection ever opens; and rejected after it had been open.
  for (const first of [[{ at: 60, close: 405 }], [...up, { at: 150, close: 405 }]]) {
    const h = await bridge({ env: { WA_FAKE_SWJS: 'rev:1058888057' }, script: [first, up] });
    const s = await h.until(async () => { const x = await h.status(); return x?.connected && sockets(h) === 2 ? x : null; }, 'the second login to be up');
    assert.deepEqual([s.wa_version, s.wa_version_source], [NEW, 'looked-up']);
    assert.equal(socketConfig(h, 1).version, null, 'the first login used the library\'s own version');
    assert.deepEqual(socketConfig(h, 2).version, asList);
    // Everything else about the second socket is what it was: only the version moved.
    assert.deepEqual({ ...socketConfig(h, 2), version: null }, socketConfig(h, 1));
    assert.deepEqual(lookups(h), [LOOKUP_LINE], 'one request: a GET that sets two fixed headers, no body, no redirect followed');
    assert.match(h.out, /closed \(405\): WhatsApp no longer accepts this client version; asking web\.whatsapp\.com for the current one/);
    assert.ok(h.out.includes(`client version is now ${NEW}; reconnecting in 2s (attempt 1)`), h.out);
    const file = path.join(h.data, 'wa-version.json');
    assert.equal(mode(file), 0o600);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(saved), ['version', 'base', 'looked_up_at']);
    assert.deepEqual(saved.version, asList);
    assert.deepEqual(saved.base, BUNDLED_LIST, 'kept against the version it replaced');
    assert.deepEqual(fs.readdirSync(h.data).filter(f => f.endsWith('.tmp')), []);
    assert.ok(!h.out.includes('ZZSECRETLOOKUPZZ'), 'nothing else from the answer is repeated');
    h.child.kill('SIGTERM');
    assert.deepEqual(await h.exited, { code: 0, signal: null });
    noLeaks(h);

    // The next start announces the saved version from the first login on, and asks nobody.
    const again = await bridge({ data: h.data, script: [up] });
    const s2 = await again.until(async () => { const x = await again.status(); return x?.connected ? x : null; }, 'the restarted bridge to be up');
    assert.deepEqual([s2.wa_version, s2.wa_version_source], [NEW, 'looked-up']);
    assert.deepEqual(socketConfig(again, 1).version, asList);
    assert.deepEqual(lookups(again), []);
    assert.match(again.out, new RegExp(`client version: ${NEW.replaceAll('.', '\\.')} \\(looked up at web\\.whatsapp\\.com on \\d{4}-\\d{2}-\\d{2}\\)`));
    again.child.kill('SIGTERM');
    assert.deepEqual(await again.exited, { code: 0, signal: null });
    noLeaks(again);
  }
});

test('405 when the lookup cannot help: stop with the reason and the setting to change; one login, one request, nothing from the answer', async () => {
  const cases = [
    ['http403', /Looking up the current version failed: web\.whatsapp\.com did not serve the file \(HTTP 403\)\./],
    ['http302', /Looking up the current version failed: web\.whatsapp\.com did not serve the file \(HTTP 302\)\./],
    ['garbage', /Looking up the current version failed: the answer from web\.whatsapp\.com did not contain a version\./],
    ['huge', /Looking up the current version failed: the answer from web\.whatsapp\.com was larger than expected\./],
    [`rev:${BUNDLED.split('.')[2]}`, new RegExp(`web\\.whatsapp\\.com names ${BUNDLED.replaceAll('.', '\\.')} as current, and that is the version that was just rejected\\.`)],
  ];
  for (const [swjs, why] of cases) {
    const h = await bridge({ env: { WA_FAKE_SWJS: swjs }, script: [[{ at: 60, close: 405 }], up, up] });
    assert.equal((await h.exited).code, 78, String(swjs));
    assert.match(h.out, /stopping: WhatsApp rejected this client version \(405\) and the bridge could not correct that by itself\. Set WA_MCP_WA_VERSION/);
    assert.match(h.out, why);
    assert.equal(sockets(h), 1, 'no second login with a version already refused');
    assert.deepEqual(lookups(h), [LOOKUP_LINE]);
    assert.ok(!h.out.includes('ZZSECRETLOOKUPZZ'), 'the answer, or the error, is never printed');
    assert.ok(!fs.existsSync(path.join(h.data, 'wa-version.json')), 'nothing is saved');
    assert.ok(fs.existsSync(path.join(h.data, 'auth', 'creds.json')), 'the link is kept: nothing is wrong with it');
    assert.ok(!fs.existsSync(path.join(h.data, 'bridge.pid')));
    noLeaks(h);
  }
});

test('405 while web.whatsapp.com cannot be reached: the lookup is repeated with backoff, no login is, and when it gets through there is one', async () => {
  const h = await bridge({ script: [[...up, { at: 150, close: 405 }], up, up] });
  await h.until(() => lookups(h).length >= 2, 'a second lookup');
  assert.match(h.out, /Looking up the current version failed: web\.whatsapp\.com could not be reached\. No login is attempted meanwhile; asking again in 2s \(lookup 1\)/);
  assert.match(h.out, /asking again in [3-5]s \(lookup 2\)/);
  assert.equal(sockets(h), 1, 'no login while the version is unknown');
  const waiting = await h.status();
  assert.deepEqual([waiting.connected, waiting.connection, waiting.wa_version_source], [false, 'closed', 'bundled'], 'still running and answering');
  assert.match(waiting.last_error, /405.*could not be looked up yet/);
  assert.ok(!fs.existsSync(path.join(h.data, 'wa-version.json')));
  assert.ok(!h.out.includes('stopping:'), h.out);

  // The file becomes readable: the next lookup finds the version, and one login follows.
  h.setSwjs('rev:1058888057');
  const s = await h.until(async () => { const x = await h.status(); return x?.connected ? x : null; }, 'the login after the lookup got through', 20000);
  assert.deepEqual([s.wa_version, s.wa_version_source, s.last_error], ['2.3000.1058888057', 'looked-up', null]);
  assert.equal(sockets(h), 2);
  assert.deepEqual(socketConfig(h, 2).version, [2, 3000, 1058888057]);
  assert.ok(lookups(h).every(l => l === LOOKUP_LINE), 'every lookup is the same plain request');
  assert.ok(!h.out.includes('ZZSECRETLOOKUPZZ'));
  h.child.kill('SIGTERM');
  assert.deepEqual(await h.exited, { code: 0, signal: null });
  noLeaks(h);
});

test('405 while WhatsApp\'s server says it is busy (503, 429): one lookup, the next not for minutes, no login, and the bridge keeps running', async () => {
  for (const swjs of ['http503', 'http429']) {
    const h = await bridge({ env: { WA_FAKE_SWJS: swjs }, script: [[{ at: 60, close: 405 }], up, up] });
    await h.until(() => /\(lookup 1\)/.test(h.out), 'the first lookup to be answered');
    const said = new RegExp(`did not serve the file \\(HTTP ${swjs.slice(4)}\\)\\. No login is attempted meanwhile; asking again in (\\d+)s \\(lookup 1\\)`).exec(h.out);
    assert.ok(said, h.out);
    assert.ok(Number(said[1]) >= 240 && Number(said[1]) <= 360, `the slowest pace from the start, not ${said[1]}s`);
    await new Promise(r => setTimeout(r, 2500));          // long enough for a two-second retry to have shown itself
    assert.deepEqual(lookups(h), [LOOKUP_LINE]);
    assert.equal(sockets(h), 1);
    const waiting = await h.status();
    assert.deepEqual([waiting.connected, waiting.connection], [false, 'closed']);
    assert.ok(!h.out.includes('stopping:') && !h.out.includes('ZZSECRETLOOKUPZZ'), h.out);
    h.child.kill('SIGTERM');
    assert.deepEqual(await h.exited, { code: 0, signal: null });
    noLeaks(h);
  }
});

test('405 again with the version just looked up: stop after two logins and one request, say that both were refused, and keep nothing of it', async () => {
  const h = await bridge({ env: { WA_FAKE_SWJS: 'rev:1058888057' }, script: [[{ at: 60, close: 405 }], [{ at: 60, close: 405 }], up, up] });
  assert.equal((await h.exited).code, 78);
  assert.match(h.out, /could not correct that by itself\..*The version looked up at web\.whatsapp\.com \(2\.3000\.1058888057\) was rejected as well\./);
  assert.equal(sockets(h), 2);
  assert.deepEqual(lookups(h), [LOOKUP_LINE]);
  assert.ok(!fs.existsSync(path.join(h.data, 'wa-version.json')), 'a version WhatsApp never accepted is not saved');
  noLeaks(h);

  // Started again with nothing changed, by hand or by whatever restarts things after the machine was rebuilt:
  // the refusal is on record, so no login and no request. It says what was refused and what allows a start.
  const again = await bridge({ data: h.data, env: { WA_FAKE_SWJS: 'rev:1058888057' }, script: [up] });
  assert.equal((await again.exited).code, 78);
  assert.match(again.out, /WhatsApp refused this bridge's last login \(status 405, \d{4}-.*rejected this client version.*npm run acknowledge/);
  assert.equal(sockets(again), 0);
  assert.deepEqual(lookups(again), []);
  noLeaks(again);

  // The way out the message names: set WA_MCP_WA_VERSION. It is used as given, and nobody is asked.
  const fixed = await bridge({ data: h.data, env: { WA_MCP_WA_VERSION: '2.3000.1066666666', WA_FAKE_SWJS: 'rev:1058888057' }, script: [up] });
  const s = await fixed.until(async () => { const x = await fixed.status(); return x?.connected ? x : null; }, 'up');
  assert.deepEqual([s.wa_version, s.wa_version_source], ['2.3000.1066666666', 'configured']);
  assert.deepEqual(socketConfig(fixed, 1).version, [2, 3000, 1066666666]);
  assert.deepEqual(lookups(fixed), []);
  assert.match(fixed.out, /WA_MCP_WA_VERSION has changed since WhatsApp rejected the client version/);
  assert.ok(!fs.existsSync(path.join(h.data, 'refused.json')), 'changing the setting is the fix the message asked for; no second step');
  fixed.child.kill('SIGTERM'); await fixed.exited;
  noLeaks(fixed);
});

test('a looked-up version that was accepted and saved, then refused within the minute: the bridge stops and the saved file goes', async () => {
  const h = await bridge({ env: { WA_FAKE_SWJS: 'rev:1058888057' }, script: [[{ at: 60, close: 405 }], [...up, { at: 400, close: 405 }], up] });
  await h.until(() => fs.existsSync(path.join(h.data, 'wa-version.json')), 'the accepted version to be saved');
  assert.equal((await h.exited).code, 78);
  assert.match(h.out, /\(2\.3000\.1058888057\) was rejected as well\./);
  assert.equal(sockets(h), 2);
  assert.deepEqual(lookups(h), [LOOKUP_LINE], 'no second lookup: the connection had not held');
  assert.ok(!fs.existsSync(path.join(h.data, 'wa-version.json')));
  noLeaks(h);
});

test('WA_MCP_VERSION_LOOKUP=0: a 405 stops the bridge at once and web.whatsapp.com is never asked', async () => {
  for (const first of [[{ at: 60, close: 405 }], [...up, { at: 150, close: 405 }]]) {
    const h = await bridge({ env: { WA_MCP_VERSION_LOOKUP: '0', WA_FAKE_SWJS: 'rev:1058888057' }, script: [first, up] });
    assert.equal((await h.exited).code, 78);
    assert.match(h.out, /rejected this client version \(405\).*WA_MCP_WA_VERSION.*Looking the version up is switched off \(WA_MCP_VERSION_LOOKUP=0\)\./);
    assert.ok(h.out.includes(`client version: ${BUNDLED} (the one the library carries); if WhatsApp rejects it, the bridge stops (WA_MCP_VERSION_LOOKUP=0)`), h.out);
    assert.equal(sockets(h), 1);
    assert.deepEqual(lookups(h), []);
    assert.ok(!fs.existsSync(path.join(h.data, 'wa-version.json')));
    assert.ok(fs.existsSync(path.join(h.data, 'auth', 'creds.json')));
    noLeaks(h);
  }
});

test('a version set in WA_MCP_WA_VERSION: used as given, replaced after a 405 for as long as the setting stays, and obeyed again as soon as it changes', async () => {
  // Out of date: refused, looked up, replaced for this run.
  const h = await bridge({ env: { WA_MCP_WA_VERSION: '2.3000.1011111111', WA_FAKE_SWJS: 'rev:1058888057' }, script: [[{ at: 60, close: 405 }], up] });
  const s = await h.until(async () => { const x = await h.status(); return x?.connected && sockets(h) === 2 ? x : null; }, 'the second login to be up');
  assert.deepEqual(socketConfig(h, 1).version, [2, 3000, 1011111111]);
  assert.deepEqual(socketConfig(h, 2).version, [2, 3000, 1058888057]);
  assert.deepEqual([s.wa_version, s.wa_version_source], ['2.3000.1058888057', 'looked-up']);
  assert.ok(h.out.includes('client version: 2.3000.1011111111 (set in WA_MCP_WA_VERSION)'), h.out);
  assert.ok(h.out.includes('client version is now 2.3000.1058888057 (WA_MCP_WA_VERSION (2.3000.1011111111) is out of date and can be removed); reconnecting in 2s'), h.out);
  h.child.kill('SIGTERM'); await h.exited;
  noLeaks(h);

  const start = async version => {
    const b = await bridge({ data: h.data, env: version ? { WA_MCP_WA_VERSION: version } : {}, script: [up] });
    const st = await b.until(async () => { const x = await b.status(); return x?.connected ? x : null; }, 'up');
    const used = [st.wa_version, st.wa_version_source, socketConfig(b, 1).version, lookups(b).length];
    b.child.kill('SIGTERM'); await b.exited;
    noLeaks(b);
    return used;
  };
  // The same stale setting at the next start: the saved version is used at once. No refused login, no request.
  assert.deepEqual(await start('2.3000.1011111111'), ['2.3000.1058888057', 'looked-up', [2, 3000, 1058888057], 0]);
  // A setting made since, later or earlier than the saved version: used as given.
  assert.deepEqual(await start('2.3000.1099999999'), ['2.3000.1099999999', 'configured', [2, 3000, 1099999999], 0]);
  assert.deepEqual(await start('2.3000.1022222222'), ['2.3000.1022222222', 'configured', [2, 3000, 1022222222], 0]);
  // The setting removed: the library's version again, not one that was looked up for a different setting.
  assert.deepEqual(await start(null), [BUNDLED, 'bundled', null, 0]);
});

test('a WA_MCP_WA_VERSION the bridge could not announce stops the start; it is never dropped in silence', async () => {
  for (const bad of ['0.3000.1058888057', '2.3000', '2.3000.1058888057.1', '2.3000.99999999999', '2.3000.4294967296', '2.3000.-5', '2.3000.1058888057abc', '2.3000.1e3', 'latest', '2..1']) {
    const h = await bridge({ env: { WA_MCP_WA_VERSION: bad }, script: [up] });
    assert.equal((await h.exited).code, 78, bad);
    assert.match(h.out, /WA_MCP_WA_VERSION must look like 2\.3000\.1023223821/);
    assert.deepEqual(h.log(), [], 'before any socket');
    noLeaks(h);
  }
  // The two spellings that are accepted.
  for (const good of ['2.3000.1058888057', ' 2,3000,1058888057 ']) {
    const h = await bridge({ env: { WA_MCP_WA_VERSION: good }, script: [up] });
    const s = await h.until(async () => { const x = await h.status(); return x?.connected ? x : null; }, 'up');
    assert.deepEqual([s.wa_version, s.wa_version_source], ['2.3000.1058888057', 'configured']);
    h.child.kill('SIGTERM'); await h.exited;
  }
});

test('a saved version file that is not what the bridge wrote is ignored, never trusted and never printed', async () => {
  const base = `"base":[${BUNDLED_LIST}]`;
  const junk = [`{"version":[2,3000,"ZZJUNKZZ"],${base}}`, 'ZZJUNKZZ', `{"version":[9,9],${base}}`, `{"version":[2,3000,1],${base},"pad":"${'Z'.repeat(2000)}"}`, `{"version":[2,3000,-5],${base}}`, '[]',
    // Well formed, but not something a lookup produces, or not looked up against the setting in force now.
    `{"version":[9,9,9],${base}}`, `{"version":[3,3000,1058888057],${base}}`, '{"version":[2,3000,1058888057]}', '{"version":[2,3000,1058888057],"base":[2,3000,1]}',
    `{"version":[2,3000,1058888057],"base":"ZZJUNKZZ"}`];
  for (const content of junk) {
    const h = await bridge({ script: [up], prepare: d => fs.writeFileSync(path.join(d, 'wa-version.json'), content) });
    const s = await h.until(async () => { const x = await h.status(); return x?.connected ? x : null; }, 'up');
    assert.deepEqual([s.wa_version, s.wa_version_source], [BUNDLED, 'bundled'], content.slice(0, 30));
    assert.equal(socketConfig(h, 1).version, null);
    assert.ok(!h.out.includes('ZZJUNKZZ'));
    h.child.kill('SIGTERM'); await h.exited;
    noLeaks(h);
  }
});

test('linking with a version WhatsApp refuses: looked up once, then one pairing code, and still three attempts in all', async () => {
  const wait = [{ at: 30, emit: ['connection.update', { qr: 'r1' }] }, { at: 60, emit: ['connection.update', { qr: 'r2' }] }, { at: 120, close: 408 }];
  const h = await bridge({ linked: false, args: ['--login', '--phone', '+1 (555) 000-1111'], env: { WA_FAKE_SWJS: 'rev:1058888057' }, script: [[{ at: 40, close: 405 }], wait, wait, wait, wait] });
  assert.equal((await h.exited).code, 78);
  assert.match(h.out, /Pairing code: FAKE-CODE/);
  assert.match(h.out, /Linking was not completed/);
  assert.deepEqual(h.log().filter(l => l.startsWith('requestPairingCode')), ['requestPairingCode 15550001111']);
  assert.deepEqual(lookups(h), [LOOKUP_LINE]);
  assert.deepEqual(socketConfig(h, 2).version, [2, 3000, 1058888057]);
  assert.equal(sockets(h), 3);
  noLeaks(h);

  // While linking, a lookup that does not get through is not waited out: the person at the terminal gets the reason and the prompt back.
  for (const swjs of [undefined, 'http503']) {
    const stuck = await bridge({ linked: false, args: ['--login', '--phone', '15550001111'], env: swjs ? { WA_FAKE_SWJS: swjs } : {}, script: [[{ at: 40, close: 405 }], wait, wait] });
    assert.equal((await stuck.exited).code, 78);
    assert.match(stuck.out, /could not correct that by itself\..*Looking up the current version failed: web\.whatsapp\.com (could not be reached|did not serve the file \(HTTP 503\))\./);
    assert.deepEqual(lookups(stuck), [LOOKUP_LINE]);
    assert.equal(sockets(stuck), 1);
    assert.deepEqual(stuck.log().filter(l => l.startsWith('requestPairingCode')), []);
    noLeaks(stuck);
  }
});

test('--check-version: prints the version in use and the current one, exits 0 or 1, and touches nothing', async () => {
  const fresh = () => path.join(tmpDataDir('check'), 'data');
  const ok = await bridge({ args: ['--check-version'], env: { WA_FAKE_SWJS: 'rev:1058888057' }, data: fresh(), linked: false });
  assert.deepEqual(await ok.exited, { code: 0, signal: null });
  assert.ok(ok.out.includes(`client version in use: ${BUNDLED} (the one the library carries)`), ok.out);
  assert.ok(ok.out.includes('current at web.whatsapp.com: 2.3000.1058888057'), ok.out);
  assert.ok(!fs.existsSync(ok.data), 'the data directory was not even created');
  assert.deepEqual(ok.log(), [LOOKUP_LINE], 'one request, no socket, no credentials read');
  assert.equal(await ok.status(), null, 'nothing is listening');
  noLeaks(ok);

  for (const [swjs, expected] of [[undefined, /not available \(web\.whatsapp\.com could not be reached\)/], ['http503', /not available \(web\.whatsapp\.com did not serve the file, HTTP 503\)/],
    ['http302', /not available \(web\.whatsapp\.com did not serve the file, HTTP 302\)/], ['garbage', /not available \(the answer from web\.whatsapp\.com did not contain a version\)/]]) {
    const bad = await bridge({ args: ['--check-version'], env: swjs ? { WA_FAKE_SWJS: swjs } : {}, data: fresh(), linked: false });
    assert.deepEqual(await bad.exited, { code: 1, signal: null });
    assert.match(bad.out, expected);
    assert.ok(!bad.out.includes('ZZSECRETLOOKUPZZ'));
    assert.ok(!fs.existsSync(bad.data));
    assert.deepEqual(bad.log(), [LOOKUP_LINE]);
    noLeaks(bad);
  }

  // Beside a running bridge: it neither takes the lock nor disturbs it, and reports the saved version without changing the file.
  const running = await bridge({ script: [up], prepare: d => fs.writeFileSync(path.join(d, 'wa-version.json'), `{"version":[2,3000,1050000000],"base":[${BUNDLED_LIST}],"looked_up_at":"2026-01-02T03:04:05.000Z"}\n`, { mode: 0o600 }) });
  await running.until(async () => (await running.status())?.connected, 'the bridge to be up');
  const before = fs.readdirSync(running.data).sort();
  const beside = await bridge({ args: ['--check-version'], env: { WA_FAKE_SWJS: 'rev:1058888057' }, data: running.data, linked: false });
  assert.deepEqual(await beside.exited, { code: 0, signal: null });
  assert.ok(beside.out.includes('client version in use: 2.3000.1050000000 (looked up at web.whatsapp.com on 2026-01-02)'), beside.out);
  assert.deepEqual(fs.readdirSync(running.data).sort(), before);
  assert.equal(JSON.parse(fs.readFileSync(path.join(running.data, 'wa-version.json'), 'utf8')).version[2], 1050000000, 'a check never changes what the bridge uses');
  assert.equal(fs.readFileSync(path.join(running.data, 'bridge.pid'), 'utf8'), String(running.child.pid));
  assert.equal((await running.status()).connected, true);
  running.child.kill('SIGTERM'); await running.exited;

  // Without a token it stops like the bridge does, before asking anyone.
  const noToken = await bridge({ args: ['--check-version'], env: { WA_MCP_TOKEN: '', WA_FAKE_SWJS: 'rev:1058888057' }, data: fresh(), linked: false });
  assert.equal((await noToken.exited).code, 78);
  assert.deepEqual(noToken.log(), []);

  // WA_MCP_VERSION_LOOKUP=0 is about what the bridge does by itself after a 405. A check a person asks for is still made.
  const asked = await bridge({ args: ['--check-version'], env: { WA_MCP_VERSION_LOOKUP: '0', WA_FAKE_SWJS: 'rev:1058888057' }, data: fresh(), linked: false });
  assert.deepEqual(await asked.exited, { code: 0, signal: null });
  assert.deepEqual(asked.log(), [LOOKUP_LINE]);

  // With the proxy on, the check takes the proxy's route like everything else, and has no other.
  const proxy = await startFakeProxy({ behaviour: () => '403' });
  try {
    const PASS = 'ZZPROXYPASSZZ';
    const viaProxy = await bridge({ args: ['--check-version'], data: fresh(), linked: false,
      env: { WA_MCP_PROXY: '1', HTTPS_PROXY: `http://bridge-user:${PASS}@127.0.0.1:${proxy.port}`, WA_FAKE_SWJS: 'rev:1058888057' } });
    assert.deepEqual(await viaProxy.exited, { code: 1, signal: null });
    assert.match(viaProxy.out, /not available \(web\.whatsapp\.com could not be reached\)/);
    assert.deepEqual(proxy.lines(), ['CONNECT web.whatsapp.com:443 HTTP/1.1']);
    assert.deepEqual(viaProxy.log(), [], 'the direct route was not used');
    for (const secret of [PASS, 'bridge-user']) assert.ok(!viaProxy.out.includes(secret));
    assert.ok(!fs.existsSync(viaProxy.data));
  } finally { await proxy.close(); }
});

test('media failure inside the daemon: clean 502, no path or key in the reply or the log', async () => {
  // Includes the failures that used to take the whole process down: a connection that dies mid-file.
  for (const mode of ['throw', 'http404', 'midstream', 'badmac', 'truncated']) {
    const h = await bridge({ env: { WA_FAKE_MEDIA_FAIL: mode }, script: [[...up, { at: 80, emit: ['messages.upsert', { type: 'notify', messages: [voice] }] }]] });
    await h.until(async () => (await h.status())?.messages === 1, 'ingest');
    const dl = await request(h.port, { method: 'POST', path: '/download', headers: authed(), body: JSON.stringify({ jid: GROUP, id: 'VOICE1' }) });
    assert.equal(dl.status, 502, `${mode}: ${dl.text}`);
    assert.ok(!dl.text.includes('ZZSECRETPATHZZ') && !h.out.includes('ZZSECRETPATHZZ'));
    assert.ok(!h.out.includes('unexpected error') && !h.out.includes('unexpected rejection'), `${mode}: ${h.out}`);
    assert.equal((await h.status()).connected, true, `${mode}: still running`);
    assert.deepEqual(fs.readdirSync(path.join(h.data, 'media'), { recursive: true }).filter(f => String(f).endsWith('.part')), []);
    h.child.kill('SIGTERM');
    assert.deepEqual(await h.exited, { code: 0, signal: null });
    noLeaks(h);
  }
  const h = await bridge({ env: { WA_FAKE_MEDIA_FAIL: 'throw' }, script: [[...up]] });
  await h.until(async () => (await h.status())?.connected, 'up');
  h.child.kill('SIGTERM');
  assert.deepEqual(await h.exited, { code: 0, signal: null });
  assert.ok(!fs.existsSync(path.join(h.data, 'bridge.pid')));
  assert.ok(h.log().some(l => l.startsWith('end ')), 'the socket was closed on shutdown');
  noLeaks(h);
});

/* ------------------------------------------------------------ the proxy */

test('WA_MCP_PROXY that cannot work: the bridge stops before touching disk, network or WhatsApp, and never repeats the address', async () => {
  const SECRET = 'ZZPROXYSECRETZZ', ADDRESS = '203.0.113.77';
  const cases = [
    [{ WA_MCP_PROXY: '1' }, /neither HTTPS_PROXY nor ALL_PROXY is set/],
    [{ WA_MCP_PROXY: '1', HTTP_PROXY: `http://u:${SECRET}@${ADDRESS}:3128`, NO_PROXY: '*' }, /neither HTTPS_PROXY nor ALL_PROXY is set/],
    [{ WA_MCP_PROXY: `http://u:${SECRET}@${ADDRESS}:3128` }, /WA_MCP_PROXY must be 1 or 0/],
    [{ WA_MCP_PROXY: 'true', HTTPS_PROXY: `http://u:${SECRET}@${ADDRESS}:3128` }, /WA_MCP_PROXY must be 1 or 0/],
    [{ WA_MCP_PROXY: '1', ALL_PROXY: `socks5://u:${SECRET}@${ADDRESS}:1080` }, /ALL_PROXY is not an http:\/\/ proxy/],
    [{ WA_MCP_PROXY: '1', HTTPS_PROXY: `https://u:${SECRET}@${ADDRESS}:3128` }, /HTTPS_PROXY is not an http:\/\/ proxy/],
    [{ WA_MCP_PROXY: '1', HTTPS_PROXY: `http://u:${SECRET}@${ADDRESS}:99999` }, /HTTPS_PROXY could not be read/],
  ];
  for (const [env, expected] of cases) {
    const data = path.join(tmpDataDir('proxybad'), 'data');
    const h = await bridge({ env, data, linked: false });
    assert.deepEqual(await h.exited, { code: 78, signal: null }, JSON.stringify(Object.keys(env)));
    assert.match(h.out, expected);
    assert.ok(!h.out.includes(SECRET) && !h.out.includes(ADDRESS), 'neither the credential nor the address is printed');
    assert.ok(!fs.existsSync(data), 'data directory was not even created');
    assert.deepEqual(h.log(), []);
    noLeaks(h);
  }
});

test('WA_MCP_PROXY=1: the socket is given the tunnel, a download asks the proxy for mmg.whatsapp.net and nothing else, and a refusing or TLS-inspecting proxy is a clean failure', async () => {
  // The stand-in server behind the proxy has a certificate no public authority signed: to the bridge it is
  // indistinguishable from a proxy that opens TLS. So here every download must fail, closed, after reaching the proxy.
  const origin = await startFakeOrigin();
  let mode = 'tunnel';
  const proxy = await startFakeProxy({ behaviour: () => mode, upstream: () => origin.port });
  const USER = 'bridge-user', PASS = 'ZZPROXYPASSZZ', BASIC = Buffer.from(`${USER}:${PASS}`).toString('base64');
  const h = await bridge({
    env: { WA_MCP_PROXY: '1', HTTPS_PROXY: `http://${USER}:${PASS}@127.0.0.1:${proxy.port}`, ALL_PROXY: 'socks5://198.51.100.1:9', WA_MCP_LOG: 'trace' },
    script: [[...up, { at: 80, emit: ['messages.upsert', { type: 'notify', messages: liveMessages }] }]],
  });
  try {
    const s = await h.until(async () => { const x = await h.status(); return x?.connected && x.messages === 3 ? x : null; }, 'connected with 3 messages');
    assert.equal(s.network, 'proxy');
    assert.equal(s.proxy_error, null, 'nothing has gone wrong with the proxy yet');
    assert.match(h.out, /network: WhatsApp is reached through the HTTP proxy named in HTTPS_PROXY \(WA_MCP_PROXY=1\); the proxy is asked for WhatsApp hosts only/);
    const cfg = JSON.parse(h.log().find(l => l.startsWith('socket 1 ')).slice(9));
    // The route is the only thing that differs from a direct bridge: every setting that decides what may be sent is the same.
    assert.deepEqual(cfg, { markOnlineOnConnect: false, syncFullHistory: false, version: null, browser: ['Ubuntu', 'Chrome', '22.04.4'], linkPreview: false, syncsFull: false, syncsRecent: true,
      recentMessageCache: false, patchMessageBeforeSending: 'throws', cachedGroupMetadata: 'undefined', endpoint: null, agent: 'set' });
    assert.ok(h.log().includes('getMessage undefined') && h.log().includes('askPhone never'));
    assert.deepEqual(proxy.seen, [], 'nothing is asked of the proxy until there is something to fetch');

    const download = id => request(h.port, { method: 'POST', path: '/download', headers: authed(), body: JSON.stringify({ jid: GROUP, id }) });
    const dl = await download('VOICE1');
    assert.equal(dl.status, 502, dl.text);
    assert.equal(proxy.seen.length, 1);
    assert.equal(proxy.seen[0].raw, `CONNECT mmg.whatsapp.net:443 HTTP/1.1\r\nHost: mmg.whatsapp.net:443\r\nProxy-Authorization: Basic ${BASIC}`);
    await h.until(() => /proxy: the connection it opened did not present WhatsApp's own certificate; a proxy that inspects TLS is not accepted/.test(h.out), 'the TLS refusal to be reported');
    // The same in the status answer, as one fixed word: what a keeper decides on (deploy/keeper.mjs), since it cannot read the bridge's lines.
    assert.equal((await h.status()).proxy_error, 'PROXY_TLS');

    mode = '403';
    assert.equal((await download('IMG1')).status, 502);
    await h.until(() => /proxy: refused to open a tunnel to WhatsApp \(HTTP 403\)/.test(h.out), 'the 403 to be reported');
    assert.equal((await h.status()).proxy_error, 'HTTP 403');
    mode = '407';
    assert.equal((await download('VOICE1')).status, 502);
    await h.until(() => /proxy: asked for credentials, or did not accept the ones in the proxy address \(HTTP 407\)/.test(h.out), 'the 407 to be reported');
    const refusedCredentials = await h.status();
    assert.deepEqual([refusedCredentials.proxy_error, refusedCredentials.connected, refusedCredentials.last_error], ['HTTP 407', true, null],
      'the open session is not disturbed, so only this field says that the next tunnel would be refused');
    mode = 'close';
    assert.equal((await download('IMG1')).status, 502);
    assert.equal((await h.status()).proxy_error, 'PROXY_CLOSED');

    assert.deepEqual(proxy.lines(), Array(4).fill('CONNECT mmg.whatsapp.net:443 HTTP/1.1'), 'four attempts, four requests, all for the media host');
    assert.ok(!h.log().some(l => l.startsWith('download ')), 'the ordinary fetch was never used');
    assert.equal((await h.status()).connected, true, 'still running');
    assert.ok(!h.out.includes('unexpected error') && !h.out.includes('unexpected rejection'), h.out);
    const everything = `${h.out}\n${dl.text}\n${JSON.stringify(await h.status())}\n${h.log().join('\n')}`;
    for (const secret of [PASS, USER, BASIC, `:${proxy.port}`, '198.51.100.1']) assert.ok(!everything.includes(secret), `"${secret}" appears in the output, a reply or the log`);
    assert.deepEqual(fs.readdirSync(path.join(h.data, 'media'), { recursive: true }).filter(f => String(f).endsWith('.part')), []);
    h.child.kill('SIGTERM');
    assert.deepEqual(await h.exited, { code: 0, signal: null });
    noLeaks(h);
  } finally { h.child.kill('SIGKILL'); await proxy.close(); await origin.close(); }
});

test('WA_MCP_PROXY=1 and a 405: the lookup goes through the proxy too and asks it for web.whatsapp.com only; a proxy that opens TLS, refuses or hangs up is waited out without a login', async t => {
  const reached = [];
  const origin = await startFakeOrigin((req, res) => { reached.push(req.url); res.end('{"client_revision":1058888057}'); });
  t.after(() => origin.close());     // also when an assertion below fails: an open server would keep this file from finishing
  for (const [behaviour, said] of [
    ['tunnel', /proxy: the connection it opened did not present WhatsApp's own certificate; a proxy that inspects TLS is not accepted/],
    ['403', /proxy: refused to open a tunnel to WhatsApp \(HTTP 403\)/],
    ['407', /proxy: asked for credentials, or did not accept the ones in the proxy address \(HTTP 407\)/],
    ['close', null],
  ]) {
    const proxy = await startFakeProxy({ behaviour: () => behaviour, upstream: () => origin.port });
    const PASS = 'ZZPROXYPASSZZ';
    const h = await bridge({ env: { WA_MCP_PROXY: '1', HTTPS_PROXY: `http://bridge-user:${PASS}@127.0.0.1:${proxy.port}`, WA_FAKE_SWJS: 'rev:1058888057' }, script: [[{ at: 60, close: 405 }], up] });
    try {
      await h.until(() => proxy.lines().length >= 2 && /\(lookup 2\)/.test(h.out), 'a second lookup through the proxy');
      assert.deepEqual([...new Set(proxy.lines())], ['CONNECT web.whatsapp.com:443 HTTP/1.1'], 'the proxy is asked for that host and nothing else');
      assert.match(h.out, /Looking up the current version failed: web\.whatsapp\.com could not be reached\. No login is attempted meanwhile; asking again in 2s \(lookup 1\)/);
      if (said) assert.match(h.out, said);
      // A refusal is reported once however often it repeats. (A tunnel that opens and then fails TLS is reported per attempt.)
      if (/^40\d$/.test(behaviour)) assert.equal(h.out.split('\n').filter(l => said.test(l)).length, 1, 'the same refusal is not repeated in the log');
      assert.deepEqual(lookups(h), [], 'the stand-in for a direct fetch was never used: with a proxy there is no other route');
      assert.equal(sockets(h), 1);
      assert.equal((await h.status()).connection, 'closed');
      assert.ok(!fs.existsSync(path.join(h.data, 'wa-version.json')));
      assert.ok(!h.out.includes('stopping:'), h.out);
      for (const secret of [PASS, 'bridge-user', `:${proxy.port}`, 'ZZSECRETLOOKUPZZ']) assert.ok(!h.out.includes(secret), `"${secret}" appears in the output`);
      assert.deepEqual(reached, [], 'no request was sent over a connection whose certificate was not WhatsApp\'s');
      h.child.kill('SIGTERM');
      assert.deepEqual(await h.exited, { code: 0, signal: null });
      noLeaks(h);
    } finally { h.child.kill('SIGKILL'); await proxy.close(); }
  }
});

test('without WA_MCP_PROXY=1 the proxy variables are ignored: the proxy is never contacted, even when Node itself is told to use it', async t => {
  const proxy = await startFakeProxy();
  t.after(() => proxy.close());      // also when an assertion below fails: an open server would keep this file from finishing
  const address = `http://someone:ZZPROXYPASSZZ@127.0.0.1:${proxy.port}`;
  for (const setting of [{}, { WA_MCP_PROXY: '0' }, { WA_MCP_PROXY: '' }]) {
    const h = await bridge({
      env: { ...setting, HTTPS_PROXY: address, https_proxy: address, HTTP_PROXY: address, ALL_PROXY: address, NODE_USE_ENV_PROXY: '1' },
      script: [[...up, { at: 80, emit: ['messages.upsert', { type: 'notify', messages: [voice] }] }]],
    });
    const s = await h.until(async () => { const x = await h.status(); return x?.connected && x.messages === 1 ? x : null; }, 'connected');
    assert.equal(s.network, 'direct');
    assert.equal(JSON.parse(h.log().find(l => l.startsWith('socket 1 ')).slice(9)).agent, 'none');
    const dl = await request(h.port, { method: 'POST', path: '/download', headers: authed(), body: JSON.stringify({ jid: GROUP, id: 'VOICE1' }) });
    assert.equal(dl.status, 200, dl.text);
    assert.ok(h.log().includes('download mmg.whatsapp.net redirect=error'), 'the download took the ordinary, direct path (a stand-in here)');
    h.child.kill('SIGTERM');
    assert.deepEqual(await h.exited, { code: 0, signal: null });
    assert.ok(!h.out.includes('ZZPROXYPASSZZ'));
    noLeaks(h);
  }
  assert.deepEqual(proxy.seen, [], 'not one connection reached the proxy');
});

test('the free-space reserve reaches the running bridge: with a reserve no disk can meet, a download is refused before anything is fetched', async () => {
  const h = await bridge({ env: { WA_MCP_MIN_FREE_MB: '999999999' }, script: [[...up, { at: 80, emit: ['messages.upsert', { type: 'notify', messages: [voice] }] }]] });
  await h.until(async () => (await h.status())?.messages === 1, 'ingest');
  const dl = await request(h.port, { method: 'POST', path: '/download', headers: authed(), body: JSON.stringify({ jid: GROUP, id: 'VOICE1' }) });
  assert.equal(dl.status, 507, dl.text);
  assert.match(dl.json.error, /free disk space/);
  assert.ok(!h.log().some(l => l.startsWith('download ')), 'nothing was fetched');
  const written = fs.readdirSync(path.join(h.data, 'media'), { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => e.name);
  assert.deepEqual(written, [], 'no file was written, not even a partial one');
  h.child.kill('SIGTERM');
  assert.deepEqual(await h.exited, { code: 0, signal: null });
  noLeaks(h);
});

test('a group seen for the first time gets its name with one metadata query, not one per message', async () => {
  const g = '120363222222222222@g.us';
  const burst = Array.from({ length: 30 }, (_, i) => textMsg(`m${i}`, { chat: g, id: `B${i}` }));
  const h = await bridge({ script: [[...up, { at: 80, emit: ['messages.upsert', { type: 'notify', messages: burst.slice(0, 10) }] },
    { at: 120, emit: ['messages.upsert', { type: 'notify', messages: burst.slice(10, 20) }] }, { at: 160, emit: ['messages.upsert', { type: 'notify', messages: burst.slice(20) }] }]] });
  await h.until(async () => (await h.status())?.messages === 30, 'ingest');
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(h.log().filter(l => l.startsWith('groupMetadata')), [`groupMetadata ${g}`]);
  h.child.kill('SIGINT');
  assert.equal((await h.exited).code, 0);
  noLeaks(h);
});
