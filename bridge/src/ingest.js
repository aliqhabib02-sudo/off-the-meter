/**
 * WhatsApp events -> SQLite. Nothing in here can talk back to WhatsApp, and
 * nothing in here logs message content: failures are reported by kind only.
 */
import * as store from './db.js';
import { flatten, gapOf } from './extract.js';
import { normJid } from './jid.js';

const CHUNK = 500;
const BACKLOG_MAX = 5000;
const RETRY_MS = 2000;
const yieldToLoop = () => new Promise(r => setImmediate(r));

/**
 * Store a batch of messages in one transaction. Returns Map(chat_jid -> newest ts) of chats touched.
 * With `live`, a message that arrived but could not be read is noted (never its
 * content) and reported to `onGap(waMessage, gap)` once the batch is safely stored.
 */
export function recordMessages(waMessages, { meJid, live = false, onGap = null } = {}) {
  const seen = new Map();
  if (!Array.isArray(waMessages) || !waMessages.length) return seen;
  const gaps = [];
  store.transaction(() => {
    for (const wa of waMessages) {
      try {
        const row = flatten(wa, { meJid });
        if (!row) {
          const gap = live ? gapOf(wa, { meJid }) : null;
          if (gap && store.recordGap(gap)) gaps.push([wa, gap]);
          continue;
        }
        if (!store.insertMessage(row)) continue;
        if (row.ts > (seen.get(row.chat_jid) || 0)) seen.set(row.chat_jid, row.ts);
        else if (!seen.has(row.chat_jid)) seen.set(row.chat_jid, 0);
        if (!row.from_me && row.sender_jid && row.sender_name) {
          store.upsertContact({ jid: row.sender_jid, notify: row.sender_name });
        }
      } catch { /* one unstorable message must not lose the rest of the batch */ }
    }
    for (const [jid, ts] of seen) store.upsertChat({ jid, last_ts: ts || null });
  });
  if (onGap) for (const [wa, gap] of gaps) { try { onGap(wa, gap); } catch { /* the note is stored; only the follow-up is lost */ } }
  return seen;
}

const s = (v, max = 256) => (typeof v === 'string' && v ? v.slice(0, max) : null);
const contactRow = c => ({
  jid: s(normJid(s(c?.id))), name: s(c?.name), notify: s(c?.notify),
  alts: [c?.lid, c?.phoneNumber, c?.jid].filter(x => typeof x === 'string' && x.includes('@')).map(normJid),
});

/** Record phone-number <-> hidden-id pairs WhatsApp tells us about. */
function recordMappings(pairs) {
  for (const m of Array.isArray(pairs) ? pairs : []) {
    try { store.linkIdentities(m?.lid, m?.pn); } catch { /* skip */ }
  }
}

/**
 * Store a history-sync batch. Large dumps are written in chunks with a pause
 * between them, so the socket's keep-alive is never starved by one long write.
 */
export async function recordHistory(batch, { meJid } = {}) {
  const list = v => (Array.isArray(v) ? v : []);
  const chats = list(batch?.chats), contacts = list(batch?.contacts), messages = list(batch?.messages);
  store.transaction(() => {
    // Identities and contacts first: a chat blocked by number or by its saved
    // name must be known before its messages arrive.
    recordMappings(batch?.lidPnMappings);
    for (const c of contacts) { try { store.upsertContact(contactRow(c)); } catch { /* skip */ } }
    for (const c of chats) {
      try {
        store.upsertChat({
          jid: s(normJid(s(c?.id))), name: s(c?.name) || s(c?.subject),
          last_ts: c?.conversationTimestamp ? Number(c.conversationTimestamp) || null : null,
          unread: Number(c?.unreadCount) || 0,
        });
      } catch { /* skip */ }
    }
  });
  const touched = new Set();
  for (let i = 0; i < messages.length; i += CHUNK) {
    for (const jid of recordMessages(messages.slice(i, i + CHUNK), { meJid }).keys()) touched.add(jid);
    if (i + CHUNK < messages.length) await yieldToLoop();
  }
  return { messages: messages.length, chats: touched.size };
}

/**
 * Wire a Baileys event emitter to the store.
 * @param ev         sock.ev
 * @param getMeJid   () => our own JID, once connected
 * @param onError    (where, error) => void   — called instead of throwing
 * @param onLiveChat (jid) => void            — a live message arrived in this chat
 * @param onHistory  ({messages, chats, progress, isLatest}) => void
 * @param onGap      (waMessage, gap) => void — a live message arrived that this device could not read
 */
export function attach(ev, { getMeJid = () => null, onError = () => {}, onLiveChat = () => {}, onHistory = () => {}, onGap = null } = {}) {
  const safe = (where, fn) => (...args) => {
    try {
      const r = fn(...args);
      if (r && typeof r.catch === 'function') r.catch(e => onError(where, e));
    } catch (e) { onError(where, e); }
  };

  ev.on('messaging-history.set', safe('history', async batch => {
    const r = await recordHistory(batch, { meJid: getMeJid() });
    onHistory({ ...r, progress: batch?.progress, isLatest: !!batch?.isLatest });
  }));

  // Live messages that could not be written (database locked by another process)
  // are held in memory and written with the next batch or the next retry.
  const backlog = [];
  let retry = null;
  const storeLive = safe('messages', (messages = []) => {
    const batch = backlog.splice(0).concat(Array.isArray(messages) ? messages : []);
    if (!batch.length) return;
    try {
      for (const jid of recordMessages(batch, { meJid: getMeJid(), live: true, onGap }).keys()) onLiveChat(jid);
    } catch (e) {
      backlog.push(...batch.slice(-BACKLOG_MAX));
      if (!retry) { retry = setTimeout(() => { retry = null; storeLive(); }, RETRY_MS); retry.unref?.(); }
      throw e;
    }
  });
  ev.on('messages.upsert', safe('messages', u => {
    if (u && (u.type === 'notify' || u.type === 'append')) storeLive(u.messages);
  }));

  const contacts = safe('contacts', cs => store.transaction(() => {
    for (const c of Array.isArray(cs) ? cs : []) if (typeof c?.id === 'string') store.upsertContact(contactRow(c));
  }));
  ev.on('contacts.upsert', contacts);
  ev.on('contacts.update', contacts);

  const chats = safe('chats', cs => store.transaction(() => {
    for (const c of Array.isArray(cs) ? cs : []) {
      if (typeof c?.id !== 'string') continue;
      store.upsertChat({
        jid: normJid(c.id), name: s(c.name) || s(c.subject),
        unread: Number(c.unreadCount) || 0,
        last_ts: c.conversationTimestamp ? Number(c.conversationTimestamp) || null : null,
      });
    }
  }));
  ev.on('chats.upsert', chats);
  ev.on('chats.update', chats);

  ev.on('lid-mapping.update', safe('identities', m => store.transaction(() => recordMappings(Array.isArray(m) ? m : [m]))));
}
