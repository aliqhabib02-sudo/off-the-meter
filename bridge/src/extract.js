import { getContentType, proto } from 'baileys';
import { normJid, isGroup, isMultiSender, isPerson } from './jid.js';

const WRAPPERS = ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2',
  'viewOnceMessageV2Extension', 'documentWithCaptionMessage', 'editedMessage'];

/** Peel off the envelope types WhatsApp nests real content inside. */
export function unwrap(message) {
  let m = message;
  for (let i = 0; i < 6 && m; i++) {
    const w = WRAPPERS.find(k => m[k]?.message);
    if (!w) break;
    m = m[w].message;
  }
  return m;
}

const MEDIA_KINDS = {
  imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio',
  documentMessage: 'document', stickerMessage: 'sticker', ptvMessage: 'video_note',
};

/** A non-negative integer no larger than `max`, or 0. Protobuf 64-bit values arrive as Long objects. */
const num = (v, max = Number.MAX_SAFE_INTEGER) => {
  const n = v == null ? 0 : typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v);
  return Number.isFinite(n) && n > 0 && n <= max ? Math.floor(n) : 0;
};
/** Seconds since 1970. A timestamp from the future is the sender's invention; use the arrival time instead. */
const timestamp = v => {
  const now = Math.floor(Date.now() / 1000);
  const t = num(v, 1e15);
  return t > now + 86_400 ? now : t;
};
/** Sender-controlled strings are stored only as bounded strings, never as objects. */
const str = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : null);

/**
 * Flatten a Baileys WAMessage into a DB row, or null if it carries nothing
 * a human would see (protocol/receipt/key-distribution traffic).
 */
export function flatten(waMsg, opts = {}) {
  // Anything a sender can put on the wire may arrive here; a message that
  // cannot be understood is skipped, it never takes the bridge down.
  try { return flattenUnsafe(waMsg, opts); } catch { return null; }
}

/** Where a message belongs and who sent it, from its key alone. Null when the key is unusable. */
function envelope(waMsg, meJid) {
  const key = waMsg?.key;
  if (typeof key?.remoteJid !== 'string' || typeof key.id !== 'string' || !key.remoteJid || !key.id) return null;
  if (key.id.length > 256 || key.remoteJid.length > 256) return null;
  const chat_jid = normJid(key.remoteJid);
  const from_me = !!key.fromMe;
  // Groups, status updates and channels: the chat is not the sender.
  const multi = isMultiSender(chat_jid);

  // WhatsApp addresses a person by phone JID or by hidden id (LID) and puts
  // the other one, when it shares it, in an "alt" field. Both are kept so a
  // blocklist entry for either address applies.
  let sender_jid, sender_alt = null, chat_alt = null;
  if (multi) {
    const ids = [...new Set([key.participant, key.participantAlt, key.participantPn, key.participantLid,
      waMsg.participant, chat_jid.endsWith('@g.us') ? null : key.remoteJidAlt].map(jidOrNull).filter(Boolean))];
    sender_jid = from_me ? (meJid ? normJid(meJid) : null) : ids[0] ?? null;
    if (!from_me) sender_alt = ids[1] ?? null;
  } else {
    sender_jid = from_me ? (meJid ? normJid(meJid) : null) : chat_jid;
    chat_alt = jidOrNull(key.remoteJidAlt) ?? jidOrNull(key.senderPn) ?? jidOrNull(key.senderLid);
    if (chat_alt === chat_jid) chat_alt = null;
  }
  return { key, chat_jid, chat_alt, sender_jid, sender_alt, from_me };
}

function flattenUnsafe(waMsg, { meJid } = {}) {
  const inner = unwrap(waMsg?.message);
  if (!inner) return null;
  const type = getContentType(inner);
  if (!type || type === 'protocolMessage' || type === 'senderKeyDistributionMessage' ||
      type === 'messageContextInfo' || type === 'reactionMessage' && !inner.reactionMessage?.text) return null;
  const where = envelope(waMsg, meJid);
  if (!where) return null;
  const { key, chat_jid, chat_alt, sender_jid, sender_alt, from_me } = where;
  const body = inner[type] || {};

  let kind = MEDIA_KINDS[type] || 'text';
  let text = null, media_mime = null, media_name = null;

  switch (type) {
    case 'conversation':          text = inner.conversation; break;
    case 'extendedTextMessage':   text = body.text; break;
    case 'imageMessage': case 'videoMessage': case 'ptvMessage':
      text = body.caption || null; media_mime = body.mimetype; break;
    case 'audioMessage':
      media_mime = body.mimetype; kind = body.ptt ? 'voice' : 'audio'; break;
    case 'documentMessage':
      text = body.caption || null; media_mime = body.mimetype; media_name = body.fileName; break;
    case 'stickerMessage':        media_mime = body.mimetype; break;
    case 'locationMessage': case 'liveLocationMessage':
      kind = 'location';
      text = `${body.degreesLatitude},${body.degreesLongitude}${body.name ? ' — ' + body.name : ''}`; break;
    case 'contactMessage':
      kind = 'contact'; text = body.displayName || null; break;
    case 'contactsArrayMessage':
      kind = 'contact'; text = (body.contacts || []).map(c => c.displayName).filter(Boolean).join(', '); break;
    case 'reactionMessage':
      kind = 'reaction'; text = body.text || null; break;
    case 'pollCreationMessage': case 'pollCreationMessageV2': case 'pollCreationMessageV3':
      kind = 'poll';
      text = [body.name, ...(body.options || []).map(o => '• ' + o.optionName)].filter(Boolean).join('\n'); break;
    case 'listMessage':   kind = 'list'; text = body.description || body.title || null; break;
    case 'buttonsMessage':kind = 'buttons'; text = body.contentText || null; break;
    default:
      kind = kind === 'text' ? type.replace(/Message$/, '').toLowerCase() : kind;
      text = body.text || body.caption || null;
  }

  const ctx = body.contextInfo || inner.messageContextInfo || null;
  const quoted_id = type === 'reactionMessage' ? body.key?.id : ctx?.stanzaId || null;

  const raw = MEDIA_KINDS[type] ? mediaHandle(key, type, body) : null;

  return {
    id: key.id,
    chat_jid,
    // The same chat / sender under its other identity (phone JID vs LID), for the blocklist.
    chat_alt,
    sender_alt,
    sender_jid: str(sender_jid, 256),
    sender_name: from_me ? null : str(waMsg.pushName, 256),
    from_me,
    ts: timestamp(waMsg.messageTimestamp),
    kind: str(kind, 64) || 'text',
    text: str(text, 100_000),
    quoted_id: str(quoted_id, 256),
    media_mime: str(media_mime, 128),
    media_name: str(media_name, 255),
    media_path: null,
    raw,
  };
}

const jidOrNull = v => (typeof v === 'string' && v.includes('@') && v.length <= 256 ? normJid(v) : null);

const UNREADABLE = proto.WebMessageInfo.StubType.CIPHERTEXT;
/** Baileys' marker for "the server delivered no copy of this message for this device". */
const NO_COPY = 'Message absent from node';

/**
 * A message that arrived but could not be read on this device, reduced to
 * what may be kept about it: the chat, the message id, the time and the
 * reason. Sender fields are returned for the blocklist only; they are not
 * stored. Null for everything else, including status updates, channels and
 * the device-to-device traffic between the owner's own devices.
 *
 * Three reasons: 'undecryptable' (it arrived encrypted and could not be
 * decrypted), 'unavailable' (the server delivered no copy for this device),
 * 'view_once' (a view-once message, which WhatsApp gives to the phone only).
 */
export function gapOf(waMsg, { meJid } = {}) {
  try {
    const viewOnce = waMsg?.key?.isViewOnce === true && waMsg.messageStubType == null;
    if (!viewOnce && waMsg?.messageStubType !== UNREADABLE) return null;
    if (waMsg.category === 'peer' || unwrap(waMsg.message)) return null;
    const where = envelope(waMsg, meJid);
    if (!where || !(isGroup(where.chat_jid) || isPerson(where.chat_jid))) return null;
    const { key, chat_jid, chat_alt, sender_jid, sender_alt, from_me } = where;
    return {
      id: key.id, chat_jid, chat_alt, sender_jid: str(sender_jid, 256), sender_alt, from_me,
      sender_name: from_me ? null : str(waMsg.pushName, 256),
      ts: timestamp(waMsg.messageTimestamp),
      kind: viewOnce ? 'view_once' : waMsg.messageStubParameters?.[0] === NO_COPY ? 'unavailable' : 'undecryptable',
    };
  } catch { return null; }
}

// Everything needed to fetch and decrypt one media file, and nothing else.
const HANDLE_FIELDS = ['url', 'directPath', 'mediaKey', 'mimetype', 'fileEncSha256', 'fileSha256', 'fileLength',
  'mediaKeyTimestamp', 'seconds', 'ptt', 'ptv', 'fileName', 'height', 'width', 'isAnimated', 'pageCount'];

/**
 * The stored handle for a media message. It is rebuilt from the few fields a
 * download needs, so the caption, the quoted message it replies to, forwarded
 * context, mentions and embedded thumbnails are not kept a second time in a
 * column the blocklist and the readers never look at.
 */
function mediaHandle(key, type, body) {
  try {
    const slim = {};
    for (const f of HANDLE_FIELDS) if (body[f] != null) slim[f] = body[f];
    const bytes = proto.WebMessageInfo.encode({
      key: { remoteJid: key.remoteJid, id: key.id, fromMe: !!key.fromMe },
      message: { [type]: slim },
    }).finish();
    return bytes.length <= 8192 ? bytes : null;
  } catch { return null; /* keep the row, lose the media handle */ }
}

/** Which key-derivation label each media type uses. */
const KEY_TYPE = { imageMessage: 'image', videoMessage: 'video', ptvMessage: 'video', audioMessage: 'audio',
  documentMessage: 'document', stickerMessage: 'sticker' };

/**
 * What is needed to download a stored message's attachment, or null. Every
 * field was written by the sender; media.js decides what may be done with it.
 */
export function mediaHandleOf(row) {
  if (!row?.raw) return null;
  try {
    const wa = proto.WebMessageInfo.decode(new Uint8Array(row.raw));
    const inner = unwrap(wa.message);
    const type = inner && Object.keys(KEY_TYPE).find(k => inner[k]);
    const body = type && inner[type];
    if (!body || !(body.mediaKey instanceof Uint8Array)) return null;
    return {
      keyType: KEY_TYPE[type],
      mediaKey: body.mediaKey,
      directPath: typeof body.directPath === 'string' ? body.directPath : null,
      url: typeof body.url === 'string' ? body.url : null,
      fileLength: num(body.fileLength),
    };
  } catch { return null; }
}
