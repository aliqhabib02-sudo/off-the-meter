// A stand-in for WhatsApp's media CDN: replaces globalThis.fetch in the
// process under test. It encrypts a known plaintext exactly as WhatsApp
// clients do (AES-256-CBC, 10-byte HMAC appended), so the bridge's real
// download-and-decrypt code runs end to end without any network.
import crypto from 'node:crypto';
import { getMediaKeys } from 'baileys';

/** WhatsApp media encryption, written independently of src/media.js. */
export async function encryptMedia(plain, mediaKey, keyType) {
  const { cipherKey, iv, macKey } = await getMediaKeys(Buffer.from(mediaKey), keyType);
  const cipher = crypto.createCipheriv('aes-256-cbc', cipherKey, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  const mac = crypto.createHmac('sha256', macKey).update(iv).update(body).digest().subarray(0, 10);
  return Buffer.concat([body, mac]);
}

const streamOf = (chunks, failWith) => new ReadableStream({
  async pull(controller) {
    if (chunks.length) return controller.enqueue(chunks.shift());
    if (failWith) controller.error(failWith); else controller.close();
  },
});

/**
 * @param behaviour  () => 'ok' | 'slow' | 'http404' | 'throw' | 'midstream' | 'badmac' | 'truncated' | 'redirect' | 'huge'
 * @param plaintext  () => Buffer served for 'ok'
 * @param mediaKey   key the fixtures use
 * @param onRequest  (url, init) => void
 */
export function installFakeCdn({ behaviour = () => 'ok', plaintext = () => Buffer.from('fake-media-bytes'), mediaKey, onRequest = () => {}, secret = '' }) {
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    onRequest(url, init);
    const u = new URL(url);
    const mode = behaviour();
    if (mode === 'slow') await new Promise(r => setTimeout(r, 300));
    if (mode === 'throw') throw new TypeError(`fetch failed ${url} ${secret}`);
    if (mode === 'http404') return new Response(`gone ${secret}`, { status: 404 });
    if (mode === 'redirect') {
      // What undici does with redirect: 'error' when the server answers 302.
      if (init.redirect === 'error') throw new TypeError('fetch failed: unexpected redirect');
      return new Response('followed', { status: 200 });
    }
    const keyType = /\/(image|video|audio|document|sticker)\.enc/.exec(u.pathname)?.[1] ?? 'image';
    const plain = mode === 'huge' ? Buffer.alloc(4 * 1024 * 1024, 2) : plaintext();
    let enc = await encryptMedia(plain, mediaKey, keyType);
    if (mode === 'badmac') { enc = Buffer.from(enc); enc[3] ^= 0xff; }
    if (mode === 'truncated') enc = enc.subarray(0, enc.length - 7);
    const chunks = [];
    for (let i = 0; i < enc.length; i += 16_000) chunks.push(new Uint8Array(enc.subarray(i, i + 16_000)));
    if (mode === 'midstream') return new Response(streamOf(chunks.slice(0, 1).map(c => c.subarray(0, 5)), new TypeError(`terminated ${url} ${secret}`)), { status: 200 });
    return new Response(streamOf(chunks), { status: 200 });
  };
  return () => { globalThis.fetch = real; };
}
