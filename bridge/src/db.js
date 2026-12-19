import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DB_PATH, MEDIA_DIR, ensureDirs, BLOCK_TERMS, normName } from './config.js';
import { isGroup, isMultiSender, isPerson, jidToPhone, normJid, phoneToJid, looksLikePhone } from './jid.js';
import { isInside, mediaSlug } from './guards.js';

/**
 * The MCP server only reads. It opens the database with writes switched off at
 * the SQLite level, and never creates or migrates it — that is the bridge's job.
 */
const QUERY_ONLY = process.env.WA_MCP_DB_QUERY_ONLY === '1';
if (QUERY_ONLY && !fs.existsSync(DB_PATH)) {
  throw new Error('There is no message database yet. Start the whatsapp-bridge service once; it creates it.');
}
if (!QUERY_ONLY) ensureDirs();
export const db = new DatabaseSync(DB_PATH, QUERY_ONLY ? { readOnly: true } : {});

if (QUERY_ONLY) db.exec('PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;');
else db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;
-- Deleted rows (blocklist purges) are overwritten, not left in free pages.
PRAGMA secure_delete = ON;

CREATE TABLE IF NOT EXISTS chats (
  jid       TEXT PRIMARY KEY,
  name      TEXT,
  is_group  INTEGER NOT NULL DEFAULT 0,
  last_ts   INTEGER,
  unread    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS contacts (
  jid    TEXT PRIMARY KEY,
  name   TEXT,
  notify TEXT,
  phone  TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  rowid       INTEGER PRIMARY KEY,
  id          TEXT NOT NULL,
  chat_jid    TEXT NOT NULL,
  sender_jid  TEXT,
  sender_name TEXT,
  from_me     INTEGER NOT NULL DEFAULT 0,
  ts          INTEGER NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'text',
  text        TEXT,
  quoted_id   TEXT,
  media_mime  TEXT,
  media_name  TEXT,
  media_path  TEXT,
  raw         BLOB,
  UNIQUE(chat_jid, id)
);

CREATE INDEX IF NOT EXISTS idx_msg_chat_ts ON messages(chat_jid, ts DESC);
CREATE INDEX IF NOT EXISTS idx_msg_ts      ON messages(ts DESC);
CREATE INDEX IF NOT EXISTS idx_msg_sender  ON messages(sender_jid);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts
  USING fts5(text, content='messages', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');

CREATE TRIGGER IF NOT EXISTS msg_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS msg_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER IF NOT EXISTS msg_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;

CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);

-- JIDs matched by WA_MCP_BLOCKLIST. Only the JID and the matching term are kept,
-- so a chat blocked by name stays blocked after its name has been purged.
CREATE TABLE IF NOT EXISTS blocked (jid TEXT PRIMARY KEY, term TEXT NOT NULL);

-- One person can be addressed by a phone JID and by a hidden id (LID). Each
-- known pair is kept in both directions so a block on either covers both.
CREATE TABLE IF NOT EXISTS aliases (jid TEXT PRIMARY KEY, other TEXT NOT NULL);

-- Messages that arrived but could not be read on this device. Nothing of the
-- message is kept and not who sent it: only the chat, the message id (to notice
-- when it becomes readable after all), when, why, and what became of it.
CREATE TABLE IF NOT EXISTS gaps (
  chat_jid    TEXT NOT NULL,
  id          TEXT NOT NULL,
  ts          INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  asked_ts    INTEGER,
  resolved_ts INTEGER,
  UNIQUE(chat_jid, id)
);
CREATE INDEX IF NOT EXISTS idx_gaps_ts ON gaps(ts DESC);

-- WhatsApp names group chats but rarely DMs; fall back to the contact record.
CREATE VIEW IF NOT EXISTS chat_named AS
  SELECT c.jid,
         COALESCE(NULLIF(c.name,''), NULLIF(ct.name,''), NULLIF(ct.notify,'')) AS name,
         c.is_group, c.last_ts, c.unread
  FROM chats c LEFT JOIN contacts ct ON ct.jid = c.jid;
`);

if (!QUERY_ONLY) db.exec(`INSERT INTO messages_fts(messages_fts, rank) VALUES('secure-delete', 1)`);

const bool = v => (v ? 1 : 0);
const nul  = v => (v === undefined ? null : v);
/**
 * Counters and timestamps come from the network. node:sqlite cannot read back
 * an INTEGER above 2^53, and one such row would break every query that touches
 * it, so numbers are bounded before they are stored.
 */
const MAX_TS = 99_999_999_999;            // seconds; far beyond any real message
const boundedInt = (v, max) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0;
};

export const setMeta = (k, v) =>
  db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v));
export const getMeta = k => db.prepare('SELECT v FROM meta WHERE k=?').get(k)?.v ?? null;

/* ------------------------------------------------------------------ writes */

const upChat = db.prepare(`
  INSERT INTO chats(jid, name, is_group, last_ts, unread) VALUES(?,?,?,?,?)
  ON CONFLICT(jid) DO UPDATE SET
    name    = COALESCE(NULLIF(excluded.name,''), chats.name),
    last_ts = MAX(COALESCE(excluded.last_ts,0), COALESCE(chats.last_ts,0)),
    unread  = COALESCE(excluded.unread, chats.unread)`);

export function upsertChat({ jid, name, last_ts, unread }) {
  if (!jid) return;
  const term = blockTerm(jid, name);
  if (term) { block(jid, term); return; }
  upChat.run(jid, nul(name), bool(isGroup(jid)), last_ts == null ? null : boundedInt(last_ts, MAX_TS) || null, boundedInt(unread, 1_000_000));
}

const upContact = db.prepare(`
  INSERT INTO contacts(jid, name, notify, phone) VALUES(?,?,?,?)
  ON CONFLICT(jid) DO UPDATE SET
    name   = COALESCE(NULLIF(excluded.name,''), contacts.name),
    notify = COALESCE(NULLIF(excluded.notify,''), contacts.notify)`);

export function upsertContact({ jid, name, notify, alts = [] }) {
  if (!jid) return;
  // A contact can be known by a phone JID and a LID; blocking one blocks both.
  for (const alt of alts) linkIdentities(jid, alt);
  const term = blockTerm(jid, name, notify);
  if (term) { block(jid, term); return; }
  upContact.run(jid, nul(name), nul(notify), jidToPhone(jid));
}

const insMsg = db.prepare(`
  INSERT INTO messages(id, chat_jid, sender_jid, sender_name, from_me, ts, kind, text,
                       quoted_id, media_mime, media_name, media_path, raw)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(chat_jid, id) DO UPDATE SET
    -- A second copy of a message (history sync after live delivery) may fill
    -- in what the first one lacked. It never replaces what is already stored.
    text        = COALESCE(messages.text, excluded.text),
    sender_name = COALESCE(messages.sender_name, excluded.sender_name),
    quoted_id   = COALESCE(messages.quoted_id, excluded.quoted_id),
    media_mime  = COALESCE(messages.media_mime, excluded.media_mime),
    media_name  = COALESCE(messages.media_name, excluded.media_name),
    raw         = COALESCE(messages.raw, excluded.raw)`);
const getAuthor = db.prepare('SELECT sender_jid, from_me FROM messages WHERE chat_jid=? AND id=?');

/**
 * Message ids are chosen by the sender. A message that re-uses the id of a
 * message somebody else wrote must not touch that row, so it is stored beside
 * it under a derived id instead.
 */
function storageId(m) {
  const prev = getAuthor.get(m.chat_jid, m.id);
  if (!prev) return m.id;
  const mine = !!prev.from_me === !!m.from_me;
  const same = mine && (m.from_me || prev.sender_jid === nul(m.sender_jid) ||
    (prev.sender_jid && m.sender_jid && identities(prev.sender_jid).includes(m.sender_jid)));
  if (same) return m.id;
  const who = crypto.createHash('sha256').update(m.from_me ? 'me' : String(m.sender_jid ?? '')).digest('hex').slice(0, 8);
  return `${m.id}~${who}`;
}

/**
 * The blocklist, applied to something that has just arrived — a message, or
 * the note that one could not be read. False means: keep nothing.
 */
function admit(m) {
  // Groups, status and channels carry many senders; everything else is one person.
  const multi = isMultiSender(m.chat_jid);
  // Remember both addresses of a person even when nothing is blocked yet, so
  // an entry added later still finds them.
  if (multi) linkIdentities(m.sender_jid, m.sender_alt);
  else linkIdentities(m.chat_jid, m.chat_alt);
  if (BLOCK_TERMS.length) {
    // In a direct chat the sender's display name describes the chat itself.
    const term = blockTerm(m.chat_jid, ...(multi || m.from_me ? [] : [m.sender_name]));
    if (term) { block(m.chat_jid, term); return false; }
    // In a group, a blocked person's messages are dropped without blocking the group.
    if (multi && !m.from_me) {
      const who = m.sender_jid ? blockTerm(m.sender_jid, m.sender_name) : matchName(m.sender_name);
      if (who) { if (m.sender_jid) block(m.sender_jid, who); return false; }
    }
  }
  return true;
}

export function insertMessage(m) {
  if (!m?.id || !m.chat_jid) return false;
  if (!admit(m)) return false;
  insMsg.run(storageId(m), m.chat_jid, nul(m.sender_jid), nul(m.sender_name), bool(m.from_me),
    boundedInt(m.ts, MAX_TS), m.kind || 'text', nul(m.text), nul(m.quoted_id),
    nul(m.media_mime), nul(m.media_name), nul(m.media_path), m.raw ?? null);
  // A message noted as unreadable has turned up readable: the sender sent it again, or the phone supplied it.
  if (openGaps > 0 && Number(shutGap().run(nowS(), m.chat_jid, m.id).changes) > 0) openGaps--;
  return true;
}

/* -------------------------------------------------------------------- gaps */

const nowS = () => Math.floor(Date.now() / 1000);
const GAPS_MAX = 10_000;
/** An older database, opened by the MCP server before the bridge has upgraded it, has no such table yet. */
const HAS_GAPS = !QUERY_ONLY || !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='gaps'").get();
const lazy = sql => { let s; return () => (s ??= db.prepare(sql)); };
const insGap = lazy('INSERT INTO gaps(chat_jid, id, ts, kind) VALUES(?,?,?,?) ON CONFLICT(chat_jid, id) DO NOTHING');
const shutGap = lazy('UPDATE gaps SET resolved_ts=? WHERE chat_jid=? AND id=? AND resolved_ts IS NULL');
const askGap = lazy('UPDATE gaps SET asked_ts=? WHERE chat_jid=? AND id=? AND asked_ts IS NULL AND resolved_ts IS NULL');
const oneGap = lazy('SELECT ts, kind, asked_ts, resolved_ts FROM gaps WHERE chat_jid=? AND id=?');
const countGaps = where => (HAS_GAPS ? Number(db.prepare(`SELECT COUNT(*) n FROM gaps ${where}`).get().n) : 0);
let openGaps = QUERY_ONLY ? 0 : countGaps('WHERE resolved_ts IS NULL');
let gapRows = QUERY_ONLY ? 0 : countGaps('');

/**
 * Note that a message arrived which this device could not read. `g` comes from
 * extract.gapOf(); its sender fields are used for the blocklist and then
 * dropped. Returns true when this is a new note.
 */
export function recordGap(g) {
  if (!g?.id || !g.chat_jid || !(isGroup(g.chat_jid) || isPerson(g.chat_jid))) return false;
  if (!admit(g)) return false;
  if (getAuthor.get(g.chat_jid, g.id)) return false;          // already stored: a repeat of a message that was read
  const kind = ['unavailable', 'view_once'].includes(g.kind) ? g.kind : 'undecryptable';
  if (!Number(insGap().run(g.chat_jid, g.id, boundedInt(g.ts, MAX_TS) || nowS(), kind).changes)) return false;
  openGaps++;
  if (++gapRows > GAPS_MAX) {
    db.prepare('DELETE FROM gaps WHERE rowid IN (SELECT rowid FROM gaps ORDER BY ts ASC, rowid ASC LIMIT ?)').run(gapRows - GAPS_MAX);
    openGaps = countGaps('WHERE resolved_ts IS NULL'); gapRows = countGaps('');
  }
  return true;
}

/** { ts, kind, asked_ts, resolved_ts } for one noted message, or null. */
export const gapState = (chat_jid, id) => (HAS_GAPS ? oneGap().get(chat_jid, id) ?? null : null);
/** Record that the owner's phone was asked for this message. */
export const markGapAsked = (chat_jid, id) => Number(askGap().run(nowS(), chat_jid, id).changes) > 0;
/** How many requests to the phone were made since `ts` (seconds). Survives restarts, unlike the socket's own count. */
export const gapsAskedSince = ts => countGaps(`WHERE asked_ts >= ${Math.floor(Number(ts)) || 0}`);

/** Noted unreadable messages, newest first. Never for a blocked chat. */
export function listGaps({ chat_jid, since, until, state = 'all', limit = 50 } = {}) {
  if (!HAS_GAPS || (chat_jid && isBlocked(chat_jid))) return [];
  const where = [], args = [];
  if (chat_jid) { where.push('g.chat_jid = ?'); args.push(chat_jid); }
  if (since != null) { where.push('g.ts >= ?'); args.push(Number(since) || 0); }
  if (until != null) { where.push('g.ts <= ?'); args.push(Number(until) || 0); }
  if (state === 'missing') where.push('g.resolved_ts IS NULL');
  if (state === 'recovered') where.push('g.resolved_ts IS NOT NULL');
  const rows = db.prepare(`SELECT g.chat_jid, g.id, g.ts, g.kind, g.asked_ts, g.resolved_ts, c.name AS chat_name
                           FROM gaps g LEFT JOIN chat_named c ON c.jid = g.chat_jid
                           ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                           ORDER BY g.ts DESC, g.rowid DESC LIMIT ?`).all(...args, Math.min(Number(limit) || 50, 500));
  return rows.filter(r => !isBlocked(r.chat_jid, r.chat_name));
}

export const setMediaPath = (chat_jid, id, p) =>
  db.prepare('UPDATE messages SET media_path=? WHERE chat_jid=? AND id=?').run(p, chat_jid, id);

let depth = 0;
let purged = false;
/** Run fn in one write transaction. Nested calls join the outer one. */
export const transaction = fn => {
  if (depth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  depth++;
  let r;
  try { r = fn(); db.exec('COMMIT'); }
  catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  finally { depth--; }
  if (purged) truncateWal();
  return r;
};

let walTimer = null;
/**
 * Purged rows must not linger in the write-ahead log either. Truncating it
 * needs every reader (the MCP server, mid-query) out of the way, so this does
 * not wait: it tries, and keeps trying every two seconds until it succeeds.
 */
function truncateWal() {
  clearTimeout(walTimer); walTimer = null;
  let done = false;
  try {
    db.exec('PRAGMA busy_timeout = 0');
    done = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy === 0;
  } catch { /* busy */ }
  finally { try { db.exec('PRAGMA busy_timeout = 5000'); } catch { /* closing */ } }
  purged = !done;
  if (!done) { walTimer = setTimeout(truncateWal, 2000); walTimer.unref?.(); }
}
/** True while deleted rows may still be readable in the write-ahead log. */
export const purgePending = () => purged;

/* --------------------------------------------------------------- blocklist */

const TERM_KEYS = new Set(BLOCK_TERMS.map(t => t.key));
const JID_TERMS = new Map(BLOCK_TERMS.filter(t => t.kind === 'jid').map(t => [t.value, t.key]));
const NUMBER_TERMS = new Map(BLOCK_TERMS.filter(t => t.kind === 'number').map(t => [t.value, t.key]));
const NAME_TERMS = BLOCK_TERMS.filter(t => t.kind === 'name');

/** The part of a JID before any device suffix or server: a phone number, a hidden id, a group id. */
const jidUser = jid => /^([^:@]+)/.exec(jid)?.[1] ?? '';

/** A JID entry matches the whole JID; a number entry matches the whole user part, never a piece of it. */
function matchId(jid) {
  const j = String(jid || '').toLowerCase();
  return (j && (JID_TERMS.get(j) || NUMBER_TERMS.get(jidUser(j)))) || null;
}
/** A name entry matches inside names, and only names. */
function matchName(...names) {
  if (!NAME_TERMS.length) return null;
  for (const raw of names) {
    const n = normName(raw);
    const hit = n && NAME_TERMS.find(t => n.includes(t.value));
    if (hit) return hit.key;
  }
  return null;
}

const getMark = db.prepare('SELECT term FROM blocked WHERE jid=?');
const putMark = db.prepare('INSERT INTO blocked(jid, term) VALUES(?,?) ON CONFLICT(jid) DO UPDATE SET term=excluded.term');
const getAlias = db.prepare('SELECT other FROM aliases WHERE jid=?');
const putAlias = db.prepare('INSERT INTO aliases(jid, other) VALUES(?,?) ON CONFLICT(jid) DO UPDATE SET other=excluded.other');
const namesOf = db.prepare(`SELECT (SELECT name FROM chats WHERE jid=?) AS a,
                                   (SELECT name FROM contacts WHERE jid=?) AS b,
                                   (SELECT notify FROM contacts WHERE jid=?) AS c`);

/** A JID together with the other address known for the same person, if any. */
function identities(jid) {
  const other = getAlias.get(jid)?.other;
  return other && other !== jid ? [jid, other] : [jid];
}

/** The blocklist entry that covers this JID — by marker, by id, or by any name known for it — or null. */
function blockTerm(jid, ...names) {
  if (!BLOCK_TERMS.length || !jid) return null;
  const ids = identities(jid);
  for (const id of ids) {
    const mark = getMark.get(id)?.term;
    if (mark && TERM_KEYS.has(mark)) return mark;
    const byId = matchId(id);
    if (byId) return byId;
  }
  if (!NAME_TERMS.length) return null;
  const stored = ids.flatMap(id => { const n = namesOf.get(id, id, id); return [n?.a, n?.b, n?.c]; });
  return matchName(...names, ...stored);
}

export const isBlocked = (jid, ...names) => !!blockTerm(jid, ...names);

const mediaOf = db.prepare('SELECT media_path FROM messages WHERE (chat_jid=? OR sender_jid=?) AND media_path IS NOT NULL');
const delMsgs = db.prepare('DELETE FROM messages WHERE chat_jid=? OR sender_jid=?');
const delChat = db.prepare('DELETE FROM chats WHERE jid=?');
const delGaps = lazy('DELETE FROM gaps WHERE chat_jid=?');
const delContact = db.prepare('DELETE FROM contacts WHERE jid=?');

/**
 * Delete everything stored for a JID: the chat, the contact, every message in
 * that chat, every message that person sent in any other chat, the files
 * downloaded for those messages, and the notes about unreadable messages in
 * that chat.
 */
function purgeJid(jid) {
  const files = mediaOf.all(jid, jid).map(r => r.media_path);
  const gaps = HAS_GAPS ? Number(delGaps().run(jid).changes) : 0;
  if (gaps > 0) { openGaps = countGaps('WHERE resolved_ts IS NULL'); gapRows = countGaps(''); }
  const n = Number(delMsgs.run(jid, jid).changes) + Number(delChat.run(jid).changes) + Number(delContact.run(jid).changes) + gaps;
  if (n > 0) purged = true;
  for (const f of files) {
    if (typeof f === 'string' && isInside(MEDIA_DIR, f) && f !== MEDIA_DIR) { try { fs.rmSync(f, { force: true }); } catch { /* gone already */ } }
  }
  try { fs.rmSync(path.join(MEDIA_DIR, mediaSlug(jid)), { recursive: true, force: true }); } catch { /* nothing downloaded */ }
}

/** Mark a JID (under every address known for it) as blocked and delete what is stored about it. */
function block(jid, term) {
  transaction(() => { for (const id of identities(jid)) { putMark.run(id, term); purgeJid(id); } });
}

/**
 * Record that two JIDs are the same person (phone JID and hidden id). If
 * either is blocked, both are, and whatever was stored under the one that
 * was not known to be blocked is erased now.
 */
export function linkIdentities(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return;
  a = normJid(a); b = normJid(b);
  if (!a || !b || a === b || a.length > 256 || b.length > 256 || !isPerson(a) || !isPerson(b)) return;
  if (getAlias.get(a)?.other === b && getAlias.get(b)?.other === a) return;
  transaction(() => {
    putAlias.run(a, b); putAlias.run(b, a);
    const term = blockTerm(a);
    if (term) block(a, term);
  });
}

/**
 * Bring stored data in line with the current WA_MCP_BLOCKLIST: forget markers
 * for removed entries, mark every stored chat, contact, sender and known
 * address an entry now matches, and delete their rows and files.
 */
export function syncBlocklist() {
  transaction(() => {
    for (const r of db.prepare('SELECT jid, term FROM blocked').all()) {
      if (!TERM_KEYS.has(r.term)) db.prepare('DELETE FROM blocked WHERE jid=?').run(r.jid);
    }
    if (!BLOCK_TERMS.length) return;
    const consider = (jid, ...names) => {
      const t = jid && blockTerm(jid, ...names);
      if (t) for (const id of identities(jid)) putMark.run(id, t);
    };
    for (const r of db.prepare('SELECT jid, name FROM chats').all()) consider(r.jid, r.name);
    for (const r of db.prepare('SELECT jid, name, notify FROM contacts').all()) consider(r.jid, r.name, r.notify);
    for (const r of db.prepare('SELECT jid FROM aliases').all()) consider(r.jid);
    for (const r of db.prepare('SELECT DISTINCT chat_jid AS jid FROM messages').all()) consider(r.jid);
    for (const r of db.prepare('SELECT DISTINCT chat_jid AS jid FROM gaps').all()) consider(r.jid);
    for (const r of db.prepare('SELECT DISTINCT sender_jid AS jid, sender_name AS name FROM messages WHERE from_me=0 AND sender_jid IS NOT NULL').all()) consider(r.jid, r.name);
    for (const r of db.prepare('SELECT jid FROM blocked').all()) purgeJid(r.jid);
  });
  return db.prepare('SELECT jid FROM blocked').all().map(r => r.jid);
}

/** Rows a reader may see: nothing sent by a blocked person, whatever chat it is in. */
function visibleMessages(rows) {
  if (!BLOCK_TERMS.length) return rows;
  const verdict = new Map();
  return rows.filter(m => {
    if (m.from_me || !m.sender_jid) return true;
    if (!verdict.has(m.sender_jid)) verdict.set(m.sender_jid, !blockTerm(m.sender_jid));
    return verdict.get(m.sender_jid);
  });
}

/** Fast structural check of the database file. False means it should not be trusted. */
export function quickCheck() {
  try { return db.prepare('PRAGMA quick_check').get()?.quick_check === 'ok'; } catch { return false; }
}

/* ------------------------------------------------------------------- reads */

export function listChats({ query, limit = 20, type = 'all', since } = {}) {
  const where = [], args = [];
  if (type === 'group') where.push('is_group = 1');
  if (type === 'dm')    where.push('is_group = 0');
  if (query) { where.push('(LOWER(name) LIKE ? OR jid LIKE ?)'); const q = `%${query.toLowerCase()}%`; args.push(q, q); }
  if (since) { where.push('last_ts >= ?'); args.push(Number(since)); }
  const sql = `SELECT c.jid, c.name, c.is_group, c.last_ts, c.unread,
                 (SELECT text FROM messages m WHERE m.chat_jid=c.jid ORDER BY ts DESC LIMIT 1) AS last_text,
                 (SELECT COUNT(*) FROM messages m WHERE m.chat_jid=c.jid) AS n_messages
               FROM chat_named c
               ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY COALESCE(c.last_ts,0) DESC LIMIT ?`;
  return db.prepare(sql).all(...args, Math.min(Number(limit) || 20, 200)).filter(c => !isBlocked(c.jid, c.name));
}

export function getMessages({ chat_jid, limit = 50, before, after } = {}) {
  if (isBlocked(chat_jid)) return [];
  const args = [chat_jid];
  let sql = 'SELECT * FROM messages WHERE chat_jid = ?';
  if (before) { sql += ' AND ts < ?'; args.push(Number(before)); }
  if (after)  { sql += ' AND ts > ?'; args.push(Number(after)); }
  sql += ' ORDER BY ts DESC LIMIT ?';
  args.push(Math.min(Number(limit) || 50, 500));
  return visibleMessages(db.prepare(sql).all(...args)).reverse();
}

/** Escape user input into a safe FTS5 MATCH expression. */
export function ftsQuery(input) {
  const tokens = String(input).match(/"[^"]*"|\S+/g) || [];
  const parts = tokens.map(t => {
    const prefix = t.endsWith('*');
    const bare = t.replace(/^"|"$/g, '').replace(/\*$/, '').replace(/"/g, '""');
    return bare ? `"${bare}"${prefix ? '*' : ''}` : '';
  }).filter(Boolean);
  return parts.join(' AND ');
}

export function searchMessages({ query, chat_jid, sender, limit = 30, since, until } = {}) {
  const match = ftsQuery(query);
  if (!match) return [];
  const where = ['messages_fts MATCH ?'], args = [match];
  if (chat_jid) { where.push('m.chat_jid = ?'); args.push(chat_jid); }
  if (sender)   { where.push('(m.sender_jid = ? OR LOWER(m.sender_name) LIKE ?)'); args.push(sender, `%${sender.toLowerCase()}%`); }
  if (since)    { where.push('m.ts >= ?'); args.push(Number(since)); }
  if (until)    { where.push('m.ts <= ?'); args.push(Number(until)); }
  const sql = `SELECT m.*, c.name AS chat_name, c.is_group
               FROM messages_fts f JOIN messages m ON m.rowid = f.rowid
               LEFT JOIN chats c ON c.jid = m.chat_jid
               WHERE ${where.join(' AND ')}
               ORDER BY m.ts DESC LIMIT ?`;
  return visibleMessages(db.prepare(sql).all(...args, Math.min(Number(limit) || 30, 200)).filter(m => !isBlocked(m.chat_jid)));
}

export function getMessageById(chat_jid, id) {
  return db.prepare('SELECT * FROM messages WHERE chat_jid=? AND id=?').get(chat_jid, id);
}

/** One message, unless its chat or its sender is blocked. */
export function getVisibleMessage(chat_jid, id) {
  if (isBlocked(chat_jid)) return null;
  return visibleMessages([getMessageById(chat_jid, id)].filter(Boolean))[0] ?? null;
}

export function messageContext(chat_jid, id, before = 10, after = 10) {
  const anchor = getVisibleMessage(chat_jid, id);
  if (!anchor) return null;
  const pre = db.prepare('SELECT * FROM messages WHERE chat_jid=? AND ts < ? ORDER BY ts DESC LIMIT ?')
    .all(chat_jid, anchor.ts, Math.min(before, 100)).reverse();
  const post = db.prepare('SELECT * FROM messages WHERE chat_jid=? AND ts > ? ORDER BY ts ASC LIMIT ?')
    .all(chat_jid, anchor.ts, Math.min(after, 100));
  return { anchor, messages: visibleMessages([...pre, anchor, ...post]) };
}

export function listContacts({ query, limit = 30 } = {}) {
  const visible = rows => rows.filter(c => !isBlocked(c.jid, c.name, c.notify));
  if (!query) return visible(db.prepare('SELECT * FROM contacts WHERE name IS NOT NULL ORDER BY name LIMIT ?').all(limit));
  const q = `%${query.toLowerCase()}%`;
  return visible(db.prepare(`SELECT * FROM contacts
                     WHERE LOWER(COALESCE(name,'')) LIKE ? OR LOWER(COALESCE(notify,'')) LIKE ? OR phone LIKE ?
                     ORDER BY name LIMIT ?`).all(q, q, q, Math.min(limit, 200)));
}

export function stats() {
  const g = s => db.prepare(s).get();
  return {
    chats: g('SELECT COUNT(*) n FROM chats').n,
    contacts: g('SELECT COUNT(*) n FROM contacts').n,
    messages: g('SELECT COUNT(*) n FROM messages').n,
    oldest_message_ts: g('SELECT MIN(ts) t FROM messages').t,
    newest_message_ts: g('SELECT MAX(ts) t FROM messages').t,
    // Messages that arrived but could not be read on this device (see list_unreadable).
    unreadable: countGaps(''),
    unreadable_missing: countGaps('WHERE resolved_ts IS NULL'),
    unreadable_7d: countGaps(`WHERE ts >= ${nowS() - 7 * 86_400}`),
  };
}

/**
 * Turn a human reference ("Mom", "+5511...", a raw JID) into one chat.
 * Returns {jid,name,known} or {ambiguous:[...]} or {notFound:true} or {blocked:true} — never guesses.
 */
export function resolveChat(input) {
  const raw = String(input || '').trim();
  if (!raw) return { notFound: true };

  if (raw.includes('@')) {
    const jid = normJid(raw);
    if (isBlocked(jid)) return { blocked: true };
    const row = db.prepare('SELECT jid, name FROM chat_named WHERE jid=?').get(jid);
    return { jid, name: row?.name || null, known: !!row };
  }

  if (looksLikePhone(raw)) {
    const jid = phoneToJid(raw);
    if (jid && isBlocked(jid)) return { blocked: true };
    if (jid) {
      const row = db.prepare('SELECT jid, name FROM chat_named WHERE jid=?').get(jid);
      return { jid, name: row?.name || null, known: !!row };
    }
  }

  const q = raw.toLowerCase();
  const exact = db.prepare(`SELECT jid, name, last_ts FROM chat_named WHERE LOWER(name)=? ORDER BY COALESCE(last_ts,0) DESC`).all(q);
  const pool = (exact.length ? exact : db.prepare(
    `SELECT jid, name, last_ts FROM chat_named WHERE LOWER(COALESCE(name,'')) LIKE ? ORDER BY COALESCE(last_ts,0) DESC LIMIT 12`
  ).all(`%${q}%`)).filter(r => !isBlocked(r.jid, r.name));

  if (pool.length === 1) return { jid: pool[0].jid, name: pool[0].name, known: true };
  if (pool.length > 1)   return { ambiguous: pool };

  const c = db.prepare(`SELECT jid, name FROM contacts
                        WHERE LOWER(COALESCE(name,'')) LIKE ? OR LOWER(COALESCE(notify,'')) LIKE ? LIMIT 12`).all(`%${q}%`, `%${q}%`)
    .filter(r => !isBlocked(r.jid, r.name));
  if (c.length === 1) return { jid: normJid(c[0].jid), name: c[0].name, known: false };
  if (c.length > 1)   return { ambiguous: c };
  return { notFound: true };
}
