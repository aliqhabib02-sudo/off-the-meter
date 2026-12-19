// Loaded with --import in daemon tests. Four jobs:
//  1. swap the `baileys` socket for test/fake-baileys.mjs, so no test can reach WhatsApp;
//  2. record every attempt to resolve or connect to anything that is not loopback;
//  3. stand in for the media CDN (test/fake-cdn.mjs), so downloads never leave the machine;
//  4. stand in for https://web.whatsapp.com/sw.js, the file the bridge reads after a 405 (src/version.js).
import fs from 'node:fs';
import dns from 'node:dns';
import net from 'node:net';
import { registerHooks } from 'node:module';

const fake = new URL('./fake-baileys.mjs', import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'baileys' && context.parentURL !== fake) return { url: fake, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const log = process.env.WA_TEST_NETLOG;
const note = what => { if (log) fs.appendFileSync(log, what + '\n'); };
const local = h => !h || h === 'localhost' || h === '127.0.0.1' || h === '::1';

const lookup = dns.lookup;
dns.lookup = function (hostname, ...rest) { if (!local(hostname)) note(`lookup ${hostname}`); return lookup.call(this, hostname, ...rest); };
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = o && typeof o === 'object' ? o.host : (typeof args[1] === 'string' ? args[1] : undefined);
  if (!(o && typeof o === 'object' && o.path) && !local(host)) note(`connect ${host}`);
  return connect.apply(this, args);
};

const { installFakeCdn } = await import('./fake-cdn.mjs');
const fakeLog = line => { if (process.env.WA_FAKE_DIR) fs.appendFileSync(`${process.env.WA_FAKE_DIR}/log`, line + '\n'); };
installFakeCdn({
  mediaKey: Buffer.alloc(32, 7),
  plaintext: () => Buffer.from('fake-voice-note-bytes'),
  behaviour: () => process.env.WA_FAKE_MEDIA_FAIL || 'ok',
  secret: 'ZZSECRETPATHZZ',
  onRequest: (url, init) => fakeLog(`download ${new URL(url).host} redirect=${init.redirect}`),
});

// What the stand-in for web.whatsapp.com/sw.js does, from $WA_FAKE_SWJS:
//   unset / 'unreachable'  the request fails        'http<nnn>'  that status
//   'garbage'              a page with no version   'huge'       more bytes than the bridge accepts
//   'rev:<n>'              the file as WhatsApp serves it, naming revision n
const cdn = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  let u;
  try { u = new URL(String(input)); } catch { return cdn(input, init); }
  if (u.hostname !== 'web.whatsapp.com') return cdn(input, init);
  fakeLog(`lookup ${init.method ?? 'GET'} ${u.href} redirect=${init.redirect} headers=${Object.keys(init.headers ?? {}).sort().join('+')} body=${init.body == null ? 'none' : 'SOME'}`);
  let mode = process.env.WA_FAKE_SWJS || 'unreachable';
  // A test changes its mind while the bridge runs by writing the mode to $WA_FAKE_DIR/swjs.
  try { mode = fs.readFileSync(`${process.env.WA_FAKE_DIR}/swjs`, 'utf8').trim() || mode; } catch { /* no file: the variable decides */ }
  if (mode === 'unreachable') throw new TypeError(`fetch failed ${u.href} ZZSECRETLOOKUPZZ`);
  if (mode.startsWith('http')) return new Response('refused ZZSECRETLOOKUPZZ', { status: Number(mode.slice(4)) });
  if (mode === 'garbage') return new Response('<html>ZZSECRETLOOKUPZZ no version here</html>', { status: 200 });
  if (mode === 'huge') return new Response(new Uint8Array(9 * 1024 * 1024).fill(0x20), { status: 200 });
  return new Response(`/* ZZSECRETLOOKUPZZ */self.__swData=JSON.parse("{\\"dynamic_data\\":{\\"client_revision\\":${mode.slice(4)},\\"other\\":1}}");`, { status: 200 });
};
