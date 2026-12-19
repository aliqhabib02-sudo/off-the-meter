// Stand-in for Baileys in daemon tests. Protobuf and JID helpers are the real
// ones; the socket, the auth state and the media download are fakes driven by
// $WA_FAKE_DIR/script.json. Nothing in this file opens a connection.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

export * from 'baileys';                         // resolves to the real package from here

const DIR = process.env.WA_FAKE_DIR;
const log = line => fs.appendFileSync(path.join(DIR, 'log'), line + '\n');
const script = () => { try { return JSON.parse(fs.readFileSync(path.join(DIR, 'script.json'), 'utf8')); } catch { return []; } };

const SENDING = ['sendMessage', 'relayMessage', 'readMessages', 'sendReceipt', 'sendReceipts', 'sendPresenceUpdate',
  'presenceSubscribe', 'chatModify', 'updateMediaMessage', 'sendNode', 'query', 'logout', 'updateProfileStatus'];

let sockets = 0;
export default function makeWASocket(config) {
  const n = ++sockets;
  const HistoryFull = 2;
  let patch = 'returns';
  try { config.patchMessageBeforeSending({ conversation: 'x' }, []); } catch { patch = 'throws'; }
  log(`socket ${n} ${JSON.stringify({
    markOnlineOnConnect: config.markOnlineOnConnect, syncFullHistory: config.syncFullHistory, version: config.version ?? null,
    browser: config.browser, linkPreview: config.generateHighQualityLinkPreview,
    syncsFull: config.shouldSyncHistoryMessage({ syncType: HistoryFull }), syncsRecent: config.shouldSyncHistoryMessage({ syncType: 3 }),
    recentMessageCache: config.enableRecentMessageCache, patchMessageBeforeSending: patch,
    cachedGroupMetadata: typeof config.cachedGroupMetadata, endpoint: config.waWebSocketUrl ?? null,
    agent: config.agent ? 'set' : 'none',
  })}`);
  config.getMessage({ remoteJid: 'x', id: 'y' }).then(v => log(`getMessage ${v === undefined ? 'undefined' : 'VALUE'}`));
  // What Baileys asks before requesting a re-send from the phone: any value means "already requested".
  config.placeholderResendCache.get('any').then(v => log(`askPhone ${v ? 'never' : 'POSSIBLE'}`));

  const ev = new EventEmitter();
  const sock = { ev, user: { id: '15550009999:7@s.whatsapp.net', name: 'Assistant' }, authState: { creds: config.auth.creds }, ws: {} };
  for (const name of SENDING) sock[name] = () => { log(`SENT ${name}`); };
  // Baileys' requestPlaceholderResend, step for step, with the relay replaced by a log line.
  sock.requestPlaceholderResend = async (messageKey, msgData) => {
    if (await config.placeholderResendCache.get(messageKey?.id)) { log(`PHONE already ${messageKey?.id}`); return undefined; }
    await config.placeholderResendCache.set(messageKey?.id, msgData || true);
    await new Promise(r => setTimeout(r, 50));
    if (!(await config.placeholderResendCache.get(messageKey?.id))) return 'RESOLVED';
    const me = '15550009999@s.whatsapp.net';
    const message = { protocolMessage: { peerDataOperationRequestMessage: { placeholderMessageResendRequest: [{ messageKey }], peerDataOperationRequestType: 4 }, type: 16 } };
    try {
      await config.patchMessageBeforeSending(message, [me]);
      await config.patchMessageBeforeSending({ deviceSentMessage: { destinationJid: me, message }, messageContextInfo: undefined }, [me]);
    } catch (e) { log(`PHONE refused ${messageKey?.id}`); throw e; }
    log(`PHONE asked ${messageKey?.id} to ${me} keys=${Object.keys(messageKey).filter(k => messageKey[k] !== undefined).sort().join('+')}`);
    return 'FAKE-REQUEST-ID';
  };
  sock.groupMetadata = async jid => { log(`groupMetadata ${jid}`); return { subject: 'Riverside Fit-out' }; };
  sock.requestPairingCode = async phone => { log(`requestPairingCode ${phone}`); return 'FAKE-CODE'; };
  sock.end = () => { log(`end ${n}`); };

  let closed = false;
  for (const step of script()[n - 1] || []) {
    setTimeout(() => {
      if (closed) return;
      if (step.close !== undefined) {
        closed = true;
        ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: step.close === null ? new Error('lost') : { output: { statusCode: step.close }, message: 'closed' } } });
      } else if (step.transport !== undefined) {
        // The shape the library gives an error of the WebSocket, TLS or the tunnel under them (socket.js, mapWebSocketError):
        // its own wrapper with a status of its own making (500 unless it knows better), the cause in `data`.
        closed = true;
        const cause = Object.assign(new Error(step.transport.http ? `Unexpected server response: ${step.transport.http}` : 'ZZTRANSPORTDETAILZZ'), step.transport.code ? { code: step.transport.code } : {});
        ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: step.transport.http >= 400 ? step.transport.http : 500 }, message: `WebSocket Error (${cause.message})`, data: cause } } });
      } else if (step.linked) {
        Object.assign(config.auth.creds, { me: { id: '15550009999:7@s.whatsapp.net' }, account: { details: 'x' } });
      } else if (step.throw) {
        ev.emit(step.throw, { get messages() { throw new Error('ZZSECRETERRORZZ payload'); }, type: 'notify' });
      } else ev.emit(step.emit[0], step.emit[1]);
    }, step.at).unref?.();
  }
  return sock;
}

export async function useMultiFileAuthState(dir) {
  let creds = {};
  try { creds = JSON.parse(fs.readFileSync(path.join(dir, 'creds.json'), 'utf8')); } catch { /* unlinked */ }
  log(`auth ${creds.me && creds.account ? 'linked' : creds.me ? 'half-linked' : 'unlinked'}`);
  return { state: { creds, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => { log('saveCreds'); } };
}

export const makeCacheableSignalKeyStore = keys => keys;

export async function downloadMediaMessage() {
  // The bridge fetches media itself (src/media.js). If this is ever called, a test fails on the log line.
  log('SENT downloadMediaMessage');
  throw new Error('downloadMediaMessage must not be used');
}
