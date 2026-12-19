/**
 * What happens after a message arrives that this device could not read.
 *
 * The message is already noted in the database (db.recordGap: chat, id, time,
 * reason — nothing else). Here the bridge waits a little, because the sender's
 * device is usually asked to encrypt it again and often does within seconds.
 * If it is still missing after that, the account's own phone is asked for a
 * copy, through the one narrow function the socket offers (socket.js).
 *
 * Nothing in this file can send anything itself, and nothing here is written
 * to disk: the list of messages waiting to be asked about lives in memory and
 * holds message keys, never content.
 */

export const ASK_DELAY_MS = 8_000;
const RETRY_MS = 60_000;
const WAITING_MAX = 500;
/** WhatsApp's own limit: a phone is not asked for messages older than this. */
const MAX_AGE_S = 14 * 86_400;

/**
 * @param store    db.js (gapState, markGapAsked, gapsAskedSince)
 * @param ask      async (stub) => 'asked' | 'off' | 'offline' | 'limit' | 'duplicate' | 'invalid' | 'failed'
 * @param perHour  requests allowed per hour, counted in the database so a restart does not reset it
 * @param onError  (where, error) => void
 */
export function createFollowUp({ store, ask, perHour, delayMs = ASK_DELAY_MS, retryMs = RETRY_MS, onError = () => {}, now = Date.now }) {
  const waiting = new Map();   // "chat id" -> { stub, chat_jid, id, due }
  let timer = null, busy = false;

  function wake(ms) {
    if (timer || busy || !waiting.size) return;
    timer = setTimeout(() => { timer = null; run().catch(e => onError('unreadable messages', e)); }, Math.max(0, ms));
    timer.unref?.();
  }

  async function run() {
    if (busy) return;
    busy = true;
    let again = null;
    try {
      for (const [k, w] of waiting) {
        if (w.due > now()) { again = w.due - now(); break; }      // the rest arrived later still
        const g = store.gapState(w.chat_jid, w.id);
        const nowS = Math.floor(now() / 1000);
        // Read in the meantime, erased by the blocklist, asked already, or too old to ask about.
        if (!g || g.resolved_ts || g.asked_ts || nowS - g.ts > MAX_AGE_S) { waiting.delete(k); continue; }
        if (store.gapsAskedSince(nowS - 3600) >= perHour) { again = retryMs; break; }
        let r;
        try { r = await ask(w.stub); } catch { r = 'failed'; }
        if (r === 'limit' || r === 'offline') { again = retryMs; break; }
        if (r === 'asked') store.markGapAsked(w.chat_jid, w.id);
        waiting.delete(k);
        if (r === 'off') { waiting.clear(); break; }
      }
    } finally { busy = false; }
    // Anything added while this ran has no timer of its own yet.
    if (waiting.size) wake(again ?? waiting.values().next().value.due - now());
  }

  return {
    /** A new unreadable message. `stub` is what Baileys reported; only its key and envelope are kept. */
    add(stub, gap) {
      const key = stub?.key;
      // A view-once message is never handed to a linked device, by the phone or by anyone: there is nothing to ask for.
      if (!key || !gap?.chat_jid || !gap.id || gap.kind === 'view_once') return;
      if (waiting.size >= WAITING_MAX) waiting.delete(waiting.keys().next().value);
      waiting.set(`${gap.chat_jid} ${gap.id}`, {
        chat_jid: gap.chat_jid, id: gap.id, due: now() + delayMs,
        stub: { key, messageTimestamp: stub.messageTimestamp, pushName: stub.pushName, participant: stub.participant, verifiedBizName: stub.verifiedBizName },
      });
      wake(delayMs);
    },
    get waiting() { return waiting.size; },
    /** Test hook: process whatever is due now. */
    run,
  };
}
