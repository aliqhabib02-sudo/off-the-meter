/**
 * The bridge's localhost HTTP layer. Every request must:
 *   - address the server by a loopback Host (stops DNS rebinding),
 *   - not come from a web page (no Origin / cross-site Sec-Fetch-Site),
 *   - prove knowledge of the shared token (see auth.js) — checked before the body is read,
 *   - and, for POST, be application/json (a browser cannot send that cross-site without a preflight).
 * Every answer to an authenticated request is signed, so the caller can tell
 * it came from the bridge.
 */
import http from 'node:http';
import { HttpError } from './guards.js';
import { verifyRequest, signResponse, hashBody, nonceCache, PROOF_HEADER } from './auth.js';

const MAX_BODY = 1024 * 1024;
const MAX_CONNECTIONS = 32;

export function createApi({ routes, token }) {
  if (!token || token.length < 32) throw new Error('bridge API requires a token of at least 32 characters');
  const nonces = nonceCache();

  const server = http.createServer((req, res) => {
    let nonce = null;
    const reply = (code, obj) => {
      if (res.headersSent) return;
      const body = JSON.stringify(obj);
      res.writeHead(code, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...(nonce ? { [PROOF_HEADER]: signResponse(token, { nonce, status: code, body }) } : { connection: 'close' }),
      });
      res.end(body);
    };

    const port = server.address()?.port;
    const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
    if (!hosts.has(String(req.headers.host || '').toLowerCase())) return reply(403, { error: 'forbidden host' });

    const site = req.headers['sec-fetch-site'];
    if (req.headers.origin !== undefined || (site !== undefined && site !== 'none')) {
      return reply(403, { error: 'browser requests are not accepted' });
    }

    const auth = verifyRequest(token, req.headers.authorization, { method: req.method, path: req.url });
    if (!auth || !nonces.claim(auth.nonce, auth.ts)) return reply(401, { error: 'unauthorized' });
    nonce = auth.nonce;

    let pathname;
    try { pathname = new URL(req.url, 'http://x').pathname; } catch { return reply(400, { error: 'bad url' }); }
    const handler = Object.hasOwn(routes, `${req.method} ${pathname}`) ? routes[`${req.method} ${pathname}`] : null;
    if (!handler) return reply(404, { error: 'no such route' });

    if (req.method === 'POST' && !/^application\/json\s*(;|$)/i.test(req.headers['content-type'] || '')) {
      return reply(415, { error: 'content-type must be application/json' });
    }

    const chunks = [];
    let size = 0, tooBig = false;
    req.on('data', c => {
      if (tooBig) return;
      size += c.length;
      if (size > MAX_BODY) { tooBig = true; chunks.length = 0; reply(413, { error: 'request body too large' }); req.resume(); return; }
      chunks.push(c);
    });
    req.on('error', () => { /* client went away */ });
    req.on('end', async () => {
      if (tooBig) return;
      try {
        const raw = Buffer.concat(chunks);
        if (hashBody(raw) !== auth.bodyHash) throw new HttpError(401, 'unauthorized');
        let parsed = {};
        if (raw.length) {
          try { parsed = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'body is not valid JSON'); }
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'body must be a JSON object');
        reply(200, await handler(parsed));
      } catch (e) {
        // Only errors written for the caller are passed on. Anything else can
        // carry file paths or SQL, and is reported by kind alone.
        if (e instanceof HttpError) reply(e.status, { error: e.message });
        else reply(500, { error: `internal error (${typeof e?.code === 'string' ? e.code : 'unexpected'})` });
      }
    });
  });

  server.on('clientError', (_err, socket) => { try { socket.destroy(); } catch { /* already gone */ } });
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 1000;
  // Local callers are one MCP server and the occasional status check.
  server.maxConnections = MAX_CONNECTIONS;
  return server;
}
