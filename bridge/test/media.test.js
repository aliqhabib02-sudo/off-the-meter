// The bridge's own media downloader: where it may fetch from, and that what it
// keeps is exactly what the sender encrypted. No network: fetch is replaced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Writable } from 'node:stream';
import { encryptedStream } from 'baileys';       // Baileys' own encryption, as an independent reference
import { useFreshEnv } from './helpers.js';
import { encryptMedia } from './fake-cdn.mjs';

useFreshEnv();
const { mediaUrl, openMedia, decryptor, MEDIA_HOST } = await import('../src/media.js');
const { HttpError } = await import('../src/guards.js');

const realFetch = globalThis.fetch;
const requests = [];
/** Serve `bytes` for the next download, in chunks of `chunk` bytes. */
function serve(bytes, { chunk = 16_384, status = 200 } = {}) {
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    let at = 0;
    return new Response(new ReadableStream({
      pull(c) { if (at >= bytes.length) return c.close(); c.enqueue(new Uint8Array(bytes.subarray(at, at + chunk))); at += chunk; },
    }), { status });
  };
}
async function download(handle) {
  const chunks = [];
  const stages = await openMedia(handle);
  await pipeline(...stages, new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } }));
  return Buffer.concat(chunks);
}
const refused = async (fn, status) => {
  try { await fn(); } catch (e) { assert.ok(e instanceof HttpError, String(e)); assert.equal(e.status, status); return e; }
  assert.fail('was not refused');
};

test('the download address is always https://mmg.whatsapp.net/<path>; nothing a sender writes can point it elsewhere', () => {
  assert.equal(MEDIA_HOST, 'mmg.whatsapp.net');
  assert.equal(mediaUrl({ directPath: '/v/t62.7118-24/abc.enc?ccb=11-4&oh=01_x&oe=66&_nc_sid=5e03e0' }),
    'https://mmg.whatsapp.net/v/t62.7118-24/abc.enc?ccb=11-4&oh=01_x&oe=66&_nc_sid=5e03e0');
  // A path wins over a URL, and the URL's host is not consulted at all.
  assert.equal(mediaUrl({ directPath: '/a.enc', url: 'https://evil.example/a.enc' }), 'https://mmg.whatsapp.net/a.enc');
  assert.equal(mediaUrl({ url: 'https://mmg.whatsapp.net/b.enc' }), 'https://mmg.whatsapp.net/b.enc');
  const bad = [
    {}, { directPath: '' }, { directPath: 5 }, { directPath: 'no-slash' },
    { directPath: '//evil.example/x' }, { directPath: '/\\evil.example/x' }, { directPath: '/x\\..\\y' },
    { directPath: '@evil.example/x' }, { directPath: '.evil.example/x' }, { directPath: ':443@evil.example/x' },
    { directPath: '/x y' }, { directPath: '/x\n' }, { directPath: '/x\u0000' }, { directPath: '/x#frag' }, { directPath: '/ü' },
    { directPath: '/' + 'a'.repeat(2048) },
    { url: 'http://mmg.whatsapp.net/x' }, { url: 'https://mmg.whatsapp.net.evil.example/x' }, { url: 'https://evil.example/mmg.whatsapp.net' },
    { url: 'https://user:pw@mmg.whatsapp.net/x' }, { url: 'https://mmg.whatsapp.net:8443/x' }, { url: 'https://media.whatsapp.net/x' },
    { url: 'https://127.0.0.1/x' }, { url: 'https://[::1]/x' }, { url: 'file:///etc/passwd' }, { url: 'not a url' }, { url: 'https://mmg.whatsapp.net/' + 'a'.repeat(2048) },
  ];
  for (const h of bad) assert.throws(() => mediaUrl(h), e => e instanceof HttpError && e.status === 400, JSON.stringify(h).slice(0, 80));
  // Whatever passes still names the fixed host.
  for (const p of ['/..//..//x', '/%2e%2e/%2f%2fevil.example', '/x?u=https://evil.example', '/x@evil.example', '/x:y@z']) {
    assert.equal(new URL(mediaUrl({ directPath: p })).host, 'mmg.whatsapp.net', p);
  }
});

test('files encrypted by Baileys itself decrypt to the original bytes, for every media type and awkward size', async () => {
  for (const keyType of ['image', 'video', 'audio', 'document', 'sticker']) {
    for (const size of [0, 1, 15, 16, 17, 4095, 65_536, 300_001]) {
      const plain = crypto.randomBytes(size);
      const enc = await encryptedStream(plain, keyType);
      const bytes = fs.readFileSync(enc.encFilePath); fs.rmSync(enc.encFilePath, { force: true });
      for (const chunk of [16_384, 7, bytes.length - 1 || 1]) {              // chunk borders inside blocks and inside the MAC
        if (size > 5000 && chunk === 7) continue;
        serve(bytes, { chunk });
        const got = await download({ keyType, mediaKey: enc.mediaKey, directPath: '/v/x.enc' });
        assert.ok(got.equals(plain), `${keyType} ${size} bytes in chunks of ${chunk}`);
      }
    }
  }
  const last = requests.at(-1);
  assert.equal(last.url, 'https://mmg.whatsapp.net/v/x.enc');
  assert.equal(last.init.redirect, 'error', 'a redirect is an error, not something to follow');
  assert.deepEqual(Object.keys(last.init.headers), ['origin'], 'no cookie, token or account detail is sent');
});

test('a file that was altered, cut short, padded, or encrypted for another key or type is rejected and nothing of it is kept', async () => {
  const key = crypto.randomBytes(32);
  const plain = crypto.randomBytes(50_000);
  const good = await encryptMedia(plain, key, 'video');
  const handle = { keyType: 'video', mediaKey: key, directPath: '/v/y.enc' };
  serve(good); assert.ok((await download(handle)).equals(plain));

  const flip = i => { const b = Buffer.from(good); b[i] ^= 1; return b; };
  const variants = {
    'first byte flipped': flip(0), 'middle byte flipped': flip(25_000), 'last ciphertext byte flipped': flip(good.length - 11), 'mac byte flipped': flip(good.length - 1),
    'mac removed': good.subarray(0, good.length - 10), 'one byte short': good.subarray(0, good.length - 1), 'one block short': Buffer.concat([good.subarray(0, good.length - 26), good.subarray(good.length - 10)]),
    'extra byte': Buffer.concat([good, Buffer.from([0])]), 'empty': Buffer.alloc(0), 'only a mac': good.subarray(good.length - 10), 'nine bytes': good.subarray(0, 9),
    'plaintext served as is': plain,
  };
  for (const [name, bytes] of Object.entries(variants)) {
    for (const chunk of [16_384, 1000]) {
      serve(bytes, { chunk });
      const e = await refused(() => download(handle), 502);
      assert.match(e.message, /integrity check|could not be decrypted/, name);
    }
  }
  serve(good); await refused(() => download({ ...handle, keyType: 'image' }), 502);                       // right key, wrong type label
  serve(good); await refused(() => download({ ...handle, mediaKey: crypto.randomBytes(32) }), 502);
});

test('handles without a usable key, and server refusals, are ordinary errors that name no URL', async () => {
  serve(Buffer.alloc(0));
  const n = requests.length;
  for (const h of [{ directPath: '/a' }, { directPath: '/a', keyType: 'image' }, { directPath: '/a', keyType: 'image', mediaKey: Buffer.alloc(31) },
    { directPath: '/a', keyType: 'image', mediaKey: 'x'.repeat(32) }, { directPath: '/a', keyType: 'no-such-type', mediaKey: Buffer.alloc(32) },
    { keyType: 'image', mediaKey: Buffer.alloc(32) }]) {
    await refused(() => openMedia(h), 400);
  }
  assert.equal(requests.length, n, 'nothing was fetched for any of them');

  for (const status of [301, 403, 404, 410, 500]) {
    serve(Buffer.from('SERVER-BODY-TEXT'), { status });
    const e = await refused(() => openMedia({ keyType: 'image', mediaKey: Buffer.alloc(32), directPath: '/secret-path?oh=SIGNATURE' }), 502);
    assert.match(e.message, new RegExp(`HTTP ${status}`));
    assert.ok(!/secret-path|SIGNATURE|SERVER-BODY|mmg\./.test(e.message), e.message);
  }
  globalThis.fetch = async () => { throw new TypeError('fetch failed https://mmg.whatsapp.net/secret-path?oh=SIGNATURE'); };
  const e = await refused(() => openMedia({ keyType: 'image', mediaKey: Buffer.alloc(32), directPath: '/secret-path?oh=SIGNATURE' }), 502);
  assert.ok(!/secret-path|SIGNATURE/.test(e.message));
});

test('the decrypting stream fails instead of ending when the check does not pass', async () => {
  // Decryption is streamed, so a consumer must treat everything as provisional until the stream ends without error.
  // routes.js writes to a temporary file and deletes it on any failure (see "media failures" in api.test.js).
  const key = crypto.randomBytes(32);
  const { getMediaKeys } = await import('baileys');
  const good = await encryptMedia(Buffer.from('0123456789abcdef-last-block-text'), key, 'document');
  for (const bytes of [(() => { const b = Buffer.from(good); b[b.length - 1] ^= 1; return b; })(), good.subarray(0, good.length - 3), Buffer.alloc(0)]) {
    const d = decryptor(await getMediaKeys(key, 'document'));
    let ended = false;
    d.on('data', () => {}); d.on('end', () => { ended = true; });
    const err = await new Promise(r => { d.on('error', r); d.end(bytes); });
    assert.ok(err instanceof HttpError && err.status === 502);
    assert.match(err.message, /integrity check|could not be decrypted/);
    assert.equal(ended, false);
  }
  globalThis.fetch = realFetch;
});
