/**
 * The one place the WhatsApp socket is configured. Besides the usual options
 * this closes the ways Baileys itself would transmit on the account's behalf:
 *
 *  - Re-sending. A "retry receipt" asks a client to send a message again.
 *    Baileys keeps every message it receives in a cache and would re-send one
 *    of them — to a person or a whole group, as the account owner — to anyone
 *    who asks with the right message id. Here the cache is off and getMessage()
 *    has nothing to offer.
 *  - Sending anything at all. Every outgoing message passes through
 *    patchMessageBeforeSending(). Here that is a gate which refuses everything
 *    except the one request described next.
 *  - Asking the phone. When this device cannot read a message, the owner's own
 *    phone can be asked for a copy. That request is a <message> stanza — the
 *    only one this bridge can produce — addressed to the account's own number
 *    and to nobody else. Baileys is never allowed to send it on its own: the
 *    cache it consults answers "already asked" for every id. Only
 *    createPhoneResend().ask() opens the way, for one message at a time, under
 *    an hourly limit, and the gate lets through exactly that request, once.
 *    WA_MCP_PHONE_RESEND=0 removes even this: the gate then refuses everything.
 *  - Presence. Baileys sends a <presence> stanza whenever the stored account
 *    name looks different from the one in a credentials update — which is
 *    every update that does not mention a name. Updates are completed with the
 *    current name before Baileys sees them, so the only presence ever sent is
 *    the "unavailable" one on connect.
 */
import makeWASocket, { Browsers, jidNormalizedUser, makeCacheableSignalKeyStore, proto } from 'baileys';

const HistoryFull = proto.HistorySync.HistorySyncType.FULL;
const PEER_REQUEST = proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE;
const PLACEHOLDER_RESEND = proto.Message.PeerDataOperationRequestType.PLACEHOLDER_MESSAGE_RESEND;

export const refuseToSend = () => { throw new Error('outbound message blocked: this bridge is read-only'); };

/** Requests to the owner's phone allowed per hour, across reconnects. */
export const PHONE_ASKS_PER_HOUR = 20;
/** The phone may answer late (it was offline); its answer is accepted for this long. */
const ANSWER_WINDOW_MS = 24 * 3600_000;
const REMEMBERED_MAX = 500;
const HOUR_MS = 3600_000;

const plain = o => o !== null && typeof o === 'object' && Object.getPrototypeOf(o) === Object.prototype;
/** True when `o` is a plain object whose fields that carry a value are exactly `keys`. */
const hasExactly = (o, keys) => plain(o) &&
  Object.keys(o).filter(k => o[k] !== undefined).sort().join('\n') === [...keys].sort().join('\n');
const KEY_FIELDS = ['remoteJid', 'fromMe', 'id', 'participant'];
const sameKey = (a, b) => plain(a) && Object.keys(a).every(k => KEY_FIELDS.includes(k)) && KEY_FIELDS.every(k => a[k] === b[k]);

/**
 * The message key inside a "send me this message again" request to the owner's
 * phone — or null when `m` is anything else, or that request with anything added.
 */
function resendRequestKey(m) {
  if (!hasExactly(m, ['protocolMessage'])) return null;
  const p = m.protocolMessage;
  if (!hasExactly(p, ['peerDataOperationRequestMessage', 'type']) || p.type !== PEER_REQUEST) return null;
  const r = p.peerDataOperationRequestMessage;
  if (!hasExactly(r, ['peerDataOperationRequestType', 'placeholderMessageResendRequest']) ||
      r.peerDataOperationRequestType !== PLACEHOLDER_RESEND) return null;
  const list = r.placeholderMessageResendRequest;
  if (!Array.isArray(list) || list.length !== 1 || !hasExactly(list[0], ['messageKey'])) return null;
  return plain(list[0].messageKey) ? list[0].messageKey : null;
}

/**
 * Everything about asking the owner's phone for a message this device could
 * not read. One instance lives for the whole process, so the hourly limit and
 * the list of what was asked survive reconnects.
 *
 *   cache     what Baileys consults (placeholderResendCache)
 *   gateFor   what every outgoing message passes through (patchMessageBeforeSending)
 *   ask       the only way a request is ever made
 *
 * With `enabled: false` nothing can be asked and the gate refuses everything.
 */
export function createPhoneResend({ enabled = true, perHour = PHONE_ASKS_PER_HOUR, now = Date.now } = {}) {
  const sent = [];             // times of the requests made in the last hour
  const asked = new Map();     // message id -> { data, at }: the phone's answer is believed for these ids only
  const inFlight = new Map();  // message id -> the one request being sent right now

  function forget() {
    const t = now();
    while (sent.length && t - sent[0] >= HOUR_MS) sent.shift();
    for (const [id, a] of asked) {
      if (t - a.at < ANSWER_WINDOW_MS && asked.size <= REMEMBERED_MAX) break;
      asked.delete(id);
    }
  }

  const cache = Object.freeze({
    /**
     * Baileys reads this at two moments. Before sending a request, a value
     * means "already asked, do not send". When the phone answers, the value is
     * the record the answer is merged into. For an id this bridge did not ask
     * about, both get an empty record: Baileys never sends on its own, and an
     * answer nobody asked for becomes a message without a chat or an id, which
     * is not stored.
     */
    get: async id => {
      const f = inFlight.get(id);
      if (f?.opening) { f.opening = false; return undefined; }    // the request ask() is starting at this very moment
      const a = asked.get(id);
      return a ? { ...a.data } : {};
    },
    set: async (id, data) => {
      const f = inFlight.get(id);
      if (!f || f.registered || data !== f.data) return;          // only ask() can register a request
      f.registered = true;
      asked.set(id, { data, at: now() });
    },
    // Records expire here (forget), not on Baileys' schedule: a phone that answers late is still believed.
    del: async () => {},
    flushAll: async () => {},
  });

  /**
   * The gate for one socket. `me` returns the account's own JID. Lets through
   * the request ask() is sending — in the two forms Baileys passes it (as is,
   * and wrapped for the account's own devices), each once, addressed to the
   * account's own number only — and refuses every other message.
   */
  const gateFor = me => (enabled ? (message, recipients) => {
    let own = '';
    try { own = jidNormalizedUser(me() || '') || ''; } catch { /* not linked */ }
    let inner = message, form = 'direct';
    if (plain(message) && message.deviceSentMessage !== undefined) {
      const d = message.deviceSentMessage;
      if (!hasExactly(message, ['deviceSentMessage']) || !hasExactly(d, ['destinationJid', 'message']) || d.destinationJid !== own) refuseToSend();
      inner = d.message; form = 'wrapped';
    }
    const key = resendRequestKey(inner);
    const f = key && typeof key.id === 'string' ? inFlight.get(key.id) : null;
    if (!own || !f || !f.registered || f[form] || !sameKey(key, f.key)) refuseToSend();
    if (!Array.isArray(recipients) || recipients.length !== 1 || recipients[0] !== own) refuseToSend();
    f[form] = true;
    return message;
  } : refuseToSend);

  /**
   * Ask the owner's phone for one message this device could not read.
   * @param request  the socket's own requestPlaceholderResend
   * @param stub     the unreadable message as Baileys reported it (key and envelope, no content)
   * @returns 'asked' | 'off' | 'invalid' | 'duplicate' | 'limit' | 'failed'
   */
  async function ask(request, stub) {
    if (!enabled || typeof request !== 'function') return 'off';
    const k = stub?.key;
    if (typeof k?.id !== 'string' || !k.id || k.id.length > 256 ||
        typeof k.remoteJid !== 'string' || !k.remoteJid || k.remoteJid.length > 256) return 'invalid';
    forget();
    if (asked.has(k.id) || inFlight.has(k.id)) return 'duplicate';
    if (sent.length >= perHour) return 'limit';
    const key = { remoteJid: k.remoteJid, fromMe: !!k.fromMe, id: k.id,
      participant: typeof k.participant === 'string' && k.participant ? k.participant : undefined };
    // What the phone's answer is merged into: the envelope the server delivered, so
    // the phone supplies the content and cannot move the message to another chat.
    const data = { key: k, messageTimestamp: stub.messageTimestamp, pushName: stub.pushName,
      participant: stub.participant, verifiedBizName: stub.verifiedBizName };
    const f = { key, data, opening: true, registered: false, direct: false, wrapped: false };
    sent.push(now());
    inFlight.set(k.id, f);
    try {
      const pending = request(key, data);     // Baileys reads the cache before this call returns
      f.opening = false;
      const id = await pending;
      return typeof id === 'string' && id !== 'RESOLVED' && f.direct ? 'asked' : 'failed';
    } catch { return 'failed'; }
    finally { inFlight.delete(k.id); }
  }

  return Object.freeze({ enabled, cache, gateFor, ask });
}

/** Strict mode: nothing is ever asked, nothing is ever sent. */
const neverAskThePhone = createPhoneResend({ enabled: false });

/**
 * Options that decide what the socket may transmit. Exported so tests can assert them.
 * `agent` is set only when WhatsApp is reached through a proxy (proxy.js); it decides
 * the route of the connection and has no part in what is sent over it.
 */
export function socketOptions({ auth, logger, version = null, fullHistory = false, phone = neverAskThePhone, agent = null }) {
  return {
    ...(version ? { version } : {}),
    ...(agent ? { agent } : {}),
    logger,
    auth: { creds: auth.creds, keys: makeCacheableSignalKeyStore(auth.keys, logger) },
    browser: Browsers.ubuntu('Chrome'),
    // A passive extra device: announced as unavailable, the phone keeps its
    // notifications, delivery acknowledgements go out as "inactive".
    markOnlineOnConnect: false,
    syncFullHistory: fullHistory,
    shouldSyncHistoryMessage: ({ syncType }) => fullHistory || syncType !== HistoryFull,
    generateHighQualityLinkPreview: false,
    // Nothing to re-send, ever (see above).
    enableRecentMessageCache: false,
    getMessage: async () => undefined,
    patchMessageBeforeSending: phone.gateFor(() => auth.creds?.me?.id),
    placeholderResendCache: phone.cache,
  };
}

/**
 * Complete every credentials update with the stored identity, so Baileys never
 * sees a "name change" and never announces one.
 */
export function quietPresence(raw, creds) {
  const emit = raw.ev.emit.bind(raw.ev);
  raw.ev.emit = (event, data) => {
    if (event === 'creds.update' && data && typeof data === 'object') {
      if (data.me && typeof data.me === 'object') creds.me = { ...(creds.me || {}), ...data.me };
      if (creds.me) data = { ...data, me: creds.me };
    }
    return emit(event, data);
  };
  return raw;
}

/**
 * @param auth    { creds, keys } from the auth store
 * @param phone   createPhoneResend() instance shared by every socket of this process; default: strict
 * @param agent   the proxy tunnel (proxy.js) when WA_MCP_PROXY=1; otherwise nothing, and the connection is direct
 * @param extra   test-only overrides (loopback endpoint, timeouts); the bridge passes none
 */
export function makeBridgeSocket(auth, { logger, version, fullHistory, phone = neverAskThePhone, agent = null, extra = {} } = {}) {
  const raw = makeWASocket({ ...extra, ...socketOptions({ auth, logger, version, fullHistory, phone, agent }) });
  // Taken here, before lockDown() (wa.js) replaces every function on the socket.
  // From now on it is reachable only through phone.ask().
  const request = raw.requestPlaceholderResend;
  raw.askPhoneToResend = stub => phone.ask(request, stub);
  return quietPresence(raw, auth.creds);
}
