#!/usr/bin/env node
/**
 * Keeps the bridge running on a machine that has no service manager it can
 * use: a virtual machine or container where the only thing that runs on a
 * schedule is somebody else's job runner, and where the way out is a proxy
 * address handed to each run. Where systemd works, use
 * deploy/whatsapp-bridge.service instead; this file follows the same rules.
 *
 *   node deploy/keeper.mjs ensure [--dry-run]   make sure the bridge is running; safe to call as often as you like
 *   node deploy/keeper.mjs status               what is running, since when, and what is on record
 *   node deploy/keeper.mjs stop                 stop the bridge and its keeper
 *   node deploy/keeper.mjs acknowledge          after a person has looked at a login WhatsApp refused: allow a start again
 *   node deploy/keeper.mjs clear                after a person has dealt with any other stop that needs one: the same
 *   (all take --env FILE; default ~/.config/whatsapp-bridge/env, or WA_BRIDGE_ENV)
 *
 * `ensure` is the whole interface for a scheduled job. It prints one line that begins with state=, and exits with
 *    0  running (already, started now, or replaced now)
 *   78  a person needs to look; nothing was started
 *   75  held back: too many starts in a short time, or another ensure is at work; try again later
 *    1  could not start; the line says why
 *
 * The rules, the same as the unit's:
 *   - A login WhatsApp refused is never repeated. The bridge notes the refusal in its data directory and declines
 *     to start while the note is there (src/refusal.js); `ensure` reads the same note and does not even try. That
 *     holds across a restart or a rebuild of the machine, and ends with `acknowledge`.
 *   - After any other exit with status 78 (no token, not linked, damaged data, a second copy): not started again
 *     until `clear`, or until the machine has been restarted. Such a start contacts nobody: those checks come
 *     before the network.
 *   - After any other failure: one restart after 60 seconds. After 5 starts in 10 minutes: not started again
 *     until `clear`, or until the machine has been restarted. A bridge that keeps falling over is not something
 *     to keep logging in with.
 *   - A stop from outside (SIGTERM, SIGINT) is a stop. The keeper ends with the bridge; the next `ensure` starts both.
 *   - One bridge at a time. A second one would take over the WhatsApp session of the first.
 *
 * The proxy. On such machines the proxy address carries credentials issued to one run. It reaches the bridge the
 * only way it does today: in the environment of the process that `ensure` starts. This program never writes it
 * to disk, to the log or to its output, and never takes it from the environment file when the calling run has
 * one of its own, so a stale address in that file does no harm (and is better deleted). A running bridge is
 * replaced (stop, then start) in one case only: it was started by this keeper, its status says the proxy last
 * answered HTTP 407 (proxy_error), and the calling run holds a different address. At most once in 20 minutes.
 *
 * What the bridge is started with: the WA_MCP_* settings of the environment file, the proxy address as above (only
 * with WA_MCP_PROXY=1), and PATH, HOME, LANG, LC_ALL, TZ, TMPDIR. Nothing else from the calling run's environment
 * reaches it. The environment file is read strictly, NAME=value per line: a line that is anything else stops
 * `ensure` with its number, because a setting dropped in silence can be the blocklist.
 *
 * The bridge writes its status lines straight into the log file, with the time in front. It does not depend on
 * this program to be heard, or to stay alive.
 *
 * What this program never does: open a network connection (the status question goes to the bridge on 127.0.0.1,
 * signed, through src/status.js), read the database or the session keys, or print the token, a proxy address or
 * the account's identity.
 *
 * Its own records and the log are in ~/.local/state/whatsapp-bridge (0700), or WA_BRIDGE_STATE.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readRefusal, clearRefusal, stillHolds, awaitsLookup, describeRefusal } from '../src/refusal.js';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const argv = process.argv.slice(2);
const option = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const COMMAND = argv[0];
const DRY_RUN = argv.includes('--dry-run');
const ENV_FILE = path.resolve(option('--env') || process.env.WA_BRIDGE_ENV || path.join(os.homedir(), '.config', 'whatsapp-bridge', 'env'));

const EXIT_NEEDS_PERSON = 78, EXIT_HELD = 75;
const PROXY_VARIABLES = ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
const PASSED_ON = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR'];
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const now = () => Math.floor(Date.now() / 1000);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const out = line => process.stdout.write(`${line}\n`);
const span = s => (s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);
/** A line that is safe to show: no control characters, the home directory written as ~, and not long. */
const plain = s => String(s ?? '').split(os.homedir()).join('~').replace(/[^\x20-\x7e]/g, ' ').slice(0, 200).trim();

/* ---- the environment file ---- */

function readEnvFile() {
  let st;
  try { st = fs.statSync(ENV_FILE); } catch { return { error: `the environment file ${plain(ENV_FILE)} does not exist` }; }
  if (!st.isFile()) return { error: `${plain(ENV_FILE)} is not a file` };
  if (st.mode & 0o077) return { error: `the environment file ${plain(ENV_FILE)} can be read by other users; it holds the token: chmod 600` };
  const vars = {};
  let text;
  try { text = fs.readFileSync(ENV_FILE, 'utf8'); } catch { return { error: `the environment file ${plain(ENV_FILE)} could not be read` }; }
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    // Strict, and said with the line's number only: what the line holds may be the token.
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) return { error: `line ${i + 1} of the environment file ${plain(ENV_FILE)} is not NAME=value; nothing was started` };
    const value = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
    if (/[\x00-\x1f\x7f]/.test(value)) return { error: `${m[1]} in the environment file ${plain(ENV_FILE)} contains a control character; nothing was started` };
    vars[m[1]] = value;
  }
  return { vars };
}

const loaded = readEnvFile();
const fileVars = loaded.vars || {};
const setting = (name, fallback) => {
  const raw = process.env[name] ?? fileVars[name];
  const n = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
};
const STATE = path.resolve(option('--state') || process.env.WA_BRIDGE_STATE || fileVars.WA_BRIDGE_STATE || path.join(os.homedir(), '.local', 'state', 'whatsapp-bridge'));
// Relative to the checkout, like the bridge itself, which is started there: never relative to wherever this was called from.
const DATA = fileVars.WA_MCP_DATA ? path.resolve(ROOT, fileVars.WA_MCP_DATA) : path.join(ROOT, 'data');
// The unit's numbers. The WA_KEEPER_* names exist so that the tests do not have to wait a minute per restart.
const RESTART_S = setting('WA_KEEPER_RESTART_SEC', 60);
const BURST = setting('WA_KEEPER_BURST', 5);
const BURST_WINDOW_S = setting('WA_KEEPER_BURST_WINDOW_SEC', 600);
const STOP_S = setting('WA_KEEPER_STOP_SEC', 20);
const START_WAIT_S = setting('WA_KEEPER_START_WAIT_SEC', 90);
const RENEW_GAP_S = setting('WA_KEEPER_RENEW_GAP_SEC', 20 * 60);
// The program to keep running. Anything but the bridge is for the tests, and has to be inside this checkout.
const ENTRY = path.resolve(ROOT, process.env.WA_KEEPER_ENTRY || 'src/bridge.js');
if (ENTRY !== path.join(ROOT, 'src', 'bridge.js') && !ENTRY.startsWith(path.join(ROOT, 'test') + path.sep)) {
  out('WA_KEEPER_ENTRY must be a file under test/ of this checkout'); process.exit(1);
}

/* ---- records: all in STATE, none of them secret ---- */

const at = name => path.join(STATE, name);
function ensureState() { fs.mkdirSync(STATE, { recursive: true, mode: 0o700 }); fs.chmodSync(STATE, 0o700); }
function readJson(name, fallback = null) { try { return JSON.parse(fs.readFileSync(at(name), 'utf8')); } catch { return fallback; } }
function writeJson(name, value) {
  ensureState();
  const tmp = at(`.${name}.${process.pid}`);
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, at(name));
}
const LOG = () => at('bridge.log');
/** This program's own lines. The bridge writes its lines into the same file itself. */
function log(line) {
  try { ensureState(); fs.appendFileSync(LOG(), `${new Date().toISOString()} [keeper] ${line}\n`, { mode: 0o600 }); }
  catch { /* a full disk must not stop the keeper */ }
}
/** Only between two runs of the bridge: while it runs, the bridge holds the file open. */
function rotateLog() { try { if (fs.statSync(LOG()).size > LOG_MAX_BYTES) fs.renameSync(LOG(), at('bridge.log.1')); } catch { /* no log yet */ } }
/** The bridge's last "stopping: ..." line among what was written to the log from byte `from` on. */
function lastStopSince(from) {
  try {
    const fd = fs.openSync(LOG(), 'r');
    try {
      const size = fs.fstatSync(fd).size, start = Math.max(from, size - 64 * 1024);
      const buf = Buffer.alloc(Math.max(0, size - start));
      fs.readSync(fd, buf, 0, buf.length, start);
      const found = buf.toString('utf8').split('\n').map(l => /\[bridge\] stopping: (.*)$/.exec(l)?.[1]).filter(Boolean);
      return found.length ? found.at(-1) : null;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}
// Without it the holds and locks would compare '' with '' all the same; the word only makes the records readable.
const bootId = () => { try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || 'unknown'; } catch { return 'unknown'; } };

/**
 * A stop that needs a person and that nobody has cleared: status 78, or too many starts in a short time. It holds
 * for this boot; a restarted machine gets one new try. A record that cannot be read holds too.
 */
function hold() {
  let text;
  try { text = fs.readFileSync(at('needs-person.json'), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; }
  let rec = null;
  try { rec = JSON.parse(text); } catch { /* handled below */ }
  if (!rec || typeof rec !== 'object' || typeof rec.reason !== 'string') return { at: now(), boot: bootId(), reason: 'the record of a stop that needs a person could not be read.' };
  if (rec.boot !== bootId()) { fs.rmSync(at('needs-person.json'), { force: true }); return null; }
  return { at: Number(rec.at) || now(), boot: rec.boot, reason: plain(rec.reason) };
}
function setHold(reason) {
  try { writeJson('needs-person.json', { at: now(), boot: bootId(), reason: plain(reason) }); return true; }
  catch { log('the stop could not be put on record; the next ensure will try a start'); return false; }
}
/**
 * The bridge's own note of a login WhatsApp refused, if it holds a start back. Read here so that `ensure` does not
 * even try. A rejected client version whose replacement is still to be looked up does not: the bridge starts, and
 * asks for the version before any login (src/refusal.js).
 */
function refusedLogin() {
  const r = readRefusal(path.join(DATA, 'refused.json'));
  return r && stillHolds(r, { setting: (fileVars.WA_MCP_WA_VERSION || '').trim() }) && !awaitsLookup(r) ? r : null;
}

/** Starts in the last BURST_WINDOW_S seconds, oldest first. A time in the future (the clock was set back) does not count. */
function recentStarts() {
  const all = readJson('starts.json', []);
  return (Array.isArray(all) ? all : []).filter(t => Number.isFinite(t) && now() - t >= 0 && now() - t < BURST_WINDOW_S);
}
function noteStart() { writeJson('starts.json', [...recentStarts(), now()]); }

/**
 * Take the lock `name` for this process. Returns null when it is ours, otherwise the pid that holds it.
 * The lock file is linked into place complete, so nobody ever reads a lock without its owner in it. A lock names
 * its holder by process id and by the moment that process started, so a number that has since been given to
 * another program does not keep the lock alive. One left behind is moved aside before it is judged, so that of
 * several callers only one can remove it.
 */
function takeLock(name) {
  ensureState();
  const file = at(`${name}.lock`), mine = at(`.${name}.${process.pid}.lock`);
  for (let attempt = 0; attempt < 5; attempt++) {
    fs.writeFileSync(mine, JSON.stringify({ pid: process.pid, started: startOf(process.pid), boot: bootId(), since: now() }), { mode: 0o600 });
    try { fs.linkSync(mine, file); fs.rmSync(mine, { force: true }); return null; }
    catch (e) { fs.rmSync(mine, { force: true }); if (e.code !== 'EEXIST') throw e; }
    const holder = lockHolder(name);
    if (holder) return holder;
    const aside = at(`.${name}.stale.${process.pid}.lock`);
    try { fs.renameSync(file, aside); } catch { continue; }          // somebody else has just dealt with it
    let rec = null;
    try { rec = JSON.parse(fs.readFileSync(aside, 'utf8')); } catch { /* not a record: stale */ }
    if (holds(rec)) {
      // It was taken by a live process between the look and the move. Put it back; that process holds it.
      try { fs.linkSync(aside, file); } catch { /* a third caller got in; the bridge's own lock is the last word */ }
      fs.rmSync(aside, { force: true });
      return rec.pid;
    }
    fs.rmSync(aside, { force: true });
  }
  return -1;                                                         // not ours, and not worth fighting over
}
/** Whether the process a lock record names is still that process. */
function holds(rec) {
  return !!rec && rec.boot === bootId() && Number.isInteger(rec.pid) && running(rec.pid) && !!rec.started && startOf(rec.pid) === rec.started;
}
/** The live process that holds the lock `name`, or null. */
function lockHolder(name) {
  const rec = readJson(`${name}.lock`);
  return holds(rec) ? rec.pid : null;
}
function releaseLock(name) { if (readJson(`${name}.lock`)?.pid === process.pid) fs.rmSync(at(`${name}.lock`), { force: true }); }

/* ---- processes ---- */

function cmdline(pid) { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); } catch { return null; } }
function running(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return !['Z', 'X'].includes(stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3));
  } catch { return false; }
}
/** When the process started, in the kernel's own units since boot: with the pid, that names one process and no other. */
function startOf(pid) {
  try { const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null; }
  catch { return null; }
}
function ageOf(pid) {
  try {
    const ticks = Number(startOf(pid));
    if (!Number.isFinite(ticks)) return null;
    const hz = Number(spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).stdout) || 100;
    return Math.max(0, Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]) - ticks / hz);
  } catch { return null; }
}
/** The bridge that holds the data directory, if one is running. */
function bridgePid() {
  let pid;
  try { pid = Number(fs.readFileSync(path.join(DATA, 'bridge.pid'), 'utf8').trim()); } catch { return null; }
  return running(pid) && (cmdline(pid) || []).some(a => a.endsWith(path.basename(ENTRY))) ? pid : null;
}
/** The keeper that is running, if one is: only `run` ever takes that lock. */
const keeperPid = () => lockHolder('keeper');

/* ---- the proxy address: compared, never shown or stored ---- */

function proxyOf(env) {
  const name = PROXY_VARIABLES.find(v => typeof env?.[v] === 'string' && env[v].trim());
  // Compared inside this process only. Nothing derived from the address leaves it.
  return name ? crypto.createHash('sha256').update(env[name].trim()).digest('hex') : null;
}
function environOf(pid) {
  try {
    const env = {};
    for (const pair of fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) { const i = pair.indexOf('='); if (i > 0) env[pair.slice(0, i)] = pair.slice(i + 1); }
    return env;
  } catch { return null; }
}
/** The proxy variables to hand on: this run's own if it has any, otherwise the environment file's. None unless the bridge is told to use a proxy. */
function proxyVars() {
  if ((fileVars.WA_MCP_PROXY || '').trim() !== '1') return {};
  const source = PROXY_VARIABLES.some(v => (process.env[v] || '').trim()) ? process.env : fileVars;
  return Object.fromEntries(PROXY_VARIABLES.filter(v => (source[v] || '').trim()).map(v => [v, source[v]]));
}
const basics = () => Object.fromEntries(PASSED_ON.filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]));
const bridgeSettings = () => Object.fromEntries(Object.entries(fileVars).filter(([k]) => k.startsWith('WA_MCP_')));

/* ---- asking the bridge how it is ---- */

function askStatus() {
  let r;
  try {
    r = spawnSync(process.execPath, [path.join(ROOT, 'src', 'status.js')], {
      cwd: ROOT, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...basics(), ...bridgeSettings(), WA_MCP_NO_DOTENV: '1' },
    });
  } catch { return null; }                                 // never the error itself: it can quote what it was given
  if (r.status !== 0) return null;
  try {
    const s = JSON.parse(r.stdout);
    // Only these. The answer also names the account; that is nobody's business here.
    return {
      connected: s.connected === true, connection: plain(s.connection).slice(0, 20), lastError: s.last_error ? plain(s.last_error) : null,
      proxyError: typeof s.proxy_error === 'string' ? plain(s.proxy_error).slice(0, 40) : null, uptime: Number(s.uptime_s) || 0,
    };
  } catch { return null; }
}
const troubles = status => `${status.lastError ? `; last error: ${status.lastError}` : ''}${status.proxyError ? `; the proxy last answered ${status.proxyError}` : ''}`;

/* ---- run: the keeper itself. Started by `ensure`, in its own session. ---- */

async function runKeeper() {
  if (takeLock('keeper')) process.exit(0);                // one keeper
  process.on('exit', () => releaseLock('keeper'));

  let child = null, stopping = false, killTimer = null;
  const stop = sig => {
    if (stopping) return;
    stopping = true;
    log(`${sig} received; stopping the bridge`);
    if (!child) process.exit(0);
    child.kill('SIGTERM');
    killTimer = setTimeout(() => { log(`the bridge did not stop within ${STOP_S} s; killing it`); child.kill('SIGKILL'); }, STOP_S * 1000);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGHUP', () => {});                         // a closing terminal is not a reason to stop

  for (;;) {
    if (hold() || refusedLogin()) process.exit(EXIT_NEEDS_PERSON);
    if (recentStarts().length >= BURST) {
      // Like the unit after its start limit: down until someone has looked. Each start may be a login.
      setHold(`the bridge ended ${BURST} times within ${span(BURST_WINDOW_S)} of being started; see ${plain(LOG())}.`);
      log(`${BURST} starts in ${span(BURST_WINDOW_S)}. Not started again until \`keeper.mjs clear\` or a restart of the machine.`);
      process.exit(EXIT_NEEDS_PERSON);
    }
    // Whatever else went wrong to get here: never a second bridge beside a living one.
    if (bridgePid()) { log('a bridge is already running on this data directory; leaving it alone'); process.exit(0); }
    noteStart();
    const startedAt = now();
    rotateLog();
    ensureState();
    // The bridge writes its lines into the log file itself. A pipe through this program would stop the bridge
    // when it filled, and would end the bridge's next line with an error if this program were gone.
    const fd = fs.openSync(LOG(), 'a', 0o600);
    const from = fs.fstatSync(fd).size;
    try {
      child = spawn(process.execPath, [ENTRY], {
        cwd: ROOT, stdio: ['ignore', 'ignore', fd],
        env: { ...basics(), ...bridgeSettings(), ...proxyVars(), WA_MCP_NO_DOTENV: '1', WA_MCP_LOG_TIME: '1' },
      });
    } finally { fs.closeSync(fd); }
    log(`started the bridge (pid ${child.pid})`);
    const [code, signal] = await new Promise(resolve => {
      child.on('error', () => resolve([1, null]));
      child.on('close', (c, s) => resolve([c, s]));
    });
    clearTimeout(killTimer);
    child = null;
    log(`the bridge ended (${signal ? `signal ${signal}` : `status ${code}`}) after ${span(now() - startedAt)}`);

    if (code === EXIT_NEEDS_PERSON) {
      // A login WhatsApp refused is held by the bridge's own note, for good. A second hold here would only be a second thing to clear.
      if (refusedLogin()) log('status 78: WhatsApp refused the login. Not started again until `keeper.mjs acknowledge`.');
      else {
        setHold(lastStopSince(from) || 'the bridge stopped with status 78 and gave no reason');
        log('status 78: a person needs to look. Not started again until `keeper.mjs clear` or a restart of the machine.');
      }
      process.exit(EXIT_NEEDS_PERSON);
    }
    // A clean end, or a signal that asks for one, is somebody's decision. Like the unit: not restarted.
    if (stopping || code === 0 || ['SIGTERM', 'SIGINT', 'SIGHUP'].includes(signal)) process.exit(0);
    log(`restarting in ${span(RESTART_S)}`);
    await sleep(RESTART_S * 1000);
    if (stopping) process.exit(0);
  }
}
/** Nothing in the keeper's loop may end it without a word in the log: its own output goes nowhere. */
async function runKeeperLogged() {
  try { await runKeeper(); }
  catch (e) { log(`the keeper stopped on an error of its own (${String((typeof e?.code === 'string' && e.code) || e?.name || 'Error').replace(/[^\w.-]/g, '?').slice(0, 40)})`); process.exit(1); }
}

/* ---- ensure ---- */

function preflight() {
  if (loaded.error) return loaded.error;
  const need = (JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).engines?.node || '').replace(/[^\d.]/g, '').split('.').map(Number);
  const have = process.versions.node.split('.').map(Number);
  if (have[0] < need[0] || (have[0] === need[0] && have[1] < (need[1] || 0))) return `node ${process.versions.node} is older than the ${need.join('.')} the bridge needs`;
  if (!fs.existsSync(path.join(ROOT, 'node_modules', 'baileys', 'package.json'))) return `the dependencies are not installed: run "npm ci --ignore-scripts" in ${plain(ROOT)}`;
  if (!fs.existsSync(ENTRY)) return `${plain(ENTRY)} is missing`;
  return null;
}

async function stopAll() {
  const keeper = keeperPid(), bridge = bridgePid();
  if (keeper) { try { process.kill(keeper, 'SIGTERM'); } catch { /* gone */ } }
  else if (bridge) { try { process.kill(bridge, 'SIGTERM'); } catch { /* gone */ } }      // one started by hand, or whose keeper is gone
  for (let i = 0; i < (STOP_S + 10) * 5 && (keeperPid() || bridgePid()); i++) await sleep(200);
  const left = bridgePid();
  if (left && !keeperPid()) { try { process.kill(left, 'SIGKILL'); } catch { /* gone */ } await sleep(500); }
  return !bridgePid() && !keeperPid();
}

async function start(why) {
  if (recentStarts().length >= BURST) {
    out(`state=held; ${BURST} starts in the last ${span(BURST_WINDOW_S)}; not starting again yet`);
    return EXIT_HELD;
  }
  ensureState();
  const record = readJson('seen.json');
  if (record && record.boot !== bootId()) log('first start since the machine was restarted or replaced');
  writeJson('seen.json', { boot: bootId(), at: now() });
  log(`ensure: starting (${why})`);
  let gone = false;
  try {
    const keeper = spawn(process.execPath, [SELF, 'run', '--env', ENV_FILE, '--state', STATE], {
      cwd: ROOT, detached: true, stdio: 'ignore',
      env: { ...basics(), ...proxyVars(), ...Object.fromEntries(Object.entries(process.env).filter(([k]) => /^WA_(KEEPER|BRIDGE)_/.test(k))) },
    });
    keeper.on('error', () => { gone = true; });
    keeper.on('exit', () => { gone = true; });
    keeper.unref();
  } catch { out('state=failed; the keeper could not be started'); return 1; }   // never the error itself: it can quote what it was given

  const began = Date.now(), deadline = began + START_WAIT_S * 1000;
  let status = null;
  while (Date.now() < deadline) {
    await sleep(300);
    const latch = hold(), refused = refusedLogin();
    if (refused) { out(`state=needs-person; WhatsApp refused the login (${describeRefusal(refused)}) After a person has looked: node deploy/keeper.mjs acknowledge`); return EXIT_NEEDS_PERSON; }
    if (latch) { out(`state=needs-person; ${latch.reason} After a person has dealt with it: node deploy/keeper.mjs clear`); return EXIT_NEEDS_PERSON; }
    if (bridgePid()) { status = askStatus(); if (status?.connected) break; continue; }
    // The keeper has gone, or never came: nothing more will happen. A slow machine gets its time to show one.
    if (!keeperPid() && (gone || Date.now() - began > 15_000)) break;
  }
  if (!bridgePid()) { out(`state=failed; the bridge did not stay up (${why}); see ${plain(LOG())}`); return 1; }
  out(`state=${why.startsWith('replac') ? 'replaced' : 'started'}; ${why}; ${status ? `connection ${status.connection}${troubles(status)}` : 'not answering yet'}`);
  return 0;
}

async function ensure() {
  const problem = preflight();
  if (problem) { out(`state=failed; ${problem}`); return 1; }
  const refused = refusedLogin();
  if (refused) {
    out(`state=needs-person; WhatsApp refused the last login (${describeRefusal(refused)}) Not started, and WhatsApp was not contacted. After a person has looked: node deploy/keeper.mjs acknowledge`);
    return EXIT_NEEDS_PERSON;
  }
  const latch = hold();
  if (latch) {
    out(`state=needs-person; stopped ${span(now() - latch.at)} ago: ${latch.reason} Not started. After a person has dealt with it: node deploy/keeper.mjs clear`);
    return EXIT_NEEDS_PERSON;
  }
  // Two `ensure` at once must not both start a bridge.
  if (takeLock('ensure')) { out('state=held; another ensure is at work'); return EXIT_HELD; }
  try {
    const bridge = bridgePid();
    if (!bridge) {
      if (keeperPid()) { out('state=restarting; the bridge ended and its keeper is about to start it again'); return 0; }
      if (DRY_RUN) { out(`state=would-start; no bridge is running on ${plain(DATA)} (dry run: nothing was started)`); return 0; }
      return await start('it was not running');
    }

    const age = ageOf(bridge) ?? 0;
    const status = askStatus();
    const kept = !!keeperPid();
    const unsupervised = kept ? '' : '; not under the keeper (started another way): it is left alone until it ends';
    if (!status) { out(`state=running; for ${span(age)}, but it does not answer the status question${unsupervised}`); return 0; }

    // Only an address this run was given itself counts as fresher. The environment file's is the one that may be stale.
    const held = proxyOf(environOf(bridge)), mine = proxyOf(process.env);
    const stale = status.proxyError === 'HTTP 407' && !!held && !!mine && held !== mine;
    if (!stale) { out(`state=running; for ${span(age)}; connection ${status.connection}${troubles(status)}${unsupervised}`); return 0; }

    const why = 'the proxy no longer accepts its credentials and this run holds different ones';
    // Everything that could stop a new start is checked before the running bridge is touched.
    if (!kept) { out(`state=failed; ${why}, but the bridge was not started by the keeper and is left alone. To hand it over: node deploy/keeper.mjs stop, then ensure`); return 1; }
    const replacedAgo = now() - (Number(readJson('notes.json', {})?.replacedAt) || 0);
    if (replacedAgo >= 0 && replacedAgo < RENEW_GAP_S) {
      out(`state=running; for ${span(age)}; connection ${status.connection}${troubles(status)}; replaced less than ${span(RENEW_GAP_S)} ago, so not again yet`);
      return 0;
    }
    if (recentStarts().length >= BURST) { out(`state=held; ${why}, but there were ${BURST} starts in the last ${span(BURST_WINDOW_S)}; it is left running for now`); return EXIT_HELD; }
    if (DRY_RUN) { out(`state=would-replace; ${why} (dry run: nothing was changed)`); return 0; }
    log(`ensure: replacing the bridge (${why})`);
    if (!await stopAll()) { out(`state=failed; ${why}, but the running bridge could not be stopped`); return 1; }
    writeJson('notes.json', { replacedAt: now() });
    return await start(`replaced: ${why}`);
  } finally { releaseLock('ensure'); }
}

/* ---- status, stop, clear ---- */

function showStatus() {
  if (loaded.error) out(`environment file: ${loaded.error}`);
  const refused = refusedLogin(), latch = hold();
  if (refused) out(`WhatsApp refused the last login (${describeRefusal(refused)}) Held until: node deploy/keeper.mjs acknowledge`);
  if (latch) out(`stopped at ${new Date(latch.at * 1000).toISOString()}: ${latch.reason} Held until: node deploy/keeper.mjs clear`);
  const bridge = bridgePid(), keeper = keeperPid();
  out(bridge ? `bridge: running for ${span(ageOf(bridge) ?? 0)}` : 'bridge: not running');
  out(keeper ? `keeper: running for ${span(ageOf(keeper) ?? 0)}` : 'keeper: not running');
  if (bridge) {
    const s = askStatus();
    out(s ? `connection: ${s.connection}${troubles(s)}` : 'connection: the bridge did not answer');
  }
  out(`starts in the last ${span(BURST_WINDOW_S)}: ${recentStarts().length} of at most ${BURST}`);
  // Said because a wrong one looks like "not running": the bridge's pid file and WhatsApp's refusal are read there.
  out(`data directory: ${plain(DATA)}${fileVars.WA_MCP_DATA ? '' : ' (the default: WA_MCP_DATA is not in the environment file)'}`);
  out(`log: ${plain(LOG())}`);
}

const commands = {
  ensure,
  run: runKeeperLogged,
  status: () => { showStatus(); return 0; },
  stop: async () => { const ok = await stopAll(); log('stop: asked for by hand'); out(ok ? 'stopped' : 'could not stop it'); return ok ? 0 : 1; },
  // The same as `npm run acknowledge`, for the data directory the environment file names: no token, proxy or shell set-up needed.
  acknowledge: () => {
    if (loaded.error) { out(loaded.error); return 1; }
    const file = path.join(DATA, 'refused.json');
    const refused = readRefusal(file);
    if (!refused) { out(`nothing to acknowledge: no refused login is on record in ${plain(DATA)}`); return 0; }
    if (!clearRefusal(file)) { out(`the note of the refused login in ${plain(DATA)} could not be removed`); return 1; }
    log(`acknowledge: a person looked at "${describeRefusal(refused)}"`);
    out(`acknowledged (${describeRefusal(refused)}) The next ensure starts the bridge.`);
    return 0;
  },
  clear: () => {
    const latch = hold();
    if (!latch) { out(refusedLogin() ? 'nothing of the keeper\'s to clear. A login WhatsApp refused is on record with the bridge: node deploy/keeper.mjs acknowledge' : 'nothing to clear'); return 0; }
    fs.rmSync(at('needs-person.json'), { force: true });
    fs.rmSync(at('starts.json'), { force: true });
    log(`clear: a person dealt with "${latch.reason}"`);
    out(`cleared: ${latch.reason} The next ensure starts the bridge.`);
    return 0;
  },
};

if (!commands[COMMAND]) { out('usage: node deploy/keeper.mjs ensure [--dry-run] | status | stop | acknowledge | clear   [--env FILE] [--state DIR]'); process.exit(2); }
const result = await commands[COMMAND]();
if (COMMAND !== 'run') process.exit(result ?? 0);
