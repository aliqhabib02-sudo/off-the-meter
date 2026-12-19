// A stand-in HTTP proxy and a stand-in "WhatsApp" TLS server, both on 127.0.0.1.
// The proxy records every connection it receives and what was asked of it, so a
// test can state exactly which destinations were requested. Nothing here reaches
// another machine: a granted tunnel always leads to the local stand-in server,
// whatever host name was asked for.
import fs from 'node:fs';
import net from 'node:net';
import https from 'node:https';
import { once } from 'node:events';
import { ensureTestTls, TEST_CA_PATH } from './make-fixtures.mjs';

// The certificate authority, certificate and key are made on this machine the first time a
// test needs them (see make-fixtures.mjs). No key is kept in the repository.
ensureTestTls();
const fixture = name => fs.readFileSync(new URL(`./fixtures/generated/${name}`, import.meta.url));
/** The throwaway authority the stand-in server's certificate chains to. Trusted only where a test says so. */
export const TEST_CA = fs.readFileSync(TEST_CA_PATH).toString();

/**
 * @param behaviour  () => 'tunnel' | '403' | '407' | 'garbage' | 'silent' | 'close' | 'chatty' | 'endless'
 * @param upstream   port on 127.0.0.1 that granted tunnels lead to
 * @returns { port, seen, close }   seen: one entry per connection: { line, headers, raw } (line is null until a request arrived)
 */
export async function startFakeProxy({ behaviour = () => 'tunnel', upstream = () => 0 } = {}) {
  const seen = [], sockets = new Set();
  const server = net.createServer(client => {
    sockets.add(client); client.on('close', () => sockets.delete(client)); client.on('error', () => {});
    const entry = { line: null, headers: {}, raw: '' };
    seen.push(entry);
    let buf = Buffer.alloc(0);
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      client.off('data', onData);
      const [line, ...rest] = buf.subarray(0, end).toString('latin1').split('\r\n');
      entry.line = line; entry.raw = buf.subarray(0, end).toString('latin1');
      for (const h of rest) { const i = h.indexOf(':'); entry.headers[h.slice(0, i).toLowerCase()] = h.slice(i + 1).trim(); }
      const mode = behaviour(entry);
      if (mode === 'silent') return;
      if (mode === 'close') return client.destroy();
      if (mode === '403') return client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
      if (mode === '407') return client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="x"\r\nContent-Length: 0\r\n\r\n');
      if (mode === 'garbage') return client.end('SSH-2.0-OpenSSH_9.6\r\n\r\n');
      if (mode === 'endless') { client.write('HTTP/1.1 200 OK\r\n'); const t = setInterval(() => { if (!client.write(`X-Pad: ${'x'.repeat(1024)}\r\n`)) clearInterval(t); }, 1); client.on('close', () => clearInterval(t)); return; }
      const up = net.connect(upstream(), '127.0.0.1');
      sockets.add(up); up.on('close', () => sockets.delete(up));
      up.on('error', () => client.destroy()); client.on('close', () => up.destroy()); up.on('close', () => client.destroy());
      up.once('connect', () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n' + (mode === 'chatty' ? 'and another thing' : ''));
        client.pipe(up); up.pipe(client);
      });
    };
    client.on('data', onData);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port, seen,
    /** The request lines received so far, e.g. ["CONNECT web.whatsapp.com:443 HTTP/1.1"]. */
    lines: () => seen.map(s => s.line),
    close: () => new Promise(r => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

/**
 * A TLS server on 127.0.0.1 whose certificate names web.whatsapp.com and
 * mmg.whatsapp.net and is signed by the throwaway authority.
 * @param handler  (req, res) => void
 */
export async function startFakeOrigin(handler = (req, res) => res.end('ok')) {
  const server = https.createServer({ key: fixture('origin-key.pem'), cert: fixture('origin.pem') }, handler);
  const sockets = new Set();
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  server.on('tlsClientError', () => {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port, close: () => new Promise(r => { for (const s of sockets) s.destroy(); server.close(() => r()); }) };
}
