const TZ = process.env.TZ || undefined;

const dtf = new Intl.DateTimeFormat('sv-SE', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});

export const fmtTime = ts => (ts ? dtf.format(new Date(ts * 1000)) : '?');

export const relative = ts => {
  if (!ts) return 'never';
  const d = Math.floor(Date.now() / 1000) - ts;
  if (d < 60) return 'just now';
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  return `${Math.floor(d / 86400)}d ago`;
};

const ICON = { image: '🖼', video: '🎬', audio: '🎵', voice: '🎤', document: '📄',
  sticker: '🩹', location: '📍', contact: '👤', reaction: '💬', poll: '📊' };

// Characters that reorder or hide text on screen (bidi overrides and isolates).
// They are removed everywhere. Joiners used by real scripts and emoji are kept.
const BIDI = /[\u202A-\u202E\u2066-\u2069]/g;
/**
 * Names, ids, mime types and file names are chosen by other people. Kept on
 * one line, without control or invisible characters, they cannot forge a
 * transcript line or a tool-result line.
 */
export const oneLine = s => String(s ?? '').replace(BIDI, '').replace(/[\u200B\u2060\uFEFF]/g, '')
  .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
/** Continuation lines of a message body are marked, so body text cannot pose as a new message. */
const indentBody = s => String(s ?? '').replace(BIDI, '').replace(/\r\n?/g, '\n').replace(/[\u0085\u2028\u2029\u000b\u000c]/g, '\n')
  .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g, ' ').replace(/\n/g, '\n    │ ');

/** What became of a message this device could not read. */
const gapState = g => (g.resolved_ts ? `recovered ${fmtTime(g.resolved_ts)}`
  : g.asked_ts ? `still missing; the phone was asked ${fmtTime(g.asked_ts)}` : 'still missing');
const GAP_KIND = { undecryptable: 'could not be decrypted', unavailable: 'was not delivered to this device',
  view_once: 'is view-once, which WhatsApp shows on the phone only' };

/** One line of list_unreadable. There is no sender and no text: neither is stored. */
export function renderGapList(gaps) {
  if (!gaps.length) return '(none)';
  return gaps.map(g => `[${fmtTime(g.ts)}] ${oneLine(g.chat_name || g.chat_jid.split('@')[0])} [${oneLine(g.chat_jid)}] #${oneLine(g.id)}: ` +
    `${GAP_KIND[g.kind] || 'unreadable'} — ${gapState(g)}`).join('\n');
}

export function renderMessage(m, { showChat = false } = {}) {
  // A place in the transcript where a message arrived that this device could not read.
  if (m.gap) return `[${fmtTime(m.ts)}] ⚠ a message here ${GAP_KIND[m.kind] || 'could not be read'} (#${oneLine(m.id)}, ${gapState(m)})`;
  const who = m.from_me ? 'You' : oneLine(m.sender_name || m.sender_jid?.split('@')[0] || 'unknown');
  const bits = [`[${fmtTime(m.ts)}]`];
  if (showChat) bits.push(`(${oneLine(m.chat_name || m.chat_jid.split('@')[0])})`);
  bits.push(`${who} #${oneLine(m.id)}`);

  let body = indentBody(m.text || '');
  if (m.kind !== 'text') {
    const tag = `${ICON[m.kind] || '📎'} ${oneLine(m.kind)}${m.media_mime ? ` ${oneLine(m.media_mime)}` : ''}${m.media_name ? ` "${oneLine(m.media_name)}"` : ''}`;
    body = body ? `${tag} — ${body}` : tag;
    if (m.media_path) body += ` (downloaded: ${oneLine(m.media_path)})`;
  }
  if (m.quoted_id) body = `↩︎#${oneLine(m.quoted_id)} ${body}`;
  return `${bits.join(' ')}: ${body}`;
}

/** Largest transcript handed back in one answer, in characters. */
export const MAX_TRANSCRIPT = 200_000;

export function renderTranscript(messages, { showChat = false, maxChars = MAX_TRANSCRIPT } = {}) {
  if (!messages.length) return '(no messages)';
  const lines = [];
  let used = 0;
  for (const [i, m] of messages.entries()) {
    let line = renderMessage(m, { showChat });
    if (used + line.length > maxChars) {
      const room = Math.max(0, maxChars - used);
      if (room > 200) lines.push(`${line.slice(0, room)}\n    │ [message cut: ${line.length - room} more characters]`);
      const left = messages.length - i - (room > 200 ? 1 : 0);
      if (left > 0) lines.push(`[${left} more message(s) not shown: output limit reached. Ask for a smaller range.]`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

export function renderChatList(chats) {
  if (!chats.length) return '(no chats matched)';
  return chats.map(c => {
    const preview = oneLine(c.last_text || '').replace(/\s+/g, ' ').slice(0, 70);
    return `${c.is_group ? '👥' : '👤'} ${oneLine(c.name || c.jid.split('@')[0])}  [${c.jid}]\n` +
           `   last: ${relative(c.last_ts)} · ${c.n_messages} stored${c.unread ? ` · ${c.unread} unread` : ''}` +
           (preview ? `\n   "${preview}"` : '');
  }).join('\n');
}
