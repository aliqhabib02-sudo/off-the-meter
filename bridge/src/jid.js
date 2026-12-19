import { jidNormalizedUser } from 'baileys';

const PASSTHROUGH = ['@g.us', '@broadcast', '@newsletter'];

export function normJid(jid) {
  if (!jid) return null;
  if (PASSTHROUGH.some(s => jid.endsWith(s))) return jid;
  try { return jidNormalizedUser(jid); } catch { return jid; }
}

export const isGroup = jid => !!jid && jid.endsWith('@g.us');
export const isLid   = jid => !!jid && jid.endsWith('@lid');
/** Chats with many senders: groups, status/broadcast lists, channels. */
export const isMultiSender = jid => !!jid && PASSTHROUGH.some(s => jid.endsWith(s));
/** A JID that names one person (phone JID or hidden id), as opposed to a group, list or channel. */
export const isPerson = jid => typeof jid === 'string' && jid.includes('@') && !isMultiSender(jid);

export function jidToPhone(jid) {
  const m = /^(\d+)[:@]/.exec(jid || '');
  return m ? m[1] : null;
}

/** "+55 11 99999-0000" -> "5511999990000@s.whatsapp.net" */
export function phoneToJid(input) {
  const digits = String(input).replace(/\D/g, '');
  return digits.length >= 7 ? `${digits}@s.whatsapp.net` : null;
}

export function looksLikePhone(s) {
  return /^[+\d][\d\s().-]{5,}$/.test(String(s).trim());
}
