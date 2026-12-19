// The pinned Baileys, the bridge's own tunnel and a stand-in proxy on 127.0.0.1: what the library reports when the
// connection under the session fails, and that the bridge does not take it for WhatsApp's verdict. See
// transport-harness.mjs. Nothing here reaches another machine, and no login takes place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from './helpers.js';

function run(mode) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'test/transport-harness.mjs')], {
    cwd: ROOT, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, TZ: 'UTC', TRANSPORT_MODE: mode, WA_MCP_NO_DOTENV: '1' },
  });
  assert.equal(r.status, 0, `${mode}: ${r.stderr}`);
  assert.equal(r.stderr, '', `${mode}: nothing is printed by the library or the bridge`);
  return { ...JSON.parse(r.stdout.trim().split('\n').at(-1)), raw: r.stdout };
}

const CASES = {
  // mode: [what the bridge calls it, what the proxy line says]
  407: ['PROXY_REFUSED', /^proxy: asked for credentials, or did not accept the ones in the proxy address \(HTTP 407\)$/],
  403: ['PROXY_REFUSED', /^proxy: refused to open a tunnel to WhatsApp \(HTTP 403\)/],
  close: ['PROXY_CLOSED', /^proxy: closed the connection without opening a tunnel$/],
  unreachable: ['PROXY_UNREACHABLE', /^proxy: could not be reached$/],
  // A tunnel that ends at something without WhatsApp's certificate: a proxy that opens TLS, or any box in between.
  tunnel: [null, /^proxy: the connection it opened did not present WhatsApp's own certificate/],
};

for (const [mode, [word, proxyLine]] of Object.entries(CASES)) {
  test(`the real library, proxy "${mode}": reported by Baileys with a status of its own, waited out by the bridge, never taken for a refused login`, () => {
    const r = run(mode);
    assert.equal(r.decision, 'reconnect', JSON.stringify(r));
    assert.equal(r.fatal, undefined, 'the bridge does not stop, so nothing is noted as refused and nobody is told to link again');
    assert.ok(r.delayMs >= 1600 && r.delayMs <= 2400, 'the usual first wait');
    assert.match(r.lastError, word ? new RegExp(`^could not reach WhatsApp \\(${word}\\)$`) : /^could not reach WhatsApp \([A-Z][A-Z0-9_]+|no connection\)$/);
    assert.ok(r.lines.some(l => /^could not reach WhatsApp \(.*\); reconnecting in 2s \(attempt 1\)$/.test(l)), r.lines.join('\n'));
    assert.ok(r.said.some(l => proxyLine.test(l)), r.said.join('\n'));
    if (mode !== 'unreachable') assert.deepEqual(r.asked, ['CONNECT web.whatsapp.com:443 HTTP/1.1'], 'one request, for WhatsApp\'s own address');
    assert.deepEqual(r.blocked, [], 'and nothing tried to go anywhere else');
    for (const secret of ['ZZHARNESSPASSZZ', 'harness-user', '15550001111']) assert.ok(!r.raw.includes(secret), `"${secret}" appears in what the bridge said`);
  });
}
