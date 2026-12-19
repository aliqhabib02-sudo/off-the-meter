/**
 * A login WhatsApp has refused is not repeated until a person has looked.
 *
 * The bridge stops with exit status 78 when WhatsApp refuses it, and the
 * service manager does not restart after 78. That is not enough on a machine
 * that is rebuilt or restarted: the manager forgets, something starts the
 * bridge again, and the refused login is sent again. So the refusal is
 * written into the data directory, which is the one thing that survives, and
 * the bridge itself declines to start while the note is there. Whatever
 * starts it, and however often, WhatsApp is not contacted.
 *
 * The note is removed by `npm run acknowledge`, by a login WhatsApp accepts,
 * or, for a rejected client version (405), by changing WA_MCP_WA_VERSION:
 * that is the fix the message asks for, so it needs no second step.
 *
 * A rejected client version is noted the moment WhatsApp says so, before the
 * bridge asks web.whatsapp.com which version is current. Until that question
 * is answered the note is marked `pending`: a start that finds it does not
 * stop, it asks the question first and logs in only with a different version.
 * So a bridge that is stopped while it waits for the answer does not announce
 * the rejected version again at its next start, however often that happens.
 *
 * It holds the status code, the time, the bridge's own fixed sentence about
 * the code and, for 405, the version setting and the version that was
 * rejected. Nothing about the account, a chat or a message.
 */
import fs from 'node:fs';

/**
 * The closes that are WhatsApp's verdict on this account, session or client and that stay true if asked again:
 * 403 refused, 405 client version rejected, 411 multi-device mismatch, 440 session replaced, 500 bad session.
 * 401 (logged out) is not here: the dead credentials are set aside, so the next start finds no link and stops by itself.
 */
export const HELD_CODES = Object.freeze([403, 405, 411, 440, 500]);

const UNREADABLE = Object.freeze({ code: 0, at: '', reason: 'The note of a refused login in the data directory could not be read.', setting: '', version: '', pending: false });

/** The refusal on record, or null. A note that cannot be read still counts: the bridge does not guess that all is well. */
export function readRefusal(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return e.code === 'ENOENT' ? null : UNREADABLE; }
  try {
    const r = JSON.parse(text);
    if (!Number.isInteger(r?.code) || typeof r.reason !== 'string') return UNREADABLE;
    return {
      code: r.code, reason: r.reason.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, 400),
      at: typeof r.at === 'string' && /^[\d:T.Z-]{10,30}$/.test(r.at) ? r.at : '',
      setting: typeof r.setting === 'string' ? r.setting.slice(0, 40) : '',
      version: typeof r.version === 'string' && /^\d[\d.]{0,39}$/.test(r.version) ? r.version : '',
      pending: r.code === 405 && r.pending === true,
    };
  } catch { return UNREADABLE; }
}

/**
 * @param setting  WA_MCP_WA_VERSION as it was set when the login was refused ('' when unset)
 * @param version  for 405: the version that was rejected, as a.b.c
 * @param pending  for 405: the current version is still being looked up; see the top of this file
 * If the note cannot be written as it should be, an empty one is left in its place: that reads as a note nobody
 * can read, which holds as well. Throws only when not even that could be done.
 */
export function writeRefusal(file, { code, reason, setting = '', version = '', pending = false }, now = new Date()) {
  const tmp = `${file}.${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ code, at: now.toISOString(), reason: String(reason), setting: String(setting),
      ...(version ? { version: String(version) } : {}), ...(pending ? { pending: true } : {}) }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing left behind, or nothing to be done about it */ }
    if (!fs.existsSync(file)) fs.writeFileSync(file, '', { mode: 0o600 });
  }
}

/** @returns whether the note is gone */
export function clearRefusal(file) {
  try { fs.rmSync(file, { force: true }); } catch { /* not ours to remove */ }
  return !fs.existsSync(file);
}

/** False only for a rejected client version whose setting has been changed since: the one refusal a setting can put right. */
export function stillHolds(refusal, { setting = '' } = {}) {
  return !(refusal.code === 405 && refusal.setting !== String(setting));
}

/** A rejected client version whose replacement had not been found yet: the next start asks for it before any login. */
export const awaitsLookup = refusal => refusal.code === 405 && refusal.pending === true;

export function describeRefusal(r) {
  return `${r.code ? `status ${r.code}` : 'unknown status'}${r.at ? `, ${r.at}` : ''}: ${r.reason}`;
}
