/**
 * Checks the bridge applies before it touches the filesystem.
 * No WhatsApp or database imports here, so every rule is testable on its own.
 */
import path from 'node:path';
import crypto from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** True when `child` is `parent` or lives underneath it. Both must be absolute. */
export function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/**
 * Where a downloaded attachment is written. Message ids and file names are
 * chosen by the sender, so neither is trusted: the id is reduced to
 * [A-Za-z0-9_-], the extension to a short alphanumeric one, and the result
 * must still be inside `mediaDir`.
 */
/** Directory name under media/ for one chat. */
export const mediaSlug = chatJid => String(chatJid).replace(/[^a-zA-Z0-9]/g, '_').slice(0, 96) || 'chat';

export function safeMediaPath(mediaDir, chatJid, id, ext) {
  const slug = mediaSlug(chatJid);
  const rawId = String(id ?? '');
  let safeId = rawId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 96);
  if (!safeId || safeId !== rawId) {
    safeId = `${safeId || 'msg'}-${crypto.createHash('sha256').update(rawId).digest('hex').slice(0, 12)}`;
  }
  const safeExt = /^\.[A-Za-z0-9]{1,8}$/.test(ext || '') ? ext.toLowerCase() : '.bin';
  const out = path.join(mediaDir, slug, safeId + safeExt);
  if (!isInside(mediaDir, out) || out === mediaDir) throw new HttpError(400, 'refusing to write outside the media directory');
  return out;
}

/** Constant-time comparison of two secrets of any length. */
export function sameSecret(a, b) {
  const h = s => crypto.createHash('sha256').update(String(s)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}
