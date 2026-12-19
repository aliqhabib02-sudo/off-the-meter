// deploy/keeper.mjs against a stand-in bridge (test/keeper-standin.mjs). Real processes, real signals, the real
// signed status route. Nothing here contacts WhatsApp or anything else outside this machine.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, TOKEN, tmpDataDir } from './helpers.js';

const KEEPER = path.join(ROOT, 'deploy/keeper.mjs');
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const alive = pid => { try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return !['Z', 'X'].includes(s.split(') ')[1][0]); } catch { return false; } };
const mode = p => fs.statSync(p).mode & 0o777;

const FILE_PROXY = 'http://file-user:FILE-PROXY-PASSWORD@proxy.internal.example:3128';
const RUN_A = 'http://run-a:RUN-A-PROXY-PASSWORD@proxy.internal.example:3128';
const RUN_B = 'http://run-b:RUN-B-PROXY-PASSWORD@proxy.internal.example:3128';
const SECRETS = [TOKEN, 'PROXY-PASSWORD', 'proxy.internal.example', 'file-user', 'run-a', 'run-b', 'ACCOUNT-ID', 'ACCOUNT NAME', 'SECRET-OF-THE-RUN'];
const BOOT = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
/** The moment a process started, as the keeper's locks record it. */
const startedAt = pid => { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return s.slice(s.lastIndexOf(')') + 2).split(' ')[19]; };

const open = [];
after(async () => { for (const k of open) await k.keeper('stop').catch(() => {}); });

/** A machine in a box: an environment file, a data directory, a place for the keeper's records. */
async function box({ plan = {}, envFile = {}, fileMode = 0o600, write = null } = {}) {
  const dir = tmpDataDir('keeper');
  const data = path.join(dir, 'data'), state = path.join(dir, 'state'), envPath = path.join(dir, 'env');
  fs.mkdirSync(data, { mode: 0o700 });
  const port = await freePort();
  const vars = { WA_MCP_TOKEN: TOKEN, WA_MCP_DATA: data, WA_MCP_PORT: String(port), WA_MCP_PROXY: '1', HTTPS_PROXY: FILE_PROXY, UNRELATED_IN_FILE: 'x', ...envFile };
  const lines = Object.entries(vars).filter(([, v]) => v !== null).map(([k, v]) => `${k}=${v}`);
  fs.writeFileSync(envPath, write ? write(lines) : lines.join('\n') + '\n', { mode: fileMode });
  fs.chmodSync(envPath, fileMode);
  const setPlan = p => fs.writeFileSync(path.join(data, 'plan.json'), JSON.stringify(p));
  setPlan(plan);
  const k = {
    dir, data, state, envPath, port, setPlan, output: '',
    /** Run one keeper command the way a scheduled run would: with that run's own environment. */
    keeper(cmd, { proxy = RUN_A, env = {}, args = [] } = {}) {
      return new Promise(resolve => {
        const child = spawn(process.execPath, [KEEPER, cmd, '--env', envPath, '--state', state, ...args], {
          cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
          env: { PATH: process.env.PATH, HOME: dir, TZ: 'UTC', ...(proxy ? { HTTPS_PROXY: proxy } : {}), SECRET_OF_THE_RUN: 'SECRET-OF-THE-RUN', NODE_OPTIONS: '',
            WA_KEEPER_ENTRY: 'test/keeper-standin.mjs', WA_KEEPER_RESTART_SEC: '0.3', WA_KEEPER_STOP_SEC: '2', WA_KEEPER_START_WAIT_SEC: '12', ...env },
        });
        let out = '';
        child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
        child.on('close', code => { k.output += out; resolve({ code, out: out.trim() }); });
      });
    },
    runs: () => { try { return fs.readFileSync(path.join(data, 'runs.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } },
    bridgePid: () => { try { const p = Number(fs.readFileSync(path.join(data, 'bridge.pid'), 'utf8')); return alive(p) ? p : null; } catch { return null; } },
    keeperPid: () => { try { const p = JSON.parse(fs.readFileSync(path.join(state, 'keeper.lock'), 'utf8')).pid; return alive(p) ? p : null; } catch { return null; } },
    log: () => { try { return fs.readFileSync(path.join(state, 'bridge.log'), 'utf8'); } catch { return ''; } },
    async until(fn, what, ms = 10000) {
      const end = Date.now() + ms;
      for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${k.output}\n${k.log()}`); await sleep(50); }
    },
    /** Nothing that must stay private reached the output, the log or the keeper's records. */
    noLeaks() {
      const records = fs.existsSync(state) ? fs.readdirSync(state).map(f => fs.readFileSync(path.join(state, f), 'utf8')) : [];
      const written = [k.output, k.log(), ...records].join('\n');
      for (const s of SECRETS) assert.ok(!written.includes(s), `"${s}" appears in the keeper's output, log or records`);
    },
  };
  open.push(k);
  return k;
}

test('ensure starts the bridge once, in its own session, with a clean environment and this run\'s proxy address; a second ensure starts nothing', async () => {
  const k = await box();
  const dry = await k.keeper('ensure', { args: ['--dry-run'] });
  assert.deepEqual([dry.code, k.runs().length], [0, 0]);
  assert.match(dry.out, /^state=would-start; /);

  const first = await k.keeper('ensure');
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /^state=started; it was not running; connection open$/);
  const [run] = k.runs();
  assert.equal(k.runs().length, 1);
  assert.equal(run.pid, k.bridgePid());

  // What reached the bridge: its own settings, the way out, and the bare minimum of the calling run's environment.
  const allowed = k => /^WA_MCP_/.test(k) || ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'].includes(k);
  assert.deepEqual(run.env.filter(k => !allowed(k)), [], 'nothing else from the calling run or the file');
  assert.ok(run.env.includes('WA_MCP_NO_DOTENV'));
  assert.equal(run.token, TOKEN);
  assert.equal(run.proxy, RUN_A, 'this run\'s address, not the stale one in the environment file');
  assert.equal(run.cwd, ROOT);
  const mySession = fs.readFileSync('/proc/self/stat', 'utf8').split(') ')[1].split(' ')[3];
  assert.notEqual(run.session, mySession, 'not in the session of the run that called ensure');
  assert.ok(k.keeperPid() && k.keeperPid() !== run.pid);

  const second = await k.keeper('ensure', { proxy: RUN_B });
  assert.equal(second.code, 0);
  assert.match(second.out, /^state=running; for \d+ s; connection open$/);
  assert.equal(k.runs().length, 1, 'a healthy bridge is left alone, whatever address the next run holds');

  const status = await k.keeper('status');
  assert.match(status.out, /bridge: running for[\s\S]*keeper: running for[\s\S]*connection: open[\s\S]*starts in the last 10 min: 1 of at most 5/);

  assert.equal(mode(k.state), 0o700);
  for (const f of fs.readdirSync(k.state)) assert.equal(mode(path.join(k.state, f)), 0o600, f);
  assert.match(k.log(), /^\d{4}-\d\d-\d\dT[\d:.]+Z \[keeper\] started the bridge \(pid \d+\)$/m);
  assert.match(k.log(), /^\d{4}-\d\d-\d\dT[\d:.]+Z \[bridge\] read-only api up$/m, 'the bridge\'s own lines, written by the bridge itself with the time in front');
  assert.ok(run.env.includes('WA_MCP_LOG_TIME'));

  const pids = [k.keeperPid(), k.bridgePid()];
  const stop = await k.keeper('stop');
  assert.deepEqual([stop.code, stop.out], [0, 'stopped']);
  assert.deepEqual(pids.map(alive), [false, false]);
  assert.equal(fs.readFileSync(path.join(k.data, 'signals'), 'utf8'), 'SIGTERM\n', 'stopped the way the unit stops it');
  k.noLeaks();
});

test('a stop from outside is a stop: the keeper ends with the bridge and restarts nothing; the next ensure starts both with that run\'s address', async () => {
  const k = await box();
  await k.keeper('ensure');
  // The machine shutting down, or an operator: SIGTERM to the keeper.
  let pids = [k.keeperPid(), k.bridgePid()];
  process.kill(pids[0], 'SIGTERM');
  await k.until(() => !alive(pids[0]) && !alive(pids[1]), 'both to end');
  // SIGTERM to the bridge alone: it ends with status 0, which is nobody's failure.
  assert.equal((await k.keeper('ensure', { proxy: RUN_B })).code, 0);
  pids = [k.keeperPid(), k.bridgePid()];
  process.kill(pids[1], 'SIGTERM');
  await k.until(() => !alive(pids[0]) && !alive(pids[1]), 'both to end again');
  await sleep(700);                                          // longer than the restart delay
  assert.equal(k.runs().length, 2, 'no restart after either stop');
  assert.ok(!fs.existsSync(path.join(k.state, 'needs-person.json')));
  assert.deepEqual(k.runs().map(r => r.proxy), [RUN_A, RUN_B]);
  assert.equal((await k.keeper('ensure')).code, 0);
  assert.equal(k.runs().length, 3);
  // A bridge that will not stop is killed after the stop time, as the unit does, and reported.
  k.setPlan({ ignoresTerm: true });
  await k.keeper('stop');
  await k.keeper('ensure');
  const stubborn = k.bridgePid();
  assert.equal((await k.keeper('stop')).code, 0);
  assert.ok(!alive(stubborn));
  assert.match(k.log(), /did not stop within 2 s; killing it/);
  k.noLeaks();
});

test('a crash is restarted after a pause, at most so many times; then it stays down until someone has looked, or the machine has restarted', async () => {
  const k = await box({ plan: { crashAfterMs: 150 } });
  const burst = { WA_KEEPER_BURST: '3' };
  const r = await k.keeper('ensure', { env: burst });
  await k.until(() => !k.keeperPid(), 'the keeper to give up');
  assert.equal(k.runs().length, 3, 'three starts, not a loop');
  assert.match(k.log(), /the bridge ended \(status 1\)[\s\S]*restarting in 0 s[\s\S]*3 starts in 10 min\. Not started again until `keeper\.mjs clear` or a restart of the machine\./);
  assert.ok([0, 1, 78].includes(r.code), r.out);            // it was up when ensure looked, or it was not, or it had given up: all true answers

  // However often the schedule calls: a bridge that keeps falling over is not started again. Each start may be a login.
  k.setPlan({});                                             // even if it would work now
  for (let i = 0; i < 4; i++) {
    const held = await k.keeper('ensure', { env: burst });
    assert.equal(held.code, 78);
    assert.match(held.out, /^state=needs-person; stopped \d+ s ago: the bridge ended 3 times within 10 min of being started; see .*bridge\.log\. Not started\. .*node deploy\/keeper\.mjs clear$/);
  }
  assert.equal(k.runs().length, 3);
  // A restarted machine gets a new try, but not inside the window of the starts already made.
  const hold = path.join(k.state, 'needs-person.json');
  fs.writeFileSync(hold, JSON.stringify({ ...JSON.parse(fs.readFileSync(hold, 'utf8')), boot: 'another-boot' }));
  const soon = await k.keeper('ensure', { env: burst });
  assert.equal(soon.code, 75);
  assert.match(soon.out, /^state=held; 3 starts in the last 10 min; not starting again yet$/);
  assert.equal(k.runs().length, 3);
  const later = await k.keeper('ensure', { env: { ...burst, WA_KEEPER_BURST_WINDOW_SEC: '1' } });
  assert.equal(later.code, 0, later.out);
  assert.equal(k.runs().length, 4);
  await k.keeper('stop');

  // Cleared by a person: starts at once, and the count begins again.
  k.setPlan({ crashAfterMs: 150 });
  await k.keeper('ensure', { env: burst });
  await k.until(() => fs.existsSync(hold), 'the hold');
  await k.until(() => !k.keeperPid(), 'the keeper to end');
  const before = k.runs().length;
  k.setPlan({});
  assert.match((await k.keeper('clear')).out, /^cleared: the bridge ended 3 times/);
  assert.equal((await k.keeper('ensure', { env: burst })).code, 0);
  assert.equal(k.runs().length, before + 1);
  // A clock that was set back does not make old starts count for ever, and a record that is not a list is no list.
  await k.keeper('stop');
  fs.writeFileSync(path.join(k.state, 'starts.json'), JSON.stringify(Array(5).fill(Math.floor(Date.now() / 1000) + 86400)));
  assert.equal((await k.keeper('ensure')).code, 0);
  await k.keeper('stop');
  fs.writeFileSync(path.join(k.state, 'starts.json'), '{"not":"a list"}');
  assert.equal((await k.keeper('ensure')).code, 0);
  k.noLeaks();
});

test('exit status 78: said once with the bridge\'s reason, not started again by any ensure until it is cleared or the machine has restarted', async () => {
  const k = await box({ plan: { exit: 78, reason: `the message database failed its integrity check in ${'DATA'}` } });
  const first = await k.keeper('ensure');
  assert.equal(first.code, 78);
  assert.match(first.out, /^state=needs-person; the message database failed its integrity check/);
  assert.equal(k.runs().length, 1);
  assert.ok(!k.keeperPid(), 'the keeper does not stay to try again');
  k.setPlan({});                                             // even if it would work now
  for (let i = 0; i < 3; i++) {
    const again = await k.keeper('ensure');
    assert.equal(again.code, 78);
    assert.match(again.out, /^state=needs-person; stopped \d+ s ago: the message database failed its integrity check in DATA Not started\. .*node deploy\/keeper\.mjs clear$/);
  }
  assert.equal(k.runs().length, 1, 'never started again');
  assert.match((await k.keeper('status')).out, /stopped at \d{4}-.*integrity check.*Held until: node deploy\/keeper\.mjs clear/);

  const cleared = await k.keeper('clear');
  assert.match(cleared.out, /^cleared: the message database failed/);
  assert.equal((await k.keeper('clear')).out, 'nothing to clear');
  assert.equal((await k.keeper('ensure')).code, 0);
  assert.equal(k.runs().length, 2);
  await k.keeper('stop');

  // A restarted machine: the hold was for the boot it happened in. One new try, which contacts nobody if the cause is still there.
  k.setPlan({ exit: 78, reason: 'This device is not linked.' });
  assert.equal((await k.keeper('ensure')).code, 78);
  const note = JSON.parse(fs.readFileSync(path.join(k.state, 'needs-person.json'), 'utf8'));
  fs.writeFileSync(path.join(k.state, 'needs-person.json'), JSON.stringify({ ...note, boot: 'another-boot' }));
  k.setPlan({});
  assert.equal((await k.keeper('ensure')).code, 0);
  assert.equal(k.runs().length, 4);
  await k.keeper('stop');
  // A record of the hold that cannot be read holds as well; clearing it is the same step.
  fs.writeFileSync(path.join(k.state, 'needs-person.json'), 'not a record');
  const unread = await k.keeper('ensure');
  assert.equal(unread.code, 78);
  assert.match(unread.out, /the record of a stop that needs a person could not be read/);
  assert.equal(k.runs().length, 4);
  assert.match((await k.keeper('clear')).out, /^cleared: /);
  assert.equal((await k.keeper('ensure')).code, 0);
  k.noLeaks();
});

test('a login WhatsApp refused: ensure reads the bridge\'s own note and does not start anything, on this boot or the next, until it is acknowledged', async () => {
  const k = await box();
  const note = path.join(k.data, 'refused.json');
  fs.writeFileSync(note, JSON.stringify({ code: 403, at: '2026-12-19T10:00:00.000Z', reason: 'WhatsApp refused this account (403 forbidden). Check the account on the phone before trying again.', setting: '' }));
  for (let i = 0; i < 3; i++) {
    const r = await k.keeper('ensure');
    assert.equal(r.code, 78);
    assert.match(r.out, /^state=needs-person; WhatsApp refused the last login \(status 403, 2026-12-19T10:00:00\.000Z: .*WhatsApp was not contacted.*node deploy\/keeper\.mjs acknowledge$/);
  }
  assert.equal(k.runs().length, 0, 'not one start');
  assert.ok(!fs.existsSync(path.join(k.state, 'needs-person.json')), 'held by the bridge\'s note, which outlives the machine; the keeper adds none');
  assert.match((await k.keeper('clear')).out, /keeper\.mjs acknowledge/, '`clear` is for the keeper\'s own holds, not for what WhatsApp decided');
  assert.ok(fs.existsSync(note));
  assert.match((await k.keeper('ensure', { args: ['--dry-run'] })).out, /^state=needs-person/);

  // The refusal arriving while the keeper is watching: one hold, the bridge's. Acknowledging is the only step.
  const live = await box({ plan: { exit: 78, refusedWith: 440, reason: 'Another client is using these credentials (440 connection replaced). Only one bridge may run.' } });
  const hit = await live.keeper('ensure');
  assert.equal(hit.code, 78);
  assert.match(hit.out, /^state=needs-person; WhatsApp refused the login \(status 440, .*node deploy\/keeper\.mjs acknowledge$/);
  assert.ok(!fs.existsSync(path.join(live.state, 'needs-person.json')));
  assert.match(live.log(), /status 78: WhatsApp refused the login\. Not started again until `keeper\.mjs acknowledge`\./);
  assert.equal((await live.keeper('ensure')).code, 78);
  assert.equal(live.runs().length, 1);
  // A person has looked. The keeper's own command needs nothing but the environment file: no token in the shell, no proxy, no network.
  const ack = await live.keeper('acknowledge', { proxy: null, env: { WA_KEEPER_ENTRY: '' } });
  assert.equal(ack.code, 0, ack.out);
  assert.match(ack.out, /^acknowledged \(status 440, .*The next ensure starts the bridge\.$/);
  assert.ok(!fs.existsSync(path.join(live.data, 'refused.json')));
  assert.match((await live.keeper('acknowledge')).out, /^nothing to acknowledge: no refused login is on record in /);
  live.setPlan({});
  assert.equal((await live.keeper('ensure')).code, 0, 'no second thing to clear');
  assert.equal(live.runs().length, 2);
  live.noLeaks();

  // Unreadable: still held.
  fs.writeFileSync(note, 'not json');
  assert.equal((await k.keeper('ensure')).code, 78);
  // A rejected client version whose setting has been changed since is the one case the bridge takes up again by itself.
  fs.writeFileSync(note, JSON.stringify({ code: 405, at: '2026-12-19T10:00:00.000Z', reason: 'rejected', setting: '' }));
  assert.equal((await k.keeper('ensure')).code, 78, 'the setting is what it was: still held');
  assert.equal(k.runs().length, 0);
  const changed = await box({ envFile: { WA_MCP_WA_VERSION: '2.3000.2' } });
  fs.writeFileSync(path.join(changed.data, 'refused.json'), JSON.stringify({ code: 405, at: '2026-12-19T10:00:00.000Z', reason: 'rejected', setting: '' }));
  assert.equal((await changed.keeper('ensure')).code, 0);
  assert.equal(changed.runs().length, 1);
  // A rejected version whose replacement had not been found yet is the bridge's to take up: it asks for the version before
  // any login (daemon.test.js). The keeper starts it, and puts no hold of its own in the way.
  fs.writeFileSync(note, JSON.stringify({ code: 405, at: '2026-12-19T10:00:00.000Z', reason: 'rejected', setting: '', version: '2.3000.1', pending: true }));
  assert.equal((await k.keeper('ensure')).code, 0);
  assert.equal(k.runs().length, 1);
  await k.keeper('stop');
  // Acknowledged (the note is gone): it starts.
  fs.writeFileSync(note, JSON.stringify({ code: 403, at: '2026-12-19T10:00:00.000Z', reason: 'refused', setting: '' }));
  assert.equal((await k.keeper('ensure')).code, 78);
  assert.equal((await k.keeper('acknowledge')).code, 0);
  assert.equal((await k.keeper('ensure')).code, 0);
  assert.equal(k.runs().length, 2);
  k.noLeaks(); changed.noLeaks();
});

test('the proxy refusing the bridge\'s credentials (407): replaced only when this run holds different ones, only if the keeper started it, and not twice in a row', async () => {
  const k = await box();
  await k.keeper('ensure', { proxy: RUN_A });
  const original = k.bridgePid();
  // What the bridge's status says after the proxy answered 407 to a request for a tunnel (daemon.test.js shows the bridge saying it).
  fs.writeFileSync(path.join(k.data, 'proxy_error'), 'HTTP 407');

  const same = await k.keeper('ensure', { proxy: RUN_A });
  assert.match(same.out, /^state=running; for \d+ s; connection open; the proxy last answered HTTP 407$/);
  const none = await k.keeper('ensure', { proxy: null });
  assert.match(none.out, /^state=running; /, 'a run with no address of its own has nothing better: the file\'s is the one known to be stale');
  const dry = await k.keeper('ensure', { proxy: RUN_B, args: ['--dry-run'] });
  assert.match(dry.out, /^state=would-replace; the proxy no longer accepts its credentials and this run holds different ones \(dry run/);
  // Any other answer of the proxy is not a reason: only credentials are something another run can have better ones of.
  fs.writeFileSync(path.join(k.data, 'proxy_error'), 'HTTP 403');
  assert.match((await k.keeper('ensure', { proxy: RUN_B })).out, /^state=running; .*the proxy last answered HTTP 403$/);
  fs.writeFileSync(path.join(k.data, 'proxy_error'), 'HTTP 407');
  // Too many starts already: the running bridge is not stopped for a start that would then be held back.
  const starts = path.join(k.state, 'starts.json'), was = fs.readFileSync(starts, 'utf8');
  fs.writeFileSync(starts, JSON.stringify(Array(5).fill(Math.floor(Date.now() / 1000) - 5)));
  const full = await k.keeper('ensure', { proxy: RUN_B });
  assert.equal(full.code, 75);
  assert.match(full.out, /^state=held; the proxy no longer accepts its credentials.*it is left running for now$/);
  fs.writeFileSync(starts, was);
  assert.equal(k.bridgePid(), original, 'none of those touched it');
  assert.equal(k.runs().length, 1);
  assert.ok(!fs.existsSync(path.join(k.data, 'signals')));

  const replaced = await k.keeper('ensure', { proxy: RUN_B });
  assert.equal(replaced.code, 0, replaced.out);
  assert.match(replaced.out, /^state=replaced; replaced: the proxy no longer accepts its credentials/);
  assert.ok(!alive(original));
  assert.deepEqual(k.runs().map(r => r.proxy), [RUN_A, RUN_B]);
  assert.equal(fs.readFileSync(path.join(k.data, 'signals'), 'utf8'), 'SIGTERM\n', 'the old one was stopped cleanly, before the new one started');

  // Still 407 with the next run's address as well: something else is wrong. Not a restart per run.
  const again = await k.keeper('ensure', { proxy: RUN_A });
  assert.match(again.out, /^state=running; .*replaced less than 20 min ago, so not again yet$/);
  assert.equal(k.runs().length, 2);
  await k.keeper('stop');

  // A bridge somebody started another way is never stopped by ensure, 407 or not. It says what to do instead.
  const byHand = spawn(process.execPath, [path.join(ROOT, 'test/keeper-standin.mjs')], { cwd: ROOT, stdio: 'ignore',
    env: { PATH: process.env.PATH, WA_MCP_TOKEN: TOKEN, WA_MCP_DATA: k.data, WA_MCP_PORT: String(k.port), HTTPS_PROXY: RUN_A } });
  await k.until(() => k.bridgePid(), 'the hand-started one to be up');
  fs.rmSync(path.join(k.state, 'notes.json'));
  const foreign = await k.keeper('ensure', { proxy: RUN_B });
  assert.equal(foreign.code, 1);
  assert.match(foreign.out, /^state=failed; the proxy no longer accepts its credentials.*was not started by the keeper and is left alone\. To hand it over: node deploy\/keeper\.mjs stop, then ensure$/);
  assert.equal(k.bridgePid(), byHand.pid);
  byHand.kill('SIGTERM');
  await k.until(() => !k.bridgePid(), 'it to end');

  // Without WA_MCP_PROXY=1 the bridge dials directly, and is not handed a proxy address it has no use for.
  const direct = await box({ envFile: { WA_MCP_PROXY: null } });
  assert.equal((await direct.keeper('ensure', { proxy: RUN_A })).code, 0);
  assert.equal(direct.runs()[0].proxy, null);
  assert.ok(!direct.runs()[0].env.some(v => /proxy/i.test(v)));
  k.noLeaks(); direct.noLeaks();
});

test('what ensure refuses to work with, and what it leaves alone', async () => {
  // An environment file others can read holds a token others can read.
  const loose = await box({ fileMode: 0o644 });
  const r = await loose.keeper('ensure');
  assert.equal(r.code, 1);
  assert.match(r.out, /^state=failed; the environment file .* can be read by other users; it holds the token: chmod 600$/);
  assert.equal(loose.runs().length, 0);
  fs.rmSync(loose.envPath);
  assert.match((await loose.keeper('ensure')).out, /^state=failed; the environment file .* does not exist$/);

  // A bridge somebody started another way is not a second keeper's business, and never a reason for a second bridge.
  const k = await box();
  const byHand = spawn(process.execPath, [path.join(ROOT, 'test/keeper-standin.mjs')], { cwd: ROOT, stdio: 'ignore',
    env: { PATH: process.env.PATH, WA_MCP_TOKEN: TOKEN, WA_MCP_DATA: k.data, WA_MCP_PORT: String(k.port), HTTPS_PROXY: RUN_A } });
  await k.until(() => k.bridgePid(), 'the hand-started one to be up');
  const seen = await k.keeper('ensure', { proxy: RUN_B });
  assert.match(seen.out, /^state=running; .*not under the keeper \(started another way\): it is left alone until it ends$/);
  assert.equal(k.runs().length, 1);
  byHand.kill('SIGTERM');
  await k.until(() => !k.bridgePid(), 'it to end');

  // Runs calling ensure at the same moment: one of them starts the one bridge, the others stand back.
  const crowd = await Promise.all(Array.from({ length: 6 }, () => k.keeper('ensure')));
  assert.deepEqual(crowd.map(c => c.code).sort(), [0, 75, 75, 75, 75, 75], crowd.map(c => c.out).join(' | '));
  assert.equal(k.runs().length, 2);
  assert.ok(!fs.existsSync(path.join(k.state, 'needs-person.json')), 'and nobody was told that a person is needed');
  // A lock left behind by an ensure that was killed, or by an earlier boot, is no obstacle; and again only one gets through.
  await k.keeper('stop');
  // ... nor is one whose process number has since been given to another program: this test, here, which did not start when the lock says.
  for (const left of [{ pid: 999999, started: '1', boot: BOOT, since: 1 }, { pid: process.pid, started: startedAt(process.pid), boot: 'an-earlier-boot', since: 1 },
    { pid: process.pid, started: '1', boot: BOOT, since: 1 }, { pid: process.pid, boot: BOOT, since: 1 }, 'not a record']) {
    fs.writeFileSync(path.join(k.state, 'ensure.lock'), typeof left === 'string' ? left : JSON.stringify(left));
    fs.rmSync(path.join(k.state, 'starts.json'), { force: true });     // this many starts in a row would otherwise, rightly, be held back
    const before = k.runs().length;
    const again = await Promise.all(Array.from({ length: 4 }, () => k.keeper('ensure')));
    assert.deepEqual(again.map(c => c.code).sort(), [0, 75, 75, 75], again.map(c => c.out).join(' | '));
    assert.equal(k.runs().length, before + 1);
    await k.keeper('stop');
  }
  // The same for the keeper's own lock: a stale one that names a living stranger does not stop a keeper from starting,
  // and one that names the keeper now running is not taken for an ensure at work.
  fs.rmSync(path.join(k.state, 'starts.json'), { force: true });
  fs.writeFileSync(path.join(k.state, 'keeper.lock'), JSON.stringify({ pid: process.pid, started: '1', boot: BOOT, since: 1 }));
  assert.equal((await k.keeper('ensure')).code, 0);
  const keeperNow = k.keeperPid();
  assert.ok(keeperNow && keeperNow !== process.pid);
  fs.writeFileSync(path.join(k.state, 'ensure.lock'), JSON.stringify({ pid: keeperNow, started: '1', boot: BOOT, since: 1 }));
  assert.match((await k.keeper('ensure')).out, /^state=running; /);
  // A lock that does name a living ensure is respected.
  fs.writeFileSync(path.join(k.state, 'ensure.lock'), JSON.stringify({ pid: process.pid, started: startedAt(process.pid), boot: BOOT, since: 1 }));
  const busy = await k.keeper('ensure');
  assert.deepEqual([busy.code, busy.out], [75, 'state=held; another ensure is at work']);
  fs.rmSync(path.join(k.state, 'ensure.lock'));
  await k.keeper('stop');
  assert.deepEqual(fs.readdirSync(k.state).filter(f => f.endsWith('.lock')), [], 'no lock or scrap of one left lying about');
  assert.match((await k.keeper('bogus')).out, /^usage: /);
  k.noLeaks(); loose.noLeaks();
});

test('the environment file is read strictly: a line that is not NAME=value stops ensure instead of being dropped, and nothing of the line is shown', async () => {
  // Windows line endings: every line counts, the blocklist included.
  const crlf = await box({ envFile: { WA_MCP_BLOCKLIST: 'family' }, write: lines => ['# settings', '', ...lines, 'export WA_MCP_LOG=warn', 'WA_MCP_MEDIA_MAX_MB="5"'].join('\r\n') + '\r\n' });
  assert.equal((await crlf.keeper('ensure')).code, 0);
  const given = crlf.runs()[0];
  for (const name of ['WA_MCP_BLOCKLIST', 'WA_MCP_TOKEN', 'WA_MCP_PORT', 'WA_MCP_LOG', 'WA_MCP_MEDIA_MAX_MB']) assert.ok(given.env.includes(name), name);
  assert.equal(given.token, TOKEN, 'and no carriage return at the end of a value');

  for (const [bad, said] of [
    ['WA_MCP_BLOCKLIST = family-SECRET-OF-THE-RUN', /^state=failed; line 9 of the environment file .* is not NAME=value; nothing was started$/],
    ['just some words SECRET-OF-THE-RUN', /^state=failed; line 9 of the environment file .* is not NAME=value; nothing was started$/],
    ['WA_MCP_LOG=warn\u0000SECRET-OF-THE-RUN', /^state=failed; WA_MCP_LOG in the environment file .* contains a control character; nothing was started$/],
  ]) {
    const k = await box({ write: lines => [...lines, '', '# a comment', bad].join('\n') + '\n' });
    const r = await k.keeper('ensure');
    assert.equal(r.code, 1, bad);
    assert.match(r.out, said);
    assert.equal(k.runs().length, 0, 'not started with part of its settings');
    assert.equal((await k.keeper('status')).code, 0);
    k.noLeaks();
  }

  // A data directory given relative to the checkout means the same place wherever ensure is called from.
  const rel = await box();
  fs.writeFileSync(rel.envPath, fs.readFileSync(rel.envPath, 'utf8').replace(`WA_MCP_DATA=${rel.data}`, `WA_MCP_DATA=${path.relative(ROOT, rel.data)}`));
  const started = await rel.keeper('ensure');
  assert.equal(started.code, 0, started.out);
  const relStatus = (await rel.keeper('status')).out;
  assert.match(relStatus, /bridge: running for[\s\S]*keeper: running for/);
  assert.ok(relStatus.includes('data directory: ~/data\n'), 'status names the directory it looks in, resolved (the home directory here is the test\'s own)');
  fs.writeFileSync(path.join(rel.data, 'refused.json'), JSON.stringify({ code: 403, at: '2026-12-19T10:00:00.000Z', reason: 'refused', setting: '' }));
  await rel.keeper('stop');
  assert.equal((await rel.keeper('ensure')).code, 78, 'the note in that directory is the one it reads');
  crlf.noLeaks(); rel.noLeaks();
});

test('the bridge does not depend on its keeper: with the keeper killed it keeps running and keeps writing its log, and ensure starts no second one', async () => {
  const k = await box();
  await k.keeper('ensure');
  const [keeper, bridge] = [k.keeperPid(), k.bridgePid()];
  process.kill(keeper, 'SIGKILL');
  await k.until(() => !alive(keeper), 'the keeper to be gone');
  process.kill(bridge, 'SIGUSR2');                           // makes the stand-in write a status line, as the bridge does all day
  await k.until(() => /\[bridge\] still here/.test(k.log()), 'the line in the log');
  await sleep(300);
  assert.ok(alive(bridge), 'writing a line with nobody listening did not end it');
  const seen = await k.keeper('ensure');
  assert.match(seen.out, /^state=running; .*not under the keeper \(started another way\): it is left alone until it ends$/);
  assert.equal(k.runs().length, 1);
  // When it ends, the next ensure starts both again.
  process.kill(bridge, 'SIGTERM');
  await k.until(() => !alive(bridge), 'the bridge to end');
  assert.equal((await k.keeper('ensure')).code, 0);
  assert.equal(k.runs().length, 2);
  assert.ok(k.keeperPid());
  k.noLeaks();
});

test('the real bridge under the keeper: a start that cannot work is exit status 78 in the bridge\'s own words, before it touches disk or network', async () => {
  // No stand-in here. The token is too short, which the bridge checks before anything else (daemon.test.js), so this start
  // opens no database and no connection. It shows the keeper starting src/bridge.js itself and reading its real stop line.
  const k = await box({ envFile: { WA_MCP_TOKEN: 'short' } });
  const r = await k.keeper('ensure', { env: { WA_KEEPER_ENTRY: '' } });
  assert.equal(r.code, 78, r.out);
  assert.match(r.out, /^state=needs-person; .*WA_MCP_TOKEN/);
  assert.match(k.log(), /\[keeper\] started the bridge[\s\S]*\[bridge\] stopping: .*WA_MCP_TOKEN[\s\S]*the bridge ended \(status 78\)/);
  assert.deepEqual(fs.readdirSync(k.data), ['plan.json'], 'the bridge created nothing');
  assert.ok(!k.keeperPid());
  assert.equal((await k.keeper('ensure', { env: { WA_KEEPER_ENTRY: '' } })).code, 78, 'and it is not started again');
  assert.equal((k.log().match(/started the bridge/g) || []).length, 1);
});
