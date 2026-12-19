// The localhost API: auth on every route, no send route of any kind, no
// browser access, safe media download. Real HTTP server, real SQLite, fake media.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { useFreshEnv, request, authed, listen, SIGNED, TOKEN, GROUP, MEDIA_KEY, textMsg, imageMsg, videoMsg, voiceMsg, docMsg } from './helpers.js';
import { installFakeCdn } from './fake-cdn.mjs';

const DATA = useFreshEnv({ blocklist: '15559990000' });
const store = await import('../src/db.js');
const { recordMessages } = await import('../src/ingest.js');
const { mediaHandleOf } = await import('../src/extract.js');
const { openMedia } = await import('../src/media.js');
const { signRequest } = await import('../src/auth.js');
const { createApi } = await import('../src/api.js');
const { buildRoutes } = await import('../src/routes.js');
const MEDIA_DIR = path.join(DATA, 'media');

// The real download code (src/media.js) runs against a stand-in CDN.
const SECRET = 'TOPSECRETKEY-secret-direct-path';
const fetched = [];
let behaviour = 'ok';
installFakeCdn({ mediaKey: MEDIA_KEY, behaviour: () => behaviour, secret: SECRET, onRequest: (url, init) => fetched.push({ url, init }) });

const state = { conn: 'open', me: { id: '15550009999:3@s.whatsapp.net', name: 'Assistant' }, lastError: null, startedAt: Date.now(), historyDone: true };
let free = Infinity;
const routes = buildRoutes({ store, state, mediaHandleOf, downloadMedia: h => openMedia(h), mediaDir: MEDIA_DIR, maxBytes: 1024 * 1024,
  minFreeBytes: 1000, freeBytes: () => free });
const server = createApi({ routes, token: TOKEN });
let port;

const ids = {};
before(async () => {
  port = await listen(server);
  const m = {
    text: textMsg('hello group'),
    image: imageMsg('site photo'),
    video: videoMsg('walkthrough'),
    voice: voiceMsg(),
    doc: docMsg('quote.pdf'),
    evilId: docMsg('invoice.bashrc', { id: '../../../../' }),
    evilId2: docMsg('x.desktop', { id: '../../../../.config/autostart/x' }),
    evilExt: docMsg('a.sh/../../../../../../tmp/pwned', {}),
    atHost: imageMsg('x', {}, { directPath: '@evil.example/steal', url: undefined }),
    extUrl: imageMsg('x', {}, { directPath: undefined, url: 'https://evil.example/steal' }),
    loopUrl: imageMsg('x', {}, { directPath: '', url: 'http://127.0.0.1:1/internal' }),
    slashes: imageMsg('x', {}, { directPath: '//evil.example/steal' }),
    otherWa: imageMsg('x', {}, { directPath: undefined, url: 'https://attacker-chosen.whatsapp.com/any/path' }),
    // A valid path plus a url on another host: only the path may be used, on the fixed host.
    both: imageMsg('x', {}, { url: 'https://attacker-chosen.whatsapp.com/elsewhere?x=1' }),
    // A harmless image the checks would inspect, with the real target hidden in a sibling wrapper.
    sibling: { ...imageMsg('decoy'), message: { imageMessage: imageMsg('decoy').message.imageMessage,
      associatedChildMessage: { message: { imageMessage: { ...imageMsg('x').message.imageMessage, url: 'http://127.0.0.1:1/admin', directPath: undefined } } } } },
    noKey: imageMsg('x', {}, { mediaKey: undefined }),
    declaredHuge: videoMsg('x', {}, { fileLength: 5 * 1024 * 1024 * 1024 }),
    blocked: imageMsg('nope', { chat: '15559990000@s.whatsapp.net', from: '15559990000@s.whatsapp.net' }),
  };
  for (const [k, v] of Object.entries(m)) ids[k] = v.key.id;
  recordMessages(Object.values(m));
});
after(() => new Promise(r => server.close(r)));

const dl = (id, jid = GROUP) => request(port, { method: 'POST', path: '/download', headers: authed(), body: JSON.stringify({ jid, id }) });
const walk = d => fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).map(f => path.join(d, f)) : [];

/* ------------------------------------------------------------------ auth */

const EVERY_PATH = ['/status', '/download', '/send', '/send_file', '/read', '/presence', '/group_info', '/', '/anything'];

test('every route fails without a token', async () => {
  for (const p of EVERY_PATH) for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']) {
    const r = await request(port, { method, path: p, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
    assert.equal(r.status, 401, `${method} ${p}`);
    assert.deepEqual(r.json, { error: 'unauthorized' });
  }
});

test('every route fails with a wrong, partial, or misplaced token', async () => {
  const good = signRequest(TOKEN, { method: 'POST', path: '/status', body: '{}' }).header;
  const wrong = [
    `Bearer ${TOKEN}`, `bearer ${TOKEN}`, `Basic ${TOKEN}`, TOKEN, 'Bearer ', `Token ${TOKEN}`, 'WA-HMAC-SHA256', 'WA-HMAC-SHA256 ', 'WA-HMAC-SHA256 a.b.c.d',
    good.replace('WA-HMAC-SHA256', 'wa-hmac-sha256'), good.slice(0, -1), good + 'x', good.replace(/\.[^.]+$/, '.' + 'A'.repeat(43)), `${good} x`,
  ];
  for (const p of EVERY_PATH) for (const authorization of wrong) {
    const r = await request(port, { method: 'POST', path: p, headers: { authorization, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 401, `POST ${p} with "${authorization.slice(0, 20)}…"`);
    assert.ok(!r.headers['x-wa-proof'], 'an unauthenticated caller gets no proof');
  }
  // Signed with a different token, or with the right token for a different request.
  for (const signWith of [TOKEN + 'x', TOKEN.slice(0, -1), TOKEN.toUpperCase(), 'x'.repeat(64)]) {
    assert.equal((await request(port, { path: '/status', headers: authed(), signWith })).status, 401);
  }
  const forStatus = signRequest(TOKEN, { method: 'GET', path: '/status' }).header;
  assert.equal((await request(port, { method: 'POST', path: '/download', headers: { authorization: forStatus, 'content-type': 'application/json' }, body: '{}' })).status, 401, 'signature for another route');
  const forOtherBody = signRequest(TOKEN, { method: 'POST', path: '/download', body: '{"jid":"a","id":"b"}' }).header;
  assert.equal((await request(port, { method: 'POST', path: '/download', headers: { authorization: forOtherBody, 'content-type': 'application/json' }, body: `{"jid":"${GROUP}","id":"x"}` })).status, 401, 'signature for another body');
  for (const p of [`/status?token=${TOKEN}`, `/status?authorization=Bearer%20${TOKEN}`]) {
    assert.equal((await request(port, { path: p })).status, 401);
  }
  const cookie = await request(port, { path: '/status', headers: { cookie: `token=${TOKEN}`, 'x-api-key': TOKEN } });
  assert.equal(cookie.status, 401);
});

test('a captured request cannot be replayed, and stale or future-dated ones are refused', async () => {
  const signed = signRequest(TOKEN, { method: 'GET', path: '/status' }).header;
  assert.equal((await request(port, { path: '/status', headers: { authorization: signed } })).status, 200);
  assert.equal((await request(port, { path: '/status', headers: { authorization: signed } })).status, 401, 'same nonce twice');
  for (const now of [Date.now() - 5 * 60_000, Date.now() + 5 * 60_000]) {
    assert.equal((await request(port, { path: '/status', headers: authed(), now })).status, 401);
  }
});

test('the token itself never travels, and every answer is provably the bridge\'s', async () => {
  const r = await request(port, { path: '/status', headers: authed() });
  assert.equal(r.status, 200);
  assert.equal(r.proven, true);
  assert.ok(!JSON.stringify(r.sent).includes(TOKEN), 'request headers do not contain the token');
  const miss = await request(port, { method: 'POST', path: '/send', headers: authed(), body: '{}' });
  assert.deepEqual([miss.status, miss.proven], [404, true], 'errors are signed too');
});

test('the API refuses to exist without a strong token', () => {
  for (const token of [undefined, '', 'short', 'x'.repeat(31)]) assert.throws(() => createApi({ routes, token }));
});

test('a valid token reaches /status, and the reply holds no secrets', async () => {
  const r = await request(port, { path: '/status', headers: authed() });
  assert.equal(r.status, 200);
  assert.equal(r.json.read_only, true);
  assert.equal(r.json.connected, true);
  assert.ok(!r.text.includes(TOKEN));
  assert.ok(!('pairing_code' in r.json) && !('qr' in r.json));
});

/* ------------------------------------------------------- no way to send */

test('no send, mark-read, presence or typing route exists, even with a valid token', async () => {
  const sendish = ['/send', '/send_file', '/sendFile', '/read', '/mark_read', '/presence', '/typing', '/composing', '/online',
    '/group_info', '/react', '/reply', '/forward', '/delete', '/logout', '/message', '/messages', '/chat/send'];
  for (const p of sendish) for (const method of ['POST', 'GET', 'PUT', 'DELETE']) {
    const r = await request(port, { method, path: p, headers: authed(), body: method === 'GET' ? undefined : JSON.stringify({ jid: GROUP, text: 'hi', state: 'available', path: '/etc/passwd' }) });
    assert.equal(r.status, 404, `${method} ${p}`);
  }
  assert.deepEqual(Object.keys(routes).sort(), ['GET /status', 'POST /download']);
});

test('route lookup cannot be tricked into object internals', async () => {
  for (const p of ['/__proto__', '/constructor', '/toString', '/hasOwnProperty']) {
    assert.equal((await request(port, { method: 'POST', path: p, headers: authed(), body: '{}' })).status, 404);
  }
});

/* ------------------------------------------------ browsers and rebinding */

test('a web page cannot call the API (CSRF)', async () => {
  // What a browser form or no-cors fetch can produce: text/plain, an Origin, no custom header.
  const body = JSON.stringify({ jid: GROUP, id: ids.image });
  const form = await request(port, { method: 'POST', path: '/download', headers: { 'content-type': 'text/plain', origin: 'https://evil.example' }, body });
  assert.equal(form.status, 403);
  // Even holding the token, anything arriving with browser markers is refused.
  for (const extra of [{ origin: 'https://evil.example' }, { origin: 'null' }, { origin: `http://127.0.0.1:${port}` }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-origin' }]) {
    const r = await request(port, { method: 'POST', path: '/download', headers: authed(extra), body });
    assert.equal(r.status, 403, JSON.stringify(extra));
  }
  const plain = await request(port, { method: 'POST', path: '/download', headers: { authorization: SIGNED, 'content-type': 'text/plain' }, body });
  assert.equal(plain.status, 415);
  const none = await request(port, { method: 'POST', path: '/download', headers: { authorization: SIGNED }, body });
  assert.equal(none.status, 415);
  const pre = await request(port, { method: 'OPTIONS', path: '/download', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization' } });
  assert.ok(pre.status >= 400 && !pre.headers['access-control-allow-origin']);
});

test('DNS rebinding is refused: only a loopback Host is served', async () => {
  for (const host of ['evil.example', `evil.example:${port}`, `127.0.0.1.evil.example:${port}`, '127.0.0.1', `127.0.0.1:${port + 1}`, `0.0.0.0:${port}`, `[::ffff:127.0.0.1]:${port}`]) {
    const r = await request(port, { path: '/status', headers: authed(), host });
    assert.equal(r.status, 403, `Host: ${host}`);
  }
  assert.equal((await request(port, { path: '/status', headers: authed(), host: `localhost:${port}` })).status, 200);
});

test('the listener is bound to loopback only', () => {
  assert.equal(server.address().address, '127.0.0.1');
});

/* ------------------------------------------------------------- bad input */

test('malformed and oversized bodies are rejected cleanly', async () => {
  const post = body => request(port, { method: 'POST', path: '/download', headers: authed(), body });
  assert.equal((await post('{not json')).status, 400);
  assert.equal((await post('[1,2]')).status, 400);
  assert.equal((await post('"str"')).status, 400);
  assert.equal((await post('null')).status, 400);
  assert.equal((await post('{}')).status, 400);
  assert.equal((await post(JSON.stringify({ jid: { $ne: 1 }, id: ['x'] }))).status, 400);
  assert.equal((await post(JSON.stringify({ jid: GROUP, id: 'x'.repeat(300) }))).status, 400);
  assert.equal((await post(JSON.stringify({ jid: GROUP, id: 'no-such-id' }))).status, 404);
  assert.equal((await post(JSON.stringify({ jid: GROUP, id: ids.text }))).status, 400, 'a text message has no media');
  const big = await post(JSON.stringify({ jid: GROUP, id: 'x', pad: 'y'.repeat(2 * 1024 * 1024) }));
  assert.equal(big.status, 413);
  assert.equal((await request(port, { path: '/status', headers: authed() })).status, 200, 'still serving');
});

/* ---------------------------------------------------------------- media */

test('media downloads for image, video, voice note and document, with private permissions', async () => {
  behaviour = 'ok';
  for (const [k, ext] of [['image', '.jpg'], ['video', '.mp4'], ['voice', '.bin'], ['doc', '.pdf']]) {
    const r = await dl(ids[k]);
    assert.equal(r.status, 200, `${k}: ${r.text}`);
    assert.equal(r.json.cached, false);
    assert.equal(fs.readFileSync(r.json.path, 'utf8'), 'fake-media-bytes', 'decrypted with the key type for this kind of media');
    assert.equal(path.extname(r.json.path), ext, k);
    assert.ok(r.json.path.startsWith(MEDIA_DIR + path.sep));
    assert.equal(fs.statSync(r.json.path).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(r.json.path)).mode & 0o777, 0o700);
    assert.equal(store.getMessageById(GROUP, ids[k]).media_path, r.json.path);
  }
  // Every fetch went to the one fixed host, with redirects refused, and nothing else was requested.
  assert.ok(fetched.length === 4 && fetched.every(f => new URL(f.url).origin === 'https://mmg.whatsapp.net' && f.init.redirect === 'error'), JSON.stringify(fetched.map(f => f.url)));
  const before = fetched.length;
  const again = await dl(ids.image);
  assert.equal(again.json.cached, true);
  assert.equal(fetched.length, before, 'cached file is not fetched twice');
  // voice-note mime "audio/ogg; codecs=opus" has no mapped extension: falls back to .bin, never to sender text
});

test('concurrent requests for one attachment fetch it once', async () => {
  behaviour = 'ok';
  const fresh = imageMsg('dup'); recordMessages([fresh]);
  const before = fetched.length;
  const rs = await Promise.all(Array.from({ length: 25 }, () => dl(fresh.key.id)));
  assert.ok(rs.every(r => r.status === 200));
  assert.equal(new Set(rs.map(r => r.json.path)).size, 1);
  assert.equal(fetched.length - before, 1);
});

test('sender-chosen message ids and file names cannot write outside the media directory', async () => {
  behaviour = 'ok';
  const snapshot = new Set(walk(DATA));
  for (const k of ['evilId', 'evilId2', 'evilExt']) {
    const r = await dl(ids[k]);
    assert.equal(r.status, 200, k);
    assert.ok(fs.realpathSync(r.json.path).startsWith(fs.realpathSync(MEDIA_DIR) + path.sep), `${k} -> ${r.json.path}`);
    assert.ok(!/\.(bashrc|desktop|sh)$/.test(r.json.path) || path.dirname(r.json.path).startsWith(MEDIA_DIR));
  }
  const created = walk(DATA).filter(f => !snapshot.has(f));
  assert.ok(created.length >= 3 && created.every(f => f.startsWith(MEDIA_DIR + path.sep) || f.includes('whatsapp.db')), created.join('\n'));
  assert.ok(!fs.existsSync(path.join(DATA, '..', '.bashrc')) && !fs.existsSync(path.join(path.dirname(DATA), '.config')));
});

test('a stored path that is not a file inside the media directory is never handed back', async () => {
  behaviour = 'ok';
  for (const bogus of [MEDIA_DIR, path.join(MEDIA_DIR, '..', 'whatsapp.db'), '/etc/passwd', path.join(MEDIA_DIR, 'nope')]) {
    const m = imageMsg('p'); recordMessages([m]);
    store.setMediaPath(GROUP, m.key.id, bogus);
    const r = await dl(m.key.id);
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.cached, r.json.path.startsWith(MEDIA_DIR + path.sep), r.json.path === bogus], [false, true, false], bogus);
  }
});

test('a symbolic link planted in the media directory is neither read through nor written through', async () => {
  behaviour = 'ok';
  const outside = path.join(DATA, 'elsewhere');
  fs.mkdirSync(outside, { mode: 0o700 });
  const secret = path.join(outside, 'secret.txt');
  fs.writeFileSync(secret, 'not media');

  // 1. The file itself replaced by a link: never handed back, never written through; the link is replaced.
  const a = imageMsg('link-file'); recordMessages([a]);
  const first = await dl(a.key.id);
  assert.equal(first.status, 200);
  fs.rmSync(first.json.path);
  fs.symlinkSync(secret, first.json.path);
  const second = await dl(a.key.id);
  assert.deepEqual([second.status, second.json.cached, second.json.path], [200, false, first.json.path]);
  assert.ok(fs.lstatSync(second.json.path).isFile(), 'the link was replaced by a real file');
  assert.equal(fs.readFileSync(secret, 'utf8'), 'not media', 'the link target was not overwritten');

  // 2. A chat's directory replaced by a link: refused, nothing lands on the other side.
  const chat = '120363777777777777@g.us';
  const { mediaSlug } = await import('../src/guards.js');
  fs.symlinkSync(outside, path.join(MEDIA_DIR, mediaSlug(chat)));
  const b = imageMsg('link-dir', { chat }); recordMessages([b]);
  const before = fetched.length;
  const refused = await dl(b.key.id, chat);
  assert.equal(refused.status, 500, refused.text);
  assert.match(refused.json.error, /symbolic link/);
  assert.equal(fetched.length, before, 'refused before anything was fetched');
  assert.deepEqual(fs.readdirSync(outside), ['secret.txt']);

  // 3. A stored path that only looks inside because of that link is not handed back either.
  store.setMediaPath(chat, b.key.id, path.join(MEDIA_DIR, mediaSlug(chat), 'secret.txt'));
  const viaLink = await dl(b.key.id, chat);
  assert.equal(viaLink.status, 500, viaLink.text);
  assert.ok(!viaLink.text.includes('secret.txt'));
  fs.rmSync(path.join(MEDIA_DIR, mediaSlug(chat)));
});

test('a crafted message cannot point the download anywhere but WhatsApp\'s media host', async () => {
  behaviour = 'ok';
  const before = fetched.length;
  for (const k of ['atHost', 'extUrl', 'loopUrl', 'slashes', 'otherWa', 'noKey']) assert.equal((await dl(ids[k])).status, 400, k);
  assert.equal(fetched.length, before, 'the fetch was never attempted');
  // A url on another host beside a valid path, or a second media node in a wrapper the checks do not look at:
  // what is fetched is the stored path on the fixed host, nothing the message says elsewhere.
  for (const k of ['both', 'sibling']) {
    const r = await dl(ids[k]);
    assert.equal(r.status, 200, `${k}: ${r.text}`);
    assert.equal(fetched.at(-1).url, 'https://mmg.whatsapp.net/v/t62.7118-24/image.enc?ccb=11-4', k);
  }
  assert.ok(fetched.every(f => new URL(f.url).host === 'mmg.whatsapp.net'));
});

test('media failures degrade safely and leak nothing', async () => {
  for (const mode of ['http404', 'throw', 'midstream', 'badmac', 'truncated', 'redirect']) {
    behaviour = mode;
    const fresh = videoMsg('fails'); recordMessages([fresh]);
    const r = await dl(fresh.key.id);
    assert.equal(r.status, 502, `${mode}: ${r.text}`);
    assert.ok(!r.text.includes('TOPSECRETKEY') && !r.text.includes('secret-direct-path') && !r.text.includes('mmg.'), r.text);
    assert.equal(store.getMessageById(GROUP, fresh.key.id).media_path, null);
  }
  behaviour = 'huge';
  const big = videoMsg('too big'); recordMessages([big]);
  assert.equal((await dl(big.key.id)).status, 413, 'stream larger than the cap is cut off');
  assert.equal((await dl(ids.declaredHuge)).status, 413, 'declared size over the cap is refused before fetching');
  assert.deepEqual(walk(MEDIA_DIR).filter(f => f.endsWith('.part')), [], 'no partial files left behind');
  behaviour = 'ok';
  assert.equal((await request(port, { path: '/status', headers: authed() })).status, 200);
});

test('downloads stop when the disk is nearly full, and are limited in parallel', async () => {
  behaviour = 'ok';
  free = 1500;                                   // floor is 1000 bytes; fixtures declare 1234
  const m = imageMsg('disk'); recordMessages([m]);
  const before = fetched.length;
  const full = await dl(m.key.id);
  assert.deepEqual([full.status, fetched.length - before], [507, 0]);
  free = Infinity;
  const many = Array.from({ length: 12 }, () => imageMsg('par')); recordMessages(many);
  behaviour = 'slow';                            // each download takes 300 ms, so the twelve overlap
  const rs = await Promise.all(many.map(x => dl(x.key.id)));
  behaviour = 'ok';
  assert.ok(rs.every(r => r.status === 200 || r.status === 429));
  assert.deepEqual([rs.filter(r => r.status === 200).length, rs.filter(r => r.status === 429).length], [3, 9], rs.map(r => r.status).join(','));
  assert.match(rs.find(r => r.status === 429).json.error, /too many downloads/);
  // The same file asked for twice at once is downloaded once.
  const one = imageMsg('twice'); recordMessages([one]);
  const n = fetched.length;
  behaviour = 'slow';
  const pair = await Promise.all([dl(one.key.id), dl(one.key.id)]);
  behaviour = 'ok';
  assert.deepEqual(pair.map(r => r.status), [200, 200]);
  assert.equal(fetched.length - n, 1);
});

test('an unexpected internal error is reported by kind, without paths or SQL', async () => {
  const broken = buildRoutes({ store: { ...store, isBlocked: () => { const e = new Error(`SQLITE_ERROR: no such table at ${DATA}/whatsapp.db`); e.code = 'ERR_SQLITE_ERROR'; throw e; } },
    state, mediaHandleOf, downloadMedia: h => openMedia(h), mediaDir: MEDIA_DIR, maxBytes: 1e6 });
  const s2 = createApi({ routes: broken, token: TOKEN });
  const p2 = await listen(s2);
  const r = await request(p2, { method: 'POST', path: '/download', headers: authed(), body: JSON.stringify({ jid: GROUP, id: 'x' }) });
  assert.equal(r.status, 500);
  assert.deepEqual(r.json, { error: 'internal error (ERR_SQLITE_ERROR)' });
  assert.ok(!r.text.includes(DATA));
  await new Promise(done => s2.close(done));
});

test('media in a blocklisted chat was never stored and cannot be fetched', async () => {
  assert.equal(store.getMessageById('15559990000@s.whatsapp.net', ids.blocked), undefined);
  assert.equal((await dl(ids.blocked, '15559990000@s.whatsapp.net')).status, 404);
});

/* --------------------------------------------------------------- stress */

test('flood: 4,000 mixed hostile requests, server stays correct', async () => {
  behaviour = 'ok';
  const kinds = [
    () => request(port, { path: '/status' }).then(r => r.status === 401),
    () => request(port, { path: '/status', headers: authed() }).then(r => r.status === 200),
    () => request(port, { method: 'POST', path: '/send', headers: authed(), body: JSON.stringify({ jid: GROUP, text: 'spam' }) }).then(r => r.status === 404),
    () => request(port, { method: 'POST', path: '/presence', headers: authed(), body: '{"state":"available"}' }).then(r => r.status === 404),
    () => request(port, { method: 'POST', path: '/read', headers: authed(), body: `{"jid":"${GROUP}"}` }).then(r => r.status === 404),
    () => request(port, { method: 'POST', path: '/download', headers: authed(), body: '{"jid":1' }).then(r => r.status === 400),
    () => request(port, { method: 'POST', path: '/download', headers: { 'content-type': 'text/plain', origin: 'https://evil.example' }, body: '{}' }).then(r => r.status === 403),
    () => dl(ids.image).then(r => r.status === 200 && r.json.cached === true),
    () => request(port, { method: 'POST', path: '/send_file', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{"path":"/etc/passwd"}' }).then(r => r.status === 401),
  ];
  const total = 4000, width = 24;
  let ok = 0, i = 0;
  const t0 = Date.now();
  await Promise.all(Array.from({ length: width }, async () => {
    while (i < total) { const n = i++; if (await kinds[n % kinds.length]()) ok++; }
  }));
  assert.equal(ok, total);
  console.log(`      flood: ${total} requests in ${Date.now() - t0} ms, all answered as expected`);
});

test('connection flood: sockets beyond the cap are dropped and the API keeps answering', async () => {
  const net = await import('node:net');
  const idle = [];
  for (let i = 0; i < 200; i++) {
    const c = net.connect(port, '127.0.0.1'); c.on('error', () => {}); idle.push(c);
  }
  await new Promise(r => setTimeout(r, 300));
  const held = await new Promise(r => server.getConnections((_e, n) => r(n)));
  assert.ok(held <= 32, `server is holding ${held} connections`);
  for (const c of idle) c.destroy();
  await new Promise(r => setTimeout(r, 100));
  const r = await request(port, { path: '/status', headers: authed() });
  assert.equal(r.status, 200);
});
