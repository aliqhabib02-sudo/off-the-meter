/**
 * How the MCP server and the bridge prove themselves to each other.
 *
 * The shared token is never sent. Each request carries an HMAC made with it
 * over the method, path, a timestamp, a one-time nonce and a hash of the body;
 * each answer carries an HMAC over that nonce, the status and the answer's
 * body. So a program that manages to listen on the bridge's port while the
 * bridge is down learns nothing it can reuse, and cannot make the MCP server
 * believe an answer the bridge did not give.
 */
import crypto from 'node:crypto';

export const SCHEME = 'WA-HMAC-SHA256';
export const PROOF_HEADER = 'x-wa-proof';
export const MAX_SKEW_MS = 60_000;

const b64 = buf => buf.toString('base64url');
const mac = (token, parts) => b64(crypto.createHmac('sha256', token).update(parts.join('\n')).digest());
export const hashBody = body => b64(crypto.createHash('sha256').update(body ?? '').digest());
const same = (a, b) => {
  const h = s => crypto.createHash('sha256').update(String(s)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};

/** Authorization header value for one request, plus the nonce its answer must be bound to. */
export function signRequest(token, { method, path, body = '', now = Date.now(), nonce = b64(crypto.randomBytes(18)) }) {
  const ts = String(now), bodyHash = hashBody(body);
  const sig = mac(token, ['request', method, path, ts, nonce, bodyHash]);
  return { header: `${SCHEME} ${ts}.${nonce}.${bodyHash}.${sig}`, nonce };
}

/**
 * Check a request's Authorization header before its body is read.
 * @returns { nonce, bodyHash } when valid, otherwise null.
 */
export function verifyRequest(token, header, { method, path, now = Date.now() }) {
  if (typeof header !== 'string' || header.length > 512 || !header.startsWith(SCHEME + ' ')) return null;
  const parts = header.slice(SCHEME.length + 1).split('.');
  if (parts.length !== 4 || parts.some(p => !/^[A-Za-z0-9_-]{1,128}$/.test(p))) return null;
  const [ts, nonce, bodyHash, sig] = parts;
  if (!same(sig, mac(token, ['request', method, path, ts, nonce, bodyHash]))) return null;
  if (!/^\d{1,16}$/.test(ts) || Math.abs(now - Number(ts)) > MAX_SKEW_MS) return null;
  return { nonce, bodyHash, ts: Number(ts) };
}

export const signResponse = (token, { nonce, status, body }) => mac(token, ['response', nonce, String(status), hashBody(body)]);
export const verifyResponse = (token, proof, fields) => typeof proof === 'string' && same(proof, signResponse(token, fields));

/** Remembers nonces for as long as their timestamp would still be accepted, so a captured request cannot be replayed. */
export function nonceCache(limit = 20_000) {
  const seen = new Map();
  return {
    /** @returns false when the nonce was already used (or the cache is full). */
    claim(nonce, ts, now = Date.now()) {
      for (const [n, t] of seen) { if (now - t > 2 * MAX_SKEW_MS) seen.delete(n); else break; }
      if (seen.has(nonce) || seen.size >= limit) return false;
      seen.set(nonce, ts);
      return true;
    },
  };
}
