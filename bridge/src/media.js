/**
 * Fetching one attachment from WhatsApp's media CDN and decrypting it locally.
 *
 * Everything that describes an attachment — where it is, how long it is, the
 * key — was written by whoever sent the message. So:
 *   - the request always goes to https://mmg.whatsapp.net, built here from the
 *     path alone; a host named inside the message is never used;
 *   - redirects are refused;
 *   - the file is authenticated with the message's own key before it is kept
 *     (WhatsApp appends a 10-byte HMAC to every encrypted file);
 *   - network failures surface as an ordinary error, never as a crash.
 * Nothing here talks to a chat: no receipt, no presence, no re-upload request.
 */
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { getMediaKeys } from 'baileys';          // key derivation only (HKDF); no network
import { HttpError } from './guards.js';

export const MEDIA_HOST = 'mmg.whatsapp.net';
const MAC_LENGTH = 10;
/** The media types a stored handle can name (see extract.js). */
const KEY_TYPES = new Set(['image', 'video', 'audio', 'document', 'sticker']);
const noMedia = () => new HttpError(400, 'message has no downloadable media attached');
const failed = why => new HttpError(502, `media could not be downloaded (${why}); it may have expired on WhatsApp's servers`);

/** The only URL a download may use: https://mmg.whatsapp.net/<path from the message>. */
export function mediaUrl({ directPath, url } = {}) {
  let u;
  if (typeof directPath === 'string' && directPath) {
    if (directPath.length > 2048 || directPath.startsWith('//') || !/^\/[A-Za-z0-9._~%!$&'()*+,;=:@\/?-]*$/.test(directPath)) throw noMedia();
    try { u = new URL(`https://${MEDIA_HOST}${directPath}`); } catch { throw noMedia(); }
  } else if (typeof url === 'string' && url && url.length <= 2048) {
    try { u = new URL(url); } catch { throw noMedia(); }
  } else throw noMedia();
  if (u.protocol !== 'https:' || u.host !== MEDIA_HOST || u.username || u.password) throw noMedia();
  return u.href;
}

/**
 * Ciphertext in, plaintext out. The last 10 bytes of the input are the MAC
 * over iv + ciphertext; if it does not match, the stream fails and the caller
 * discards what was written.
 */
export function decryptor({ cipherKey, iv, macKey }) {
  const decipher = crypto.createDecipheriv('aes-256-cbc', cipherKey, iv);
  const hmac = crypto.createHmac('sha256', macKey).update(iv);
  let tail = Buffer.alloc(0);
  return new Transform({
    transform(chunk, _enc, cb) {
      try {
        const data = tail.length ? Buffer.concat([tail, chunk]) : chunk;
        if (data.length <= MAC_LENGTH) { tail = data; return cb(); }
        const body = data.subarray(0, data.length - MAC_LENGTH);
        tail = Buffer.from(data.subarray(data.length - MAC_LENGTH));
        hmac.update(body);
        cb(null, decipher.update(body));
      } catch { cb(failed('could not be decrypted')); }
    },
    flush(cb) {
      try {
        const mac = hmac.digest().subarray(0, MAC_LENGTH);
        if (tail.length !== MAC_LENGTH || !crypto.timingSafeEqual(mac, tail)) return cb(failed('failed its integrity check'));
        cb(null, decipher.final());
      } catch { cb(failed('could not be decrypted')); }
    },
  });
}

/**
 * @param handle  { keyType, mediaKey, directPath, url } from extract.mediaHandleOf()
 * @returns       [network stream, decrypting stream] — to be run inside one pipeline()
 */
export async function openMedia(handle, { timeoutMs = 15 * 60_000 } = {}) {
  const href = mediaUrl(handle);
  if (!KEY_TYPES.has(handle.keyType) || !(handle.mediaKey instanceof Uint8Array) || handle.mediaKey.length !== 32) throw noMedia();
  let keys;
  try { keys = await getMediaKeys(Buffer.from(handle.mediaKey), handle.keyType); } catch { throw noMedia(); }

  let res;
  try {
    // Looked up at call time on purpose: nothing may cache a different fetch.
    res = await globalThis.fetch(href, {
      redirect: 'error',
      headers: { origin: 'https://web.whatsapp.com' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch { throw failed('network error'); }
  if (!res.ok || !res.body) {
    try { await res.body?.cancel(); } catch { /* already closed */ }
    throw failed(`HTTP ${Number(res.status) || 0}`);
  }
  return [Readable.fromWeb(res.body), decryptor(keys)];
}
