// The client version: reading it out of WhatsApp's own file, choosing which one to announce,
// keeping a looked-up one between runs, and replacing a rejected one. The file is served by
// stand-ins; nothing here contacts WhatsApp.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { tmpDataDir, useFreshEnv } from './helpers.js';
import { startFakeProxy, startFakeOrigin, TEST_CA } from './fake-proxy.mjs';

useFreshEnv();
const { VERSION_URL, parseVersion, lookUpVersion, readSavedVersion, saveVersion, removeSavedVersion, chooseVersion, createVersionKeeper, formatVersion, isVersion, sameVersion } =
  await import('../src/version.js');
const { createTunnel } = await import('../src/proxy.js');

const BUNDLED = [2, 3000, 1043857760], NEWER = [2, 3000, 1058888057];
const swjs = rev => `/* sw */self.__swData=JSON.parse("{\\"dynamic_data\\":{\\"client_revision\\":${rev},\\"x\\":1}}");importScripts("/a.js");`;
const rejected = p => p.then(() => { throw new Error('expected a rejection'); }, e => e);
const answering = (body, init = { status: 200 }) => { const calls = []; const f = async (url, o) => { calls.push({ url, ...o }); return new Response(body, init); }; f.calls = calls; return f; };

test('the version is read out of the file in both spellings, and nothing else passes for one', () => {
  assert.deepEqual(parseVersion(swjs(1058888057)), NEWER);
  assert.deepEqual(parseVersion('{"client_revision": 1058888057,"a":1}'), NEWER);
  assert.deepEqual(parseVersion('{"client_revision":1058888057 }'), NEWER);
  assert.deepEqual(parseVersion('x"client_revision":1043857760}"client_revision":1058888057,'), BUNDLED, 'the first one counts');
  for (const bad of ['', 'client_revision', '"client_revision":"1058888057"', '"client_revision":12345,', '"client_revision":0000000,', '"client_revision":-1058888057,',
    '"client_revision":4294967296,', '"client_revision":99999999999,', '"client_revision":abc,', '"server_revision":1058888057,',
    // A number that does not end where a value ends is not the number that was written.
    '"client_revision":1058888057', '"client_revision":105888', '"client_revision":1058888057.5,', '"client_revision":1058888057e3,',
    '"client_revision":1058888057x,', '"client_revision":10588880571234,', '"client_revision":1058888057"',
    null, undefined, 42, {}]) {
    assert.equal(parseVersion(bad), null, String(bad));
  }
  assert.deepEqual(parseVersion('"client_revision":4294967295}'), [2, 3000, 4294967295], 'the largest number a version part can hold');
  assert.ok(isVersion(NEWER) && !isVersion([2, 3000]) && !isVersion([0, 3000, 1]) && !isVersion([2, 3000, 1.5]) && !isVersion([2, 3000, 2 ** 32]) && !isVersion('2.3000.1'));
  assert.equal(formatVersion(NEWER), '2.3000.1058888057');
  assert.equal(formatVersion(null), 'unknown');
  assert.ok(sameVersion(NEWER, [...NEWER]) && !sameVersion(NEWER, BUNDLED) && !sameVersion(null, null));
});

test('the lookup is one GET of one fixed address; it sets two fixed headers and nothing about the account', async () => {
  const f = answering(swjs(1058888057));
  assert.deepEqual(await lookUpVersion({ fetch: f }), NEWER);
  assert.equal(f.calls.length, 1);
  const c = f.calls[0];
  assert.equal(c.url, 'https://web.whatsapp.com/sw.js');
  assert.equal(VERSION_URL, 'https://web.whatsapp.com/sw.js');
  assert.equal(c.method, 'GET');
  assert.equal(c.redirect, 'manual', 'a redirect is handed back as an answer, never followed');
  assert.equal(c.body, undefined);
  assert.deepEqual(Object.keys(c.headers).sort(), ['sec-fetch-site', 'user-agent']);
  assert.ok(c.signal instanceof AbortSignal, 'the request cannot hang for ever');
  assert.deepEqual(Object.keys(c).sort(), ['headers', 'method', 'redirect', 'signal', 'url']);
});

test('every way the lookup can go wrong is a named failure that carries none of the answer', async () => {
  const SECRET = 'ZZANSWERZZ';
  const cases = [
    [async () => { throw new TypeError(`fetch failed ${SECRET}`); }, 'LOOKUP_NETWORK'],
    [async () => { throw Object.assign(new Error(SECRET), { code: 'EGRESS_BLOCKED' }); }, 'LOOKUP_NETWORK'],
    [answering(SECRET, { status: 404 }), 'LOOKUP_HTTP'],
    [answering(SECRET, { status: 500 }), 'LOOKUP_HTTP'],
    [answering(null, { status: 204 }), 'LOOKUP_HTTP'],
    [answering(null, { status: 302, headers: { location: `https://example.org/${SECRET}` } }), 'LOOKUP_HTTP'],
    [answering(null, { status: 301, headers: { location: `https://web.whatsapp.com/${SECRET}` } }), 'LOOKUP_HTTP'],
    [answering(`<html>${SECRET}</html>`), 'LOOKUP_NOT_FOUND'],
    [answering(`"client_revision":12 ${SECRET}`), 'LOOKUP_NOT_FOUND'],
    [async () => new Response(new ReadableStream({ pull(c) { c.error(new Error(SECRET)); } })), 'LOOKUP_NETWORK'],
    [undefined, 'LOOKUP_NETWORK'],
  ];
  for (const [fetch, code] of cases) {
    const e = await rejected(lookUpVersion({ fetch }));
    assert.equal(e.code, code);
    assert.ok(!`${e.message} ${e.stack} ${JSON.stringify(e)}`.includes(SECRET), `${code} repeats the answer`);
    assert.equal(e.cause, undefined);
  }
  assert.equal((await rejected(lookUpVersion({ fetch: answering('x', { status: 503 }) }))).status, 503);
  assert.equal((await rejected(lookUpVersion({ fetch: answering(null, { status: 302, headers: { location: '/x' } }) }))).status, 302);
});

test('with Node\'s own fetch: the file is read, and a redirect is an answer (HTTP 302) that is not followed', async () => {
  // The address is fixed in the code, so the stand-in server is reached by rewriting it here; everything else is fetch as the bridge uses it.
  const seen = [];
  let mode = 'file';
  const sent = new Set();
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    for (const name of Object.keys(req.headers)) sent.add(name);
    if (req.url === '/elsewhere') return res.end(swjs(1043857760));
    if (mode === 'redirect') { res.writeHead(302, { location: '/elsewhere' }); return res.end(); }
    if (mode === 'busy') { res.writeHead(503); return res.end('ZZANSWERZZ'); }
    res.end(swjs(1058888057));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const viaLocal = (url, o) => fetch(String(url).replace('https://web.whatsapp.com', `http://127.0.0.1:${server.address().port}`), o);
  try {
    assert.deepEqual(await lookUpVersion({ fetch: viaLocal }), NEWER);
    mode = 'redirect';
    const e = await rejected(lookUpVersion({ fetch: viaLocal }));
    assert.deepEqual([e.code, e.status], ['LOOKUP_HTTP', 302]);
    mode = 'busy';
    const b = await rejected(lookUpVersion({ fetch: viaLocal }));
    assert.deepEqual([b.code, b.status], ['LOOKUP_HTTP', 503]);
    assert.deepEqual(seen, ['GET /sw.js', 'GET /sw.js', 'GET /sw.js'], 'the place the redirect pointed to was never asked');
    // The two the code sets plus what fetch adds to every request. SECURITY.md lists these; nothing here is particular to one installation.
    assert.deepEqual([...sent].sort(), ['accept', 'accept-encoding', 'accept-language', 'connection', 'host', 'sec-fetch-mode', 'sec-fetch-site', 'user-agent']);
  } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); }
});

test('an answer larger than the limit is abandoned part-way; a version found only by reading past the limit is not used', async () => {
  let pulled = 0, cancelled = false;
  const endless = async () => new Response(new ReadableStream({
    pull(c) { pulled++; c.enqueue(new Uint8Array(64 * 1024).fill(0x20)); },
    cancel() { cancelled = true; },
  }));
  const e = await rejected(lookUpVersion({ fetch: endless, maxBytes: 1024 * 1024 }));
  assert.equal(e.code, 'LOOKUP_TOO_LARGE');
  assert.ok(cancelled, 'the stream was closed');
  assert.ok(pulled <= 20, `stopped after ${pulled} chunks of 64 KB with a 1 MB limit`);

  const padded = ' '.repeat(2048) + swjs(1058888057);
  assert.equal((await rejected(lookUpVersion({ fetch: answering(padded), maxBytes: 1024 }))).code, 'LOOKUP_TOO_LARGE');
  assert.deepEqual(await lookUpVersion({ fetch: answering(padded), maxBytes: 8192 }), NEWER);
});

test('a number cut in two by the network is read whole', async () => {
  // Cut after every digit in turn: after six or more, the first piece alone already looks like a complete, different version.
  const text = swjs(1058888057), start = text.indexOf('1058888057');
  for (let digits = 1; digits < 10; digits++) {
    const cut = start + digits;
    const pieces = [text.slice(0, cut), text.slice(cut)].map(s => new TextEncoder().encode(s));
    const f = async () => new Response(new ReadableStream({ pull(c) { const p = pieces.shift(); if (p) c.enqueue(p); else c.close(); } }));
    assert.deepEqual(await lookUpVersion({ fetch: f }), NEWER, `cut after ${digits} digits: not 2.3000.${'1058888057'.slice(0, digits)}`);
  }
});

test('a server that accepts the request and then says nothing: the lookup gives up on its own', async () => {
  const started = Date.now();
  const silent = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new TypeError('aborted'))));
  assert.equal((await rejected(lookUpVersion({ fetch: silent, timeoutMs: 150 }))).code, 'LOOKUP_NETWORK');
  // Headers arrive, the body never does, and the stream ignores the signal: the second limit ends the wait.
  const stalled = async () => new Response(new ReadableStream({ pull() { return new Promise(() => {}); } }));
  assert.equal((await rejected(lookUpVersion({ fetch: stalled, timeoutMs: 150 }))).code, 'LOOKUP_NETWORK');
  assert.ok(Date.now() - started < 5000);
});

test('through a proxy: the proxy is asked for web.whatsapp.com:443 only, and WhatsApp\'s server sees a plain request for the file', async () => {
  const saw = [];
  let redirecting = false;
  const origin = await startFakeOrigin((req, res) => {
    saw.push({ method: req.method, url: req.url, headers: req.headers });
    if (redirecting) { res.writeHead(302, { location: 'https://web.whatsapp.com/elsewhere' }); return res.end(); }
    res.end(swjs(1058888057));
  });
  const proxy = await startFakeProxy({ upstream: () => origin.port });
  try {
    const conf = { host: '127.0.0.1', port: proxy.port, authorization: null, source: 'HTTPS_PROXY' };
    const tunnel = createTunnel({ proxy: conf, connectToProxy: () => net.connect(conf.port, conf.host), ca: [TEST_CA] });
    assert.deepEqual(await lookUpVersion({ fetch: tunnel.fetch }), NEWER);
    assert.deepEqual(proxy.lines(), ['CONNECT web.whatsapp.com:443 HTTP/1.1']);
    assert.equal(saw.length, 1);
    assert.deepEqual([saw[0].method, saw[0].url, saw[0].headers.host], ['GET', '/sw.js', 'web.whatsapp.com']);
    assert.deepEqual(Object.keys(saw[0].headers).sort(), ['accept', 'connection', 'host', 'sec-fetch-site', 'user-agent']);
    for (const absent of ['cookie', 'authorization', 'proxy-authorization', 'origin', 'referer']) assert.ok(!(absent in saw[0].headers), absent);

    // A redirect arrives as the answer it is, and the place it points to is not asked.
    redirecting = true;
    const moved = await rejected(lookUpVersion({ fetch: tunnel.fetch }));
    assert.deepEqual([moved.code, moved.status], ['LOOKUP_HTTP', 302]);
    assert.deepEqual(saw.map(r => r.url), ['/sw.js', '/sw.js']);
    assert.deepEqual(proxy.lines(), ['CONNECT web.whatsapp.com:443 HTTP/1.1', 'CONNECT web.whatsapp.com:443 HTTP/1.1']);
    // For everything else that uses the tunnel (the library's downloads), a redirect stays a plain failure.
    await assert.rejects(tunnel.fetch('https://web.whatsapp.com/sw.js'), /fetch failed/);
    redirecting = false;

    // With public authorities only (the bridge's setting) the stand-in's certificate is refused, and so is the lookup.
    const strict = createTunnel({ proxy: conf, connectToProxy: () => net.connect(conf.port, conf.host) });
    assert.equal((await rejected(lookUpVersion({ fetch: strict.fetch }))).code, 'LOOKUP_NETWORK');
    assert.equal(saw.length, 3, 'nothing was requested over a connection that could not be verified');
  } finally { await proxy.close(); await origin.close(); }
});

test('which version is announced: the setting, unless a version was looked up and accepted while that same setting was in force', () => {
  const OLDER = [2, 3000, 1000000000], LATER = [2, 3000, 1060000000];
  const saved = (version, base) => ({ version, base });
  assert.deepEqual(chooseVersion({ bundled: BUNDLED }), { version: BUNDLED, source: 'bundled' });
  assert.deepEqual(chooseVersion({ bundled: BUNDLED, configured: OLDER }), { version: OLDER, source: 'configured' }, 'an explicit setting is obeyed, even an older one');
  assert.deepEqual(chooseVersion({ bundled: BUNDLED, configured: NEWER }), { version: NEWER, source: 'configured' });

  // Nothing configured: the saved one replaces the library's for as long as the library's is the one it replaced.
  assert.deepEqual(chooseVersion({ bundled: BUNDLED, saved: saved(NEWER, BUNDLED) }), { version: NEWER, source: 'looked-up' });
  assert.deepEqual(chooseVersion({ bundled: LATER, saved: saved(NEWER, BUNDLED) }), { version: LATER, source: 'bundled' }, 'after a library upgrade its version is used');
  assert.deepEqual(chooseVersion({ bundled: OLDER, saved: saved(NEWER, BUNDLED) }), { version: OLDER, source: 'bundled' }, 'whichever way the library changed');

  // Configured: the saved one replaces it only while the setting still reads what was rejected.
  assert.deepEqual(chooseVersion({ bundled: BUNDLED, configured: OLDER, saved: saved(NEWER, OLDER) }), { version: NEWER, source: 'looked-up' });
  assert.deepEqual(chooseVersion({ bundled: BUNDLED, configured: [2, 3000, 4000000000], saved: saved(NEWER, [2, 3000, 4000000000]) }), { version: NEWER, source: 'looked-up' },
    'the version WhatsApp named, though the mistyped setting is a higher number');
  assert.deepEqual(chooseVersion({ bundled: BUNDLED, configured: LATER, saved: saved(NEWER, OLDER) }), { version: LATER, source: 'configured' }, 'a changed setting is used as given');
  assert.deepEqual(chooseVersion({ bundled: BUNDLED, configured: OLDER, saved: saved(NEWER, BUNDLED) }), { version: OLDER, source: 'configured' },
    'setting one where there was none is a change too: this is the way out when a saved version is wrong');
  assert.deepEqual(chooseVersion({ bundled: BUNDLED, saved: saved(NEWER, OLDER) }), { version: BUNDLED, source: 'bundled' }, 'and so is removing it');

  // Anything short of { version: [2, 3000, n], base } written by the bridge is no saved version.
  for (const odd of [NEWER, saved(NEWER), saved(NEWER, 'x'), saved([9, 9, 9], BUNDLED), saved([2, 3000], BUNDLED), saved([3, 3000, 5], BUNDLED), saved(BUNDLED, BUNDLED), 'junk', {}]) {
    assert.deepEqual(chooseVersion({ bundled: BUNDLED, saved: odd }), { version: BUNDLED, source: 'bundled' }, JSON.stringify(odd));
  }
  assert.deepEqual(chooseVersion({ bundled: BUNDLED, configured: 'junk', saved: saved([2, 3000], BUNDLED) }), { version: BUNDLED, source: 'bundled' });
  assert.deepEqual(chooseVersion({ saved: saved(NEWER, BUNDLED) }), { version: null, source: 'bundled' });
  assert.deepEqual(chooseVersion({}), { version: null, source: 'bundled' });
  const out = chooseVersion({ bundled: BUNDLED, saved: saved(NEWER, BUNDLED) });
  out.version[2] = 1;
  assert.equal(NEWER[2], 1058888057, 'the caller gets a copy');
});

test('the saved version: private file, replaced in one step; a file the bridge would not have written is ignored', () => {
  const dir = tmpDataDir('version'), file = path.join(dir, 'wa-version.json');
  assert.equal(readSavedVersion(file), null, 'no file');
  saveVersion(file, { version: NEWER, base: BUNDLED }, new Date('2026-12-14T12:00:00.000Z'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readSavedVersion(file), { version: NEWER, base: BUNDLED, lookedUpAt: '2026-12-14T12:00:00.000Z' });
  assert.deepEqual(fs.readdirSync(dir), ['wa-version.json'], 'no temporary file left behind');
  saveVersion(file, { version: [2, 3000, 1060000000], base: NEWER }, new Date('2026-12-15T00:00:00.000Z'));
  assert.deepEqual(readSavedVersion(file).version, [2, 3000, 1060000000]);

  // The temporary file is created by this write or not at all: something left in its place is removed, not written through.
  const tmp = `${file}.${process.pid}.tmp`, target = path.join(dir, 'target');
  fs.writeFileSync(target, 'untouched');
  fs.symlinkSync(target, tmp);
  saveVersion(file, { version: NEWER, base: BUNDLED }, new Date('2026-12-16T00:00:00.000Z'));
  assert.equal(fs.readFileSync(target, 'utf8'), 'untouched');
  assert.ok(fs.lstatSync(file).isFile() && !fs.existsSync(tmp));
  fs.rmSync(target);

  const ok = '"base":[2,3000,1043857760]';
  for (const content of ['', 'not json', '[]', '{}', `{"version":"2.3000.1058888057",${ok}}`, `{"version":[2,3000],${ok}}`, `{"version":[2,3000,-1],${ok}}`,
    `{"version":[2,3000,4294967296],${ok}}`, `{"version":[0,0,0],${ok}}`, `{"version":[9,9,9],${ok}}`, `{"version":[2,2999,1058888057],${ok}}`, `{"version":[2,3000,0],${ok}}`,
    '{"version":[2,3000,1058888057]}', '{"version":[2,3000,1058888057],"base":"2.3000.1043857760"}', '{"version":[2,3000,1058888057],"base":[2,3000]}',
    `{"version":[2,3000,1058888057],${ok},"pad":"${'x'.repeat(2000)}"}`]) {
    fs.writeFileSync(file, content);
    assert.equal(readSavedVersion(file), null, content.slice(0, 60));
  }
  fs.writeFileSync(file, `{"version":[2,3000,1058888057],${ok},"looked_up_at":"<script>ZZ</script>"}`);
  assert.deepEqual(readSavedVersion(file), { version: NEWER, base: BUNDLED, lookedUpAt: null }, 'a date that is not a date is not repeated');
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.equal(readSavedVersion(file), null, 'a directory');
  removeSavedVersion(file);
  assert.ok(fs.statSync(file).isDirectory(), 'and removing leaves alone what is not a file');
  fs.rmdirSync(file);
  const elsewhere = path.join(dir, 'elsewhere.json');
  fs.writeFileSync(elsewhere, `{"version":[2,3000,1058888057],${ok}}`);
  fs.symlinkSync(elsewhere, file);
  assert.equal(readSavedVersion(file), null, 'a link to another file is not followed');
  removeSavedVersion(file);
  assert.ok(!fs.existsSync(file) && fs.existsSync(elsewhere), 'removing takes the link, not what it points to');
  removeSavedVersion(file);                // nothing there: no complaint

  assert.throws(() => saveVersion(path.join(dir, 'missing', 'wa-version.json'), { version: NEWER, base: BUNDLED }));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['elsewhere.json']);
});

test('after a rejection: look up and switch; keep the version only once WhatsApp has accepted it', async () => {
  const dir = tmpDataDir('keeper'), file = path.join(dir, 'wa-version.json');
  let answer = NEWER, lookups = 0;
  const lookup = async () => { lookups++; if (answer instanceof Error) throw answer; return answer; };
  const at = () => new Date('2026-12-14T12:00:00.000Z');

  const k = createVersionKeeper({ bundled: BUNDLED, file, lookup, now: at });
  assert.deepEqual([k.forSocket(), k.source, k.version], [null, 'bundled', BUNDLED], 'nothing configured: the library chooses, as before');
  assert.deepEqual(k.status(), { wa_version: '2.3000.1043857760', wa_version_source: 'bundled' });
  assert.equal(k.describe(), '2.3000.1043857760 (the one the library carries)');
  assert.equal(lookups, 0, 'creating it looks nothing up');

  const found = await k.refresh();
  assert.deepEqual([found.ok, found.label, found.note], [true, '2.3000.1058888057', '']);
  assert.deepEqual([k.forSocket(), k.source], [NEWER, 'looked-up'], 'in use for the next login');
  assert.deepEqual(k.status(), { wa_version: '2.3000.1058888057', wa_version_source: 'looked-up' });
  assert.equal(k.describe(), '2.3000.1058888057 (looked up at web.whatsapp.com on 2026-12-14)');
  assert.ok(!fs.existsSync(file), 'nothing is written until WhatsApp has accepted it');
  assert.equal(found.accepted(), '');
  assert.deepEqual(readSavedVersion(file), { version: NEWER, base: BUNDLED, lookedUpAt: '2026-12-14T12:00:00.000Z' });
  fs.rmSync(file);
  assert.equal(found.accepted(), '');
  assert.ok(!fs.existsSync(file), 'saved once, not on every reconnect');

  // WhatsApp names the version it has just rejected: nothing to switch to.
  const again = await k.refresh();
  assert.deepEqual([again.ok, again.retry], [false, undefined], 'an answer, just not a useful one: asking again would not change it');
  assert.match(again.why, /names 2\.3000\.1058888057 as current, and that is the version that was just rejected/);
  assert.deepEqual(k.forSocket(), NEWER);

  // The next start picks the saved version up without asking anyone, as long as the setting is the one it replaced.
  found.accepted();
  saveVersion(file, { version: NEWER, base: BUNDLED }, at());
  const next = createVersionKeeper({ bundled: BUNDLED, file, lookup, now: at });
  assert.deepEqual([next.forSocket(), next.source], [NEWER, 'looked-up']);
  const changed = createVersionKeeper({ bundled: BUNDLED, configured: [2, 3000, 1050000000], file, lookup, now: at });
  assert.deepEqual([changed.forSocket(), changed.source], [[2, 3000, 1050000000], 'configured'], 'a setting made since then is used as given');
  assert.equal(lookups, 2);

  // The looked-up version is refused as well: nothing of it is kept, and an older saved one goes with it.
  answer = [2, 3000, 1060000000];
  const second = await next.refresh();
  assert.equal(second.label, '2.3000.1060000000');
  second.refused();
  assert.ok(!fs.existsSync(file));
  assert.equal(second.accepted(), '');
  assert.ok(!fs.existsSync(file), 'and it cannot be saved afterwards');
  const fresh = createVersionKeeper({ bundled: BUNDLED, file, lookup, now: at });
  assert.deepEqual([fresh.forSocket(), fresh.source], [null, 'bundled'], 'the next start begins from the setting again');

  // An answer from an earlier lookup has no say once a later one has replaced it.
  const two = createVersionKeeper({ bundled: BUNDLED, file, lookup, now: at });
  answer = NEWER;
  const first = await two.refresh();
  answer = [2, 3000, 1060000000];
  const latest = await two.refresh();
  assert.equal(first.accepted(), '');
  assert.ok(!fs.existsSync(file));
  latest.accepted();
  first.refused();
  assert.deepEqual(readSavedVersion(file).version, [2, 3000, 1060000000]);
  fs.rmSync(file);

  // Failures: each has its own sentence, none repeats what the server said.
  const failing = createVersionKeeper({ bundled: BUNDLED, file: path.join(dir, 'other.json'), lookup, now: at });
  // retry: whether asking again can help. Only when the question itself did not get through, or the server was busy (slow).
  const err = (code, status) => Object.assign(new Error('ZZANSWERZZ'), code ? { code } : {}, status ? { status } : {});
  for (const [thrown, expected, retry, slow] of [
    [err('LOOKUP_NETWORK'), /failed: web\.whatsapp\.com could not be reached\.$/, true],
    [err('LOOKUP_HTTP', 403), /failed: web\.whatsapp\.com did not serve the file \(HTTP 403\)\.$/, false],
    [err('LOOKUP_HTTP', 404), /\(HTTP 404\)\.$/, false],
    [err('LOOKUP_HTTP', 301), /\(HTTP 301\)\.$/, false],
    [err('LOOKUP_HTTP', 302), /\(HTTP 302\)\.$/, false],
    [err('LOOKUP_HTTP', 307), /\(HTTP 307\)\.$/, false],
    [err('LOOKUP_HTTP'), /\(HTTP 0\)\.$/, false],
    [err('LOOKUP_HTTP', 408), /\(HTTP 408\)\.$/, true, true],
    [err('LOOKUP_HTTP', 429), /\(HTTP 429\)\.$/, true, true],
    [err('LOOKUP_HTTP', 500), /\(HTTP 500\)\.$/, true, true],
    [err('LOOKUP_HTTP', 503), /\(HTTP 503\)\.$/, true, true],
    [err('LOOKUP_NOT_FOUND'), /failed: the answer from web\.whatsapp\.com did not contain a version\.$/, false],
    [err('LOOKUP_TOO_LARGE'), /failed: the answer from web\.whatsapp\.com was larger than expected\.$/, false],
    [err(), /failed: web\.whatsapp\.com could not be reached\.$/, true],
    [err('ZZANSWERZZ'), /failed: web\.whatsapp\.com could not be reached\.$/, true],
  ]) {
    answer = thrown;
    const r = await failing.refresh();
    assert.equal(r.ok, false);
    assert.match(r.why, expected);
    assert.deepEqual([r.retry, r.slow], [retry, slow], String(expected));
    assert.deepEqual(Object.keys(r).sort(), slow ? ['ok', 'retry', 'slow', 'why'] : ['ok', 'retry', 'why']);
    assert.ok(!JSON.stringify(r).includes('ZZANSWERZZ'));
    assert.deepEqual([failing.forSocket(), failing.source], [null, 'bundled'], 'a failed lookup changes nothing');
  }
  for (const junk of ['2.3000.1058888057', [2, 3000], null, [2, 3000, 2 ** 40], [9, 9, 9], [2, 2999, 1058888057]]) {
    answer = junk;
    const r = await failing.refresh();
    assert.deepEqual([r.ok, r.retry], [false, undefined], JSON.stringify(junk));
    assert.equal(failing.source, 'bundled');
  }
  assert.ok(!fs.existsSync(path.join(dir, 'other.json')), 'nothing is saved by a lookup that failed');
});

test('switched off, it never asks; a stale setting is named; a version that cannot be saved still serves this run', async () => {
  const dir = tmpDataDir('keeper2');
  let lookups = 0;
  const lookup = async () => { lookups++; return NEWER; };

  const off = createVersionKeeper({ bundled: BUNDLED, file: path.join(dir, 'a.json'), lookup, enabled: false });
  assert.equal(off.enabled, false);
  assert.deepEqual(await off.refresh(), { ok: false, why: 'Looking up the current version is switched off (WA_MCP_VERSION_LOOKUP=0).' });
  assert.equal(lookups, 0);

  const stale = createVersionKeeper({ bundled: BUNDLED, configured: [2, 3000, 1050000000], file: path.join(dir, 'b.json'), lookup });
  assert.deepEqual([stale.forSocket(), stale.source], [[2, 3000, 1050000000], 'configured']);
  assert.equal(stale.describe(), '2.3000.1050000000 (set in WA_MCP_WA_VERSION)');
  const r = await stale.refresh();
  assert.equal(r.ok, true);
  assert.equal(r.note, 'WA_MCP_WA_VERSION (2.3000.1050000000) is out of date and can be removed');
  r.accepted();
  assert.deepEqual(readSavedVersion(path.join(dir, 'b.json')).base, [2, 3000, 1050000000], 'kept against the setting it replaced');

  // The version WhatsApp names may be lower than a mistyped setting; it is still the one to use, now and at the next start.
  const typo = [2, 3000, 4000000000];
  const mistyped = createVersionKeeper({ bundled: BUNDLED, configured: typo, file: path.join(dir, 'c.json'), lookup });
  const m = await mistyped.refresh();
  assert.equal(m.ok, true);
  assert.deepEqual(mistyped.forSocket(), NEWER);
  m.accepted();
  const restarted = createVersionKeeper({ bundled: BUNDLED, configured: typo, file: path.join(dir, 'c.json'), lookup });
  assert.deepEqual([restarted.forSocket(), restarted.source], [NEWER, 'looked-up'], 'no refused login at every start');

  const unwritable = createVersionKeeper({ bundled: BUNDLED, file: path.join(dir, 'missing', 'd.json'), lookup });
  const u = await unwritable.refresh();
  assert.deepEqual([u.ok, u.label, u.note], [true, '2.3000.1058888057', '']);
  assert.deepEqual(unwritable.forSocket(), NEWER);
  assert.equal(u.accepted(), 'client version 2.3000.1058888057 could not be saved, so the next start will look it up again');
  assert.deepEqual(unwritable.forSocket(), NEWER);

  // The library's own version unknown: there is nothing to keep a looked-up version against, so it serves this run only.
  const unknown = createVersionKeeper({ file: path.join(dir, 'e.json'), lookup });
  const n = await unknown.refresh();
  assert.equal(n.accepted(), '');
  assert.ok(!fs.existsSync(path.join(dir, 'e.json')));
});
