// Stand-in for the bridge in keeper.test.js. It serves the real signed status route
// (src/api.js), so the keeper asks it exactly as it asks the bridge, and otherwise
// does what $WA_MCP_DATA/plan.json says. It opens no connection to anything.
import { say } from '../src/quiet.js';               // the bridge's own way of writing a status line
import fs from 'node:fs';
import path from 'node:path';
import { createApi } from '../src/api.js';
import { writeRefusal } from '../src/refusal.js';

const data = process.env.WA_MCP_DATA;
const file = name => path.join(data, name);

// What this start was given. Tests read it to check what reached the bridge; the values in it are made up.
fs.appendFileSync(file('runs.jsonl'), `${JSON.stringify({ pid: process.pid, env: Object.keys(process.env).sort(), proxy: process.env.HTTPS_PROXY ?? null,
  token: process.env.WA_MCP_TOKEN ?? null, cwd: process.cwd(), session: fs.readFileSync('/proc/self/stat', 'utf8').split(') ')[1].split(' ')[3] })}\n`);
const starts = fs.readFileSync(file('runs.jsonl'), 'utf8').trim().split('\n').length;
const plan = JSON.parse(fs.readFileSync(file('plan.json'), 'utf8'));
const step = Array.isArray(plan) ? plan[Math.min(starts, plan.length) - 1] : plan;

if (step.exit !== undefined) {
  setTimeout(() => {
    if (step.refusedWith) writeRefusal(file('refused.json'), { code: step.refusedWith, reason: step.reason || 'refused' });   // as the bridge does on WhatsApp's verdict
    say(`stopping: ${step.reason || 'the plan says so'}`); process.exit(step.exit);
  }, step.afterMs ?? 30);
} else {
  fs.writeFileSync(file('bridge.pid'), String(process.pid), { mode: 0o600 });
  const since = Date.now();
  const live = name => { try { return fs.readFileSync(file(name), 'utf8').trim() || null; } catch { return null; } };
  const server = createApi({ token: process.env.WA_MCP_TOKEN, routes: { 'GET /status': async () => ({
    read_only: true, connected: step.connected !== false, connection: step.connected === false ? 'closed' : 'open',
    me: { id: 'ACCOUNT-ID-0000@s.whatsapp.net', name: 'ACCOUNT NAME' }, last_error: live('last_error'), proxy_error: live('proxy_error'),
    uptime_s: Math.round((Date.now() - since) / 1000),
  }) } });
  const end = code => { fs.rmSync(file('bridge.pid'), { force: true }); server.close(); process.exit(code); };
  server.listen(Number(process.env.WA_MCP_PORT), '127.0.0.1', () => say('read-only api up'));
  process.on('SIGTERM', () => { fs.appendFileSync(file('signals'), 'SIGTERM\n'); if (!step.ignoresTerm) { say('shutting down'); end(0); } });
  process.on('SIGUSR2', () => say('still here'));
  if (step.crashAfterMs) setTimeout(() => { say('unexpected error (Boom)'); end(1); }, step.crashAfterMs);
}
