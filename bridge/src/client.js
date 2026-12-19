/**
 * The only way this code base talks to the bridge's local API. Requests are
 * signed, never carry the token itself, and an answer is believed only if the
 * bridge signed it (see auth.js).
 */
import http from 'node:http';
import { BRIDGE_HOST, BRIDGE_PORT, requireToken } from './config.js';
import { signRequest, verifyResponse, PROOF_HEADER } from './auth.js';

/** An error whose message was written for the person or agent making the call. */
export class BridgeError extends Error {}

const MAX_ANSWER = 4 * 1024 * 1024;

export function bridgeRequest(route, body, { timeoutMs = 30_000, port = BRIDGE_PORT } = {}) {
  let token;
  // The only thing that can go wrong here is a missing or too-short token; the message says which, and never includes it.
  try { token = requireToken(); } catch (e) { return Promise.reject(new BridgeError(e.message)); }
  const method = body === undefined ? 'GET' : 'POST';
  const payload = body === undefined ? '' : JSON.stringify(body);
  const { header, nonce } = signRequest(token, { method, path: route, body: payload });
  const unreachable = () => new BridgeError(`The WhatsApp bridge is not reachable on ${BRIDGE_HOST}:${port}. Check that the whatsapp-bridge service is running.`);

  return new Promise((resolve, reject) => {
    const req = http.request({
      host: BRIDGE_HOST, port, method, path: route, agent: false, timeout: timeoutMs,
      headers: {
        authorization: header,
        ...(method === 'POST' ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
      },
    }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', c => { size += c.length; if (size > MAX_ANSWER) req.destroy(); else chunks.push(c); });
      res.on('error', () => reject(unreachable()));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        // Unsigned answers are discarded unread: they may come from another
        // program that took the port while the bridge was down.
        if (!verifyResponse(token, res.headers[PROOF_HEADER], { nonce, status: res.statusCode, body: text })) {
          return reject(new BridgeError(res.statusCode === 401
            ? 'The bridge rejected the request. WA_MCP_TOKEN must be the same for the bridge and the MCP server.'
            : `The service on ${BRIDGE_HOST}:${port} did not prove it is the WhatsApp bridge; its answer was discarded. Check that the whatsapp-bridge service is running and that both sides use the same WA_MCP_TOKEN.`));
        }
        let json = null;
        try { json = JSON.parse(text); } catch { /* handled below */ }
        if (!json || typeof json !== 'object') return reject(new BridgeError(`bridge returned ${res.statusCode}`));
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new BridgeError(typeof json.error === 'string' ? json.error : `bridge returned ${res.statusCode}`));
        }
        resolve(json);
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => reject(unreachable()));
    req.end(payload);
  });
}
