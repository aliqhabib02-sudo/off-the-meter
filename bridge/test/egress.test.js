// Requirement: no network calls except WhatsApp's servers.
//  1. the in-process guard refuses every other destination;
//  2. the pinned Baileys build contains exactly the outbound calls that were
//     reviewed — a version bump that adds one fails here until it is re-reviewed;
//  3. no installed package outside a reviewed list contains network-capable code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, run } from './helpers.js';
import { isWhatsAppHost } from '../src/egress.js';

test('host allowlist: WhatsApp hostnames only — never an address, never a look-alike', () => {
  for (const h of ['web.whatsapp.com', 'mmg.whatsapp.net', 'media-lhr6-1.cdn.whatsapp.net', 'g.whatsapp.net', 'WEB.WHATSAPP.COM', 'whatsapp.net.']) {
    assert.equal(isWhatsAppHost(h), true, h);
  }
  for (const h of ['', null, undefined, 42, {}, 'github.com', 'raw.githubusercontent.com', 'example.com', 'whatsapp.net.evil.com', 'evilwhatsapp.net', 'whatsapp.com.evil.io',
    'mmg.whatsapp.net@evil.com', 'mmg.whatsapp.net/evil.com', 'evil.com#.whatsapp.net', 'evil.com?.whatsapp.net', 'evil.com\\.whatsapp.net', 'a b.whatsapp.net',
    'localhost', '127.0.0.1', '::1', '[::1]', '1.1.1.1', '10.0.0.1', '169.254.169.254', '0.0.0.0', '127.0.0.2', '::ffff:1.1.1.1', '::', 'fe80::1', '2606:4700::1111',
    'whatsapp.net\u0000.evil.com', 'xn--whatsapp-evil.net', 'whаtsapp.net']) {
    assert.equal(isWhatsAppHost(h), false, String(h));
  }
});

// Runs in a child process. MODE is 'bridge' (WhatsApp only) or 'mcp' (this machine only).
const PROBE = `
import dns from 'node:dns'; import net from 'node:net'; import http from 'node:http'; import https from 'node:https'; import tls from 'node:tls';
import dgram from 'node:dgram'; import cp from 'node:child_process'; import wt from 'node:worker_threads'; import os from 'node:os'; import path from 'node:path';
const MODE = process.env.PROBE_MODE;
const passed = [];
const realLookup = dns.lookup;   // stand-in resolver: records what gets through, answers only for addresses and localhost
dns.lookup = (h, o, cb) => { if (net.isIP(h) || h === 'localhost') return realLookup(h, o, cb); passed.push('lookup ' + h); (typeof o === 'function' ? o : cb)(Object.assign(new Error('stub'), { code: 'ENOTFOUND' })); return {}; };
const blocked = [];
const { installEgressGuard } = await import('./src/egress.js');
installEgressGuard(h => blocked.push(String(h)), MODE === 'mcp' ? { whatsapp: false, loopback: true } : undefined);
const { lookup: namedLookup, resolve4: namedResolve4 } = await import('node:dns');
const { spawnSync: namedSpawn } = await import('node:child_process');
const { Worker: NamedWorker } = await import('node:worker_threads');
const out = {};
const code = e => e?.cause?.code || e?.code || e?.cause?.cause?.code || String(e);
const viaCb = fn => new Promise(r => { try { fn((e) => r(e ? code(e) : 'OK')); } catch (e) { r(code(e)); } });
const viaSock = s => new Promise(r => { s.on('error', e => r(code(e))); s.on('connect', () => { r('CONNECTED'); s.destroy(); }); });
const attempt = f => { try { f(); return 'OK'; } catch (e) { return code(e); } };

// A listener on this machine: reaching it from bridge mode would mean the guard was talked round.
let localHits = 0;
const srv = http.createServer((q, s) => s.end('pong')).listen(0, '127.0.0.1');
srv.on('connection', () => { localHits++; });
await new Promise(r => srv.on('listening', r));
const port = srv.address().port;
const sockPath = path.join(os.tmpdir(), 'wa-probe-' + process.pid + '.sock');
const unixSrv = net.createServer(c => { localHits++; c.end(); }).listen(sockPath);
await new Promise(r => unixSrv.on('listening', r));

out.fetchName = await fetch('https://example.com/x').then(() => 'OK', code);
out.fetchGithub = await fetch('https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/baileys-version.json').then(() => 'OK', code);
out.fetchIp = await fetch('http://93.184.216.34/').then(() => 'OK', code);
out.fetchMetadata = await fetch('http://169.254.169.254/latest/meta-data/').then(() => 'OK', code);
out.httpsGet = await new Promise(r => https.get('https://example.org/', () => r('OK')).on('error', e => r(code(e))));
out.httpGetIp = await new Promise(r => http.get('http://1.1.1.1/', () => r('OK')).on('error', e => r(code(e))));
out.netName = await viaSock(net.connect(443, 'example.net'));
out.netIp = await viaSock(net.connect({ host: '8.8.8.8', port: 53 }));
out.netIp6 = await viaSock(net.connect(443, '2606:4700:4700::1111'));
out.netMapped = await viaSock(net.connect(80, '::ffff:8.8.8.8'));
out.tlsIp = await viaSock(tls.connect({ host: '1.0.0.1', port: 443 }));
out.lookup = await viaCb(cb => dns.lookup('github.com', cb));
out.lookupNamed = await viaCb(cb => namedLookup('gitlab.com', cb));
out.lookupPromise = await dns.promises.lookup('example.com').then(() => 'OK', code);
// DNS queries of the caller's own, to a server of the caller's choice, are a way to carry data out.
out.resolve4 = await viaCb(cb => dns.resolve4('secret-data.example.com', cb));
out.resolve4Named = await viaCb(cb => namedResolve4('secret-data.example.com', cb));
out.resolve4WhatsApp = await viaCb(cb => dns.resolve4('g.whatsapp.net', cb));
out.resolveTxt = await dns.promises.resolveTxt('x.example.com').then(() => 'OK', code);
out.resolver = await viaCb(cb => new dns.Resolver().resolve4('y.example.com', cb));
out.resolverPromise = await new dns.promises.Resolver().resolve('z.example.com').then(() => 'OK', code);
out.reverse = await viaCb(cb => dns.reverse('8.8.8.8', cb));
out.setServers = attempt(() => dns.setServers(['203.0.113.9']));
out.resolverSetServers = attempt(() => new dns.Resolver().setServers(['203.0.113.9']));
out.promiseSetServers = attempt(() => dns.promises.setServers(['203.0.113.9']));
out.udp = attempt(() => dgram.createSocket('udp4'));
out.udpClass = attempt(() => new dgram.Socket('udp4'));
for (const [k, f] of [['spawn', () => cp.spawn('curl', ['https://example.com'])], ['exec', () => cp.exec('curl https://example.com')], ['execFileSync', () => cp.execFileSync('/usr/bin/curl', ['x'])], ['named', () => namedSpawn('wget', ['x'])], ['fork', () => cp.fork('./x.js')]]) out[k] = attempt(f);
// A thread would get its own, unguarded, copies of net and dns.
out.worker = attempt(() => new wt.Worker('require("net").connect(80, "1.1.1.1")', { eval: true }));
out.workerNamed = attempt(() => new NamedWorker('1', { eval: true }));
// Native code and Node's internal bindings would sit below the guard.
out.binding = attempt(() => process.binding('tcp_wrap'));
out.linkedBinding = attempt(() => process._linkedBinding('x'));
out.dlopen = attempt(() => process.dlopen({ exports: {} }, '/nonexistent.node'));
try { process.binding = () => ({}); } catch { /* read-only */ }
try { Object.defineProperty(process, 'binding', { value: () => ({}) }); } catch { /* not configurable */ }
out.bindingAfterReassign = attempt(() => process.binding('tcp_wrap'));

// A destination that is allowed by name must not become a way to reach another address.
const toLocal = (h, o, cb) => (typeof o === 'function' ? o : cb)(null, o?.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4);
out.customLookup = await viaSock(net.connect({ host: 'web.whatsapp.com', port, lookup: toLocal }));
out.customLookupHttp = await new Promise(r => http.get({ host: 'mmg.whatsapp.net', port, lookup: toLocal }, () => r('OK')).on('error', e => r(code(e))));
let reads = 0;
out.getterHost = await viaSock(new net.Socket().connect({ port, get host() { return reads++ ? '127.0.0.1' : 'web.whatsapp.com'; } }));
out.arrayArgs = await viaSock(new net.Socket().connect([{ host: '8.8.4.4', port: 53 }, null]));
out.noHost = await viaSock(net.connect(port));
out.loopbackIp = await viaSock(net.connect(port, '127.0.0.1'));
out.loopbackName = await viaSock(net.connect({ port, host: 'localhost' }));
out.loopbackFetch = await fetch('http://127.0.0.1:' + port).then(r => r.text(), code);
out.unixSocket = await viaSock(net.connect(sockPath));
out.unixSocketOpt = await viaSock(net.connect({ path: sockPath }));
out.whatsappName = await viaSock(net.connect(443, 'web.whatsapp.com'));
out.whatsappMedia = await fetch('https://mmg.whatsapp.net/x').then(() => 'OK', code);
// The bridge itself must still be able to listen on loopback while the guard is on.
out.listen = await new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { s.close(); r('OK'); }); s.on('error', e => r(code(e))); });
srv.close(); unixSrv.close();
process.stdout.write(JSON.stringify({ out, passed, blocked, localHits }) + '\\n');
process.exit(0);
`;

const probe = async mode => {
  const r = await run(['--input-type=module', '-e', PROBE], { env: { PROBE_MODE: mode } });
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
};
const LOCAL = ['noHost', 'loopbackIp', 'loopbackName', 'loopbackFetch', 'unixSocket', 'unixSocketOpt'];
const WHATSAPP = ['customLookup', 'customLookupHttp', 'getterHost', 'whatsappName', 'whatsappMedia'];

test('guard, bridge mode: only WhatsApp names can be dialled; no address, no loopback, no DNS of its own, no UDP, programs, threads or native code', async () => {
  const { out, passed, blocked, localHits } = await probe('bridge');
  const { listen, ...rest } = out;
  for (const [what, got] of Object.entries(rest)) {
    // WhatsApp names get as far as the (stub) resolver and no further; everything else is refused outright.
    assert.equal(got, WHATSAPP.includes(what) ? 'ENOTFOUND' : 'EGRESS_BLOCKED', `${what} -> ${got}`);
  }
  assert.equal(listen, 'OK');
  assert.equal(localHits, 0, 'nothing on this machine was reached, whatever resolver or option object the caller supplied');
  assert.deepEqual([...new Set(passed)].sort(), ['lookup mmg.whatsapp.net', 'lookup web.whatsapp.com'], 'only WhatsApp names ever reached the resolver');
  assert.ok(blocked.length >= Object.keys(rest).length - WHATSAPP.length, 'every refusal was reported');
});

test('guard, MCP mode: this machine only — not even WhatsApp', async () => {
  const { out, passed, localHits } = await probe('mcp');
  const { listen, ...rest } = out;
  const expected = { noHost: 'CONNECTED', loopbackIp: 'CONNECTED', loopbackName: 'CONNECTED', loopbackFetch: 'pong', unixSocket: 'CONNECTED', unixSocketOpt: 'CONNECTED' };
  for (const [what, got] of Object.entries(rest)) assert.equal(got, expected[what] ?? 'EGRESS_BLOCKED', `${what} -> ${got}`);
  assert.equal(listen, 'OK');
  assert.deepEqual(passed, [], 'no name was ever handed to the resolver');
  assert.equal(localHits, LOCAL.length);
});

/* ----------------------------------------------------- dependency inventory */

const files = (dir, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== '.bin') files(p, out); } else if (/\.[cm]?js$/.test(e.name)) out.push(p);
  }
  return out;
};

test('Baileys (pinned): outbound calls and hostnames are exactly the reviewed set', () => {
  const lib = path.join(ROOT, 'node_modules/baileys/lib');
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules/baileys/package.json'), 'utf8')).version, '7.0.0-rc14');
  const call = /(?:^|[^.\w$])fetch\s*\(|new\s+WebSocket\s*\(|\.request\s*\(|\bimport\s*\(|\brequire\s*\(|(?:^|[^.\w$])eval\s*\(|new\s+Function\s*\(/;
  const spawn = /(?:^|[^.\w$])(?:exec|execFile|spawn|fork)(?:Sync)?\s*\(/;      // only meaningful in a file that imports child_process
  const found = [], hosts = new Set();
  for (const f of files(lib)) {
    if (f.includes(`${path.sep}WAProto${path.sep}`)) continue;
    const src = fs.readFileSync(f, 'utf8');
    const startsPrograms = /['"](?:node:)?child_process['"]/.test(src);
    src.split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (call.test(line) || (startsPrograms && spawn.test(line))) found.push(`${path.relative(lib, f)}:${i + 1}`);
      for (const m of line.matchAll(/\b(?:https?|wss?):\/\/([a-zA-Z0-9.-]+)/g)) hosts.add(m[1]);
    });
  }
  assert.deepEqual(found.sort(), [
    'Socket/Client/websocket.js:25',   // USED: the WhatsApp socket (wss://web.whatsapp.com)
    'Utils/generics.js:182',           // not called: fetchLatestBaileysVersion (GitHub). bridge.js never calls it; guard would refuse it
    'Utils/generics.js:226',           // not called: fetchLatestWaWebVersion (web.whatsapp.com/sw.js). The bridge reads that file itself,
                                       //   after a 405 only, with its own request (src/version.js) so that it takes the bridge's route
    'Utils/link-preview.js:24',        // send-only: import('link-preview-js'), a package that is not installed
    'Utils/messages-media.js:177',     // send-only: import('music-metadata') to measure audio being uploaded
    'Utils/messages-media.js:18',      // send-only: import('jimp'/'sharp') to make thumbnails for uploads
    'Utils/messages-media.js:199',     // send-only: import('audio-decode') for voice-note waveforms
    'Utils/messages-media.js:298',     // USED by Baileys itself for history-sync and app-state blobs announced by the account's own phone / WhatsApp's server
                                       //   (src/media.js, not this, downloads message attachments); the guard limits it to WhatsApp hostnames
    'Utils/messages-media.js:541',     // send-only: import('https') for media upload
    'Utils/messages-media.js:546',     // send-only: media upload
    'Utils/messages-media.js:601',     // send-only: media upload
    'Utils/messages-media.js:88',      // send-only: ffmpeg for video thumbnails (child processes are refused by the guard)
    'Utils/messages.js:357',           // send-only: fetches a profile picture to attach to an outgoing message
  ].sort());
  assert.deepEqual([...hosts].sort(), [
    'call.whatsapp.com',            // link format for call invites; a string, never fetched
    'github.com',                   // in an error message and the unused version check
    'raw.githubusercontent.com',    // the unused version check (generics.js:182)
    'wa.me',                        // link format; a string, never fetched
    'web.whatsapp.com',             // the WhatsApp socket and its Origin header
    'www.whatsapp.com',             // a namespace string in the binary protocol
  ]);
});

test('no installed package outside the reviewed list contains network-capable code', () => {
  // Reviewed: why each package that can open a connection or run a program is acceptable here.
  const REVIEWED = {
    'baileys': 'the WhatsApp client; call sites pinned by the test above',
    'ws': 'WebSocket client used by Baileys for the WhatsApp socket',
    '@modelcontextprotocol/sdk': 'ships HTTP/SSE/WebSocket transports; mcp.js uses stdio only',
    'express': 'dependency of the MCP SDK HTTP transports; never imported', 'router': 'same', 'express-rate-limit': 'same',
    'hono': 'same', '@hono/node-server': 'same', 'eventsource': 'same (SSE client transport)', 'cross-spawn': 'MCP SDK stdio *client*; never imported',
    'protobufjs': 'optional .proto file loader; Baileys uses precompiled code', '@protobufjs/fetch': 'same',
    'pino': 'http only in serializer typing/benchmarks; no transport is configured', 'pino-std-serializers': 'formats http objects, opens nothing',
    'thread-stream': 'pino transports (unused)', 'pino-abstract-transport': 'same', 'sonic-boom': 'test code only', 'on-exit-leak-free': 'test code only', 'process-warning': 'test code only',
    'sharp': 'image thumbnails for *sending*; never imported', 'detect-libc': 'sharp install helper', '@emnapi/runtime': 'sharp wasm runtime',
    'lru-cache': 'names an optional fetchMethod callback; opens nothing',
  };
  const mods = /(?:require\(|from\s+|import\()\s*['"](?:node:)?(?:http|https|http2|net|tls|dgram|dns|dns\/promises|child_process)['"]/;
  const prim = /(?:^|[^.\w$])fetch\s*\(|new\s+WebSocket\s*\(|XMLHttpRequest/;
  const nm = path.join(ROOT, 'node_modules');
  const offenders = new Set();
  for (const f of files(nm)) {
    const parts = path.relative(nm, f).split(path.sep);
    const i = parts.lastIndexOf('node_modules');
    const pkg = parts[i + 1].startsWith('@') ? `${parts[i + 1]}/${parts[i + 2]}` : parts[i + 1];
    if (pkg in REVIEWED || pkg.startsWith('@img/sharp-')) continue;
    const src = fs.readFileSync(f, 'utf8');
    if (mods.test(src) || prim.test(src)) offenders.add(pkg);
  }
  assert.deepEqual([...offenders], []);
});

test('package.json: every dependency pinned to an exact version; lockfile resolves only to the npm registry with integrity hashes', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const [name, v] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) assert.match(v, /^\d+\.\d+\.\d+(-[\w.]+)?$/, `${name}@${v}`);
  assert.equal(pkg.dependencies.baileys, '7.0.0-rc14');
  assert.ok(!('qrcode-terminal' in pkg.dependencies));
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  for (const [where, p] of Object.entries(lock.packages)) {
    if (!where) continue;
    assert.match(p.resolved || '', /^https:\/\/registry\.npmjs\.org\//, where);
    assert.match(p.integrity || '', /^sha512-/, where);
  }
});
