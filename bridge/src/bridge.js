#!/usr/bin/env node
/**
 * WhatsApp bridge daemon — read-only.
 * Holds the WhatsApp Web socket, mirrors what it receives into SQLite, and
 * serves a token-protected localhost API with exactly two routes: status and
 * media download. It contains no code path that sends a message to anyone, a
 * read receipt, or a presence/typing signal, and it configures Baileys so that
 * Baileys cannot either (see socket.js). The single exception, on by default
 * and removable with WA_MCP_PHONE_RESEND=0: asking the account's own phone
 * for a copy of a message this device could not read.
 */
import { say } from './quiet.js';                 // first: silences console.* for every dependency
import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_DIR, AUTH_DIR, MEDIA_DIR, BRIDGE_HOST, BRIDGE_PORT, FULL_HISTORY, PHONE_RESEND, LOGIN_MODE, PAIR_PHONE,
  LOG_LEVEL, WA_VERSION, MEDIA_MAX_BYTES, MEDIA_MIN_FREE_BYTES, EXIT_FATAL, BLOCKLIST_ERRORS, USE_PROXY, PROXY_SETTING_ERROR,
  VERSION_LOOKUP, CHECK_VERSION, WA_VERSION_ERROR, ACKNOWLEDGE, REFUSAL_FILE, ensureDirs, requireToken,
} from './config.js';
import { HELD_CODES, readRefusal, writeRefusal, clearRefusal, stillHolds, awaitsLookup, describeRefusal } from './refusal.js';
import { installEgressGuard } from './egress.js';
import { proxyFromEnv, createTunnel, describeProxyResult } from './proxy.js';
import { createVersionKeeper, lookUpVersion, formatVersion } from './version.js';

const die = (reason, code = EXIT_FATAL) => { say(`stopping: ${reason}`); cleanup(); process.exit(code); };

let pidFile = null;
function cleanup() { if (pidFile) { try { fs.rmSync(pidFile, { force: true }); } catch { /* best effort */ } pidFile = null; } }

/* ---- 0. `npm run acknowledge`: a person has looked at a refused login. Needs no token, no proxy, no network. ---- */

if (ACKNOWLEDGE) {
  const refused = readRefusal(REFUSAL_FILE);
  if (!refused) {
    // Said with the directory, so that an answer about the wrong one is not taken for the answer.
    const there = fs.existsSync(DATA_DIR);
    say(there ? `nothing to acknowledge: no refused login is on record in ${DATA_DIR}`
      : `nothing to acknowledge: there is no data directory at ${DATA_DIR}. Is WA_MCP_DATA set as it is for the bridge?`);
    process.exit(there ? 0 : 1);
  }
  if (!clearRefusal(REFUSAL_FILE)) { say(`the note of the refused login in ${DATA_DIR} could not be removed`); process.exit(1); }
  say(`acknowledged (${describeRefusal(refused)}) The bridge can be started again.`);
  process.exit(0);
}

/* ---- 1. fail closed before anything touches the network or the database ---- */

let token;
try { token = requireToken(); } catch (e) { die(e.message); }
// A blocklist entry that cannot work is a privacy failure waiting to happen. Entries are never echoed.
if (BLOCKLIST_ERRORS.length) die(`${BLOCKLIST_ERRORS.join('; ')}. See README.md, "Blocklist".`);

if (WA_VERSION_ERROR) die(WA_VERSION_ERROR);

// The route out. Direct unless WA_MCP_PROXY=1; then through that proxy or not at all.
if (PROXY_SETTING_ERROR) die(PROXY_SETTING_ERROR);
let proxy = null;
if (USE_PROXY) { try { proxy = proxyFromEnv(process.env); } catch (e) { die(e.message); } }   // the message never contains the address

const sayBlocked = what => say(`blocked an outbound attempt that is not WhatsApp (${String(what).replace(/[^\w .:-]/g, '?').slice(0, 80)})`);
const { connectToProxy } = installEgressGuard(sayBlocked, proxy ? { proxy } : undefined);

let proxyTrouble = null;      // the last thing said about the proxy, so the same failure is reported once
let proxyError = null;        // the same, as one fixed word for /status: 'HTTP 407', 'PROXY_TIMEOUT', ... Never the address.
const tunnel = proxy ? createTunnel({
  proxy, connectToProxy, onBlock: sayBlocked,
  onResult: (code, status) => {
    const line = code === 'ok' ? null : describeProxyResult(code, status);
    if (line && line !== proxyTrouble) say(line);
    if (code === 'ok' || line) {
      proxyTrouble = line;
      proxyError = !line ? null : code === 'PROXY_REFUSED' ? `HTTP ${Number(status) || 0}` : String(code);
    }
  },
}) : null;
// Downloads, the bridge's and the library's, use fetch(). With a proxy they go through the tunnel or nowhere.
if (tunnel) globalThis.fetch = tunnel.fetch;

// The client version announced at login: the library's, the operator's, or one WhatsApp named after rejecting those.
const bundledVersion = (await import('baileys')).DEFAULT_CONNECTION_CONFIG?.version ?? null;
const clientVersion = createVersionKeeper({
  configured: WA_VERSION, bundled: bundledVersion, file: path.join(DATA_DIR, 'wa-version.json'), enabled: VERSION_LOOKUP,
  // Looked up at call time, like every download: with a proxy this is the tunnel, and nothing may cache another fetch.
  lookup: () => lookUpVersion({ fetch: (...args) => globalThis.fetch(...args) }),
});

if (CHECK_VERSION) {
  // `npm run check-version`: one read of web.whatsapp.com over the route the bridge itself uses. It links nothing,
  // opens no WhatsApp session, and leaves the data directory as it found it.
  say(`client version in use: ${clientVersion.describe()}`);
  try {
    const found = await lookUpVersion({ fetch: (...args) => globalThis.fetch(...args) });
    say(`current at web.whatsapp.com: ${formatVersion(found)}`);
    process.exit(0);
  } catch (e) {
    say(`current at web.whatsapp.com: not available (${e?.message || 'lookup failed'}${e?.code === 'LOOKUP_HTTP' ? `, HTTP ${Number(e.status) || 0}` : ''})`);
    process.exit(1);
  }
}

try { ensureDirs(); } catch { die(`cannot create or secure the data directory ${DATA_DIR}`); }

// A login WhatsApp refused is not sent again until a person has looked: not by this start, whoever asked for it.
const versionSetting = (process.env.WA_MCP_WA_VERSION || '').trim();
const noteRefusal = note => { try { writeRefusal(REFUSAL_FILE, { setting: versionSetting, ...note }); } catch { say('the refused login could not be noted in the data directory'); } };
let versionRejected = false;      // an earlier run was told 405 and got no further: this one asks for the current version first
if (!LOGIN_MODE) {
  const refused = readRefusal(REFUSAL_FILE);
  const inUse = formatVersion(clientVersion.version);
  if (!refused) { /* the usual case */ }
  else if (!stillHolds(refused, { setting: versionSetting })) {
    clearRefusal(REFUSAL_FILE);
    say('WA_MCP_WA_VERSION has changed since WhatsApp rejected the client version (405); trying with the new setting');
  } else if (awaitsLookup(refused) && (refused.version || 'unknown') !== inUse) {
    clearRefusal(REFUSAL_FILE);
    say(`the client version in use (${inUse}) is not the one WhatsApp rejected (${refused.version || 'unknown'}, 405); trying with it`);
  } else if (awaitsLookup(refused) && clientVersion.enabled) {
    versionRejected = true;
    say(`WhatsApp rejected client version ${inUse} (405${refused.at ? `, ${refused.at}` : ''}) and the current one had not been found when the bridge stopped. It is not announced again: the current one is looked up first.`);
  } else {
    if (awaitsLookup(refused)) {
      // Nothing is going to answer the open question, so it is no longer open.
      noteRefusal({ code: 405, version: refused.version, reason: `WhatsApp rejected client version ${inUse} (405), and looking up the current one is switched off (WA_MCP_VERSION_LOOKUP=0). Set WA_MCP_WA_VERSION to the current WhatsApp Web version, or turn the lookup back on.` });
    }
    const held = readRefusal(REFUSAL_FILE) || refused;
    die(`WhatsApp refused this bridge's last login (${describeRefusal(held)}) It is not tried again until a person has looked; after that, \`npm run acknowledge\` allows a start.`);
  }
}

// One bridge per data directory: two would fight over the session (440) forever.
function isRunningBridge(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
  // The number may have been handed to an unrelated program since; only a bridge counts.
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('bridge.js'); } catch { return true; }
}
{
  const file = path.join(DATA_DIR, 'bridge.pid');
  for (let attempt = 0; ; attempt++) {
    try { fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 }); pidFile = file; break; }   // atomic: one starter wins
    catch (e) {
      if (e.code !== 'EEXIST' || attempt >= 2) die('cannot take the lock file in the data directory');
      let other = NaN;
      try { other = Number.parseInt(fs.readFileSync(file, 'utf8'), 10); } catch { /* vanished or unreadable */ }
      if (isRunningBridge(other)) die(`another bridge (pid ${other}) is already using ${DATA_DIR}`);
      try { fs.rmSync(file, { force: true }); } catch { /* retried above */ }
    }
  }
}

let store;
try { store = await import('./db.js'); }
catch { die('the message database could not be opened. Move data/whatsapp.db* aside (or restore a backup) and start again.'); }
if (!store.quickCheck()) die('the message database failed its integrity check. Move data/whatsapp.db* aside (or restore a backup) and start again.');

// Apply the blocklist to whatever is already stored, including downloaded media.
try { store.syncBlocklist(); } catch { die('the blocklist could not be applied to the stored data'); }

/* ---- 2. wiring ---- */

const { useMultiFileAuthState } = await import('baileys');
const { makeBridgeSocket, createPhoneResend, PHONE_ASKS_PER_HOUR } = await import('./socket.js');
const { makeLogger } = await import('./log.js');
const { mediaHandleOf } = await import('./extract.js');
const { openMedia } = await import('./media.js');
const { attach } = await import('./ingest.js');
const { createFollowUp } = await import('./gaps.js');
const { createConnection } = await import('./wa.js');
const { createApi } = await import('./api.js');
const { buildRoutes } = await import('./routes.js');
const { normJid, isGroup } = await import('./jid.js');

const logger = makeLogger(LOG_LEVEL);

const state = { conn: 'closed', me: null, lastError: null, startedAt: Date.now(), historyDone: false };
const groupTried = new Map();   // jid -> time of the last name lookup

/** Fill in a group's name the first time it is seen. A query to WhatsApp's server, never to a chat. */
async function ensureChatName(jid, sock) {
  if (!isGroup(jid) || !sock) return;
  if (store.db.prepare('SELECT name FROM chats WHERE jid=?').get(jid)?.name) return;
  if (Date.now() - (groupTried.get(jid) || 0) < 30 * 60_000) return;      // failures count too
  if (groupTried.size > 5000) groupTried.clear();
  groupTried.set(jid, Date.now());
  try {
    const md = await sock.groupMetadata(jid);
    if (typeof md?.subject === 'string' && md.subject) store.upsertChat({ jid, name: md.subject.slice(0, 256) });
  } catch { /* not a member any more, or rate limited: try again in 30 minutes */ }
}

/**
 * Credentials left behind by a link attempt that was never confirmed look
 * linked to Baileys but are not. They are set aside so the next start is clean.
 */
async function loadAuth() {
  let auth = await useMultiFileAuthState(AUTH_DIR);
  if (auth.state?.creds?.me && !auth.state.creds.account) {
    const stale = `${AUTH_DIR}.stale`;
    fs.rmSync(stale, { recursive: true, force: true });
    fs.renameSync(AUTH_DIR, stale);
    fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
    say('an earlier link attempt was never completed; its leftovers were moved to auth.stale');
    auth = await useMultiFileAuthState(AUTH_DIR);
  }
  return auth;
}

// One instance for the life of the process: the hourly limit and the list of
// what the phone was asked about must survive reconnects.
const phone = createPhoneResend({ enabled: PHONE_RESEND });
const followUp = PHONE_RESEND ? createFollowUp({
  store, perHour: PHONE_ASKS_PER_HOUR,
  ask: async stub => (state.conn === 'open' && connection.socket ? connection.socket.askPhoneToResend(stub) : 'offline'),
  onError: (where, e) => say(`could not follow up on ${where} (${typeof e?.code === 'string' ? e.code : e?.name || 'error'})`),
}) : null;

const connection = createConnection({
  // Asked for every socket: after a lookup the next login announces the new version.
  makeSocket: auth => makeBridgeSocket(auth, { logger, version: clientVersion.forSocket(), fullHistory: FULL_HISTORY, phone, agent: tunnel?.agent }),
  lookUpVersion: clientVersion.enabled ? () => clientVersion.refresh() : null,
  versionRejected,
  // Noted at once, as an open question: if this process is stopped before the answer, the next start must not log in with it again.
  onVersionRejected: () => {
    if (LOGIN_MODE) return;
    const v = formatVersion(clientVersion.version);
    noteRefusal({ code: 405, version: v, pending: true, reason: `WhatsApp rejected client version ${v} (405). The current one was being looked up when the bridge stopped; the next start asks for it before any login.` });
  },
  loadAuth,
  loginMode: LOGIN_MODE,
  pairPhone: PAIR_PHONE,
  state,
  say,
  // A login that WhatsApp accepts ends whatever was on record: after linking again, there is nothing left to look at.
  onOpen: () => clearRefusal(REFUSAL_FILE),
  onSocket: sock => attach(sock.ev, {
    getMeJid: () => normJid(state.me?.id) || null,
    onError: (where, e) => say(`could not store ${where} (${typeof e?.code === 'string' ? e.code : e?.name || 'error'})`),
    onLiveChat: jid => { void ensureChatName(jid, sock); },
    onGap: followUp ? (wa, gap) => followUp.add(wa, gap) : null,
    onHistory: ({ messages, chats, progress, isLatest }) => {
      say(`history: +${messages} messages across ${chats} chats${Number.isFinite(progress) ? ` (${progress}%)` : ''}`);
      if (isLatest) state.historyDone = true;
    },
  }),
  onFatal: (reason, { code } = {}) => {
    if (code === 405 && !clientVersion.enabled) reason = `${reason} Looking the version up is switched off (WA_MCP_VERSION_LOOKUP=0).`;
    // Noted before anything else can go wrong: the next start, by whatever hand, must find it.
    if (!LOGIN_MODE && HELD_CODES.includes(code)) noteRefusal({ code, reason, ...(code === 405 ? { version: formatVersion(clientVersion.version) } : {}) });
    if (code === 401) {
      // The session is dead on WhatsApp's side. Set it aside so a new link starts clean.
      const stale = `${AUTH_DIR}.stale`;
      try { fs.rmSync(stale, { recursive: true, force: true }); fs.renameSync(AUTH_DIR, stale); } catch { /* leave it */ }
    }
    server.close();
    die(reason);
  },
});

const routes = buildRoutes({
  store, state, mediaHandleOf, normId: normJid, mediaDir: MEDIA_DIR, maxBytes: MEDIA_MAX_BYTES, minFreeBytes: MEDIA_MIN_FREE_BYTES,
  phoneResend: PHONE_RESEND, viaProxy: !!proxy, proxyError: () => proxyError, clientVersion: () => clientVersion.status(),
  // Fetch from WhatsApp's media CDN and decrypt locally. No re-upload request is
  // ever made to the sender, so downloading is invisible to everyone else.
  downloadMedia: handle => openMedia(handle),
});
const server = createApi({ routes, token });

server.on('error', e => die(e.code === 'EADDRINUSE'
  ? `port ${BRIDGE_PORT} is already in use on ${BRIDGE_HOST}`
  : `local API failed (${typeof e.code === 'string' ? e.code : e.name})`));

// The API must be up (and so the port lock held) before WhatsApp is contacted.
server.listen(BRIDGE_PORT, BRIDGE_HOST, () => {
  say(`read-only api on http://${BRIDGE_HOST}:${BRIDGE_PORT}`);
  say(proxy
    ? `network: WhatsApp is reached through the HTTP proxy named in ${proxy.source} (WA_MCP_PROXY=1); the proxy is asked for WhatsApp hosts only`
    : 'network: direct connections to WhatsApp hosts only');
  say(PHONE_RESEND
    ? 'unreadable messages: the account\'s own phone is asked for a copy (WA_MCP_PHONE_RESEND=0 turns this off)'
    : 'unreadable messages: counted only; this bridge sends no message of any kind (WA_MCP_PHONE_RESEND=0)');
  say(`client version: ${clientVersion.describe()}; if WhatsApp rejects it, ${clientVersion.enabled
    ? 'the current one is read from web.whatsapp.com (WA_MCP_VERSION_LOOKUP=0 turns this off)'
    : 'the bridge stops (WA_MCP_VERSION_LOOKUP=0)'}`);
  connection.start().catch(() => die('could not start the WhatsApp connection', 1));
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { say('shutting down'); connection.stop(); server.close(); cleanup(); process.exit(0); });
}
process.on('exit', cleanup);
// Never print the error object itself: Baileys errors can carry protocol payloads.
const kind = e => String((typeof e?.code === 'string' && e.code) || e?.name || 'Error').replace(/[^\w.-]/g, '?').slice(0, 40);
process.on('uncaughtException', e => { say(`unexpected error (${kind(e)})`); cleanup(); process.exit(1); });
process.on('unhandledRejection', e => { say(`unexpected rejection (${kind(e)})`); });
