// What does the pinned Baileys put on the wire, on its own, with this bridge's socket configuration?
//
// Strictly local, and nothing here is WhatsApp. The real Baileys socket is pointed at a WebSocket server on
// 127.0.0.1; the egress guard is installed in "this machine only" mode before Baileys is loaded, so no other
// destination is reachable even by mistake. The Noise handshake is never answered, so every frame the client
// writes is plaintext and is decoded with Baileys' own decoder. "Server" stanzas are injected in-process by
// emitting the events Baileys' frame reader would emit. The other parties are fake accounts created here, using
// Baileys' own Signal code. No account is paired and no message leaves the process.
//
// WIRE_MODE=bridge   the socket exactly as src/socket.js builds it, behind lockDown() — what the daemon runs by default
// WIRE_MODE=strict   the same with WA_MCP_PHONE_RESEND=0: the owner's phone is never asked either
// WIRE_MODE=control  a Baileys socket built the ordinary way, without this bridge's hardening — shows the harness sees the problems
// WIRE_MODE=proxy    as "bridge", with WA_MCP_PROXY=1: Baileys keeps its real address (wss://web.whatsapp.com) and gets
//                    there through the bridge's tunnel and a stand-in HTTP proxy on 127.0.0.1, which leads to the same
//                    local endpoint behind a throwaway TLS certificate. Shows the route changes and nothing else does.
//
// Prints one JSON line on stdout: { steps: { name: [stanza, ...] }, stored, logs, blocked }.
const MODE = ['control', 'strict', 'proxy'].includes(process.env.WIRE_MODE) ? process.env.WIRE_MODE : 'bridge';
const HARDENED = MODE !== 'control';
if (HARDENED) await import('../src/quiet.js');

const blocked = [];
const { installEgressGuard } = await import('../src/egress.js');
let fakeProxy = null, fakeOrigin = null, tunnel = null;
if (MODE === 'proxy') {
  // Loopback stays open here because the stand-in proxy and the endpoint behind it live in this very process.
  // In the bridge it is closed, and the proxy is reachable through the tunnel only (test/proxy.test.js).
  const { startFakeProxy, startFakeOrigin, TEST_CA } = await import('./fake-proxy.mjs');
  fakeOrigin = await startFakeOrigin((req, res) => { res.writeHead(426); res.end(); });
  fakeProxy = await startFakeProxy({ upstream: () => fakeOrigin.port });
  const conf = { host: '127.0.0.1', port: fakeProxy.port, authorization: null, source: 'HTTPS_PROXY' };
  const { connectToProxy } = installEgressGuard(what => blocked.push(String(what)), { whatsapp: true, loopback: true, proxy: conf });
  const { createTunnel } = await import('../src/proxy.js');
  tunnel = createTunnel({ proxy: conf, connectToProxy, ca: [TEST_CA], onBlock: what => blocked.push(String(what)) });
} else {
  installEgressGuard(what => blocked.push(String(what)), { whatsapp: false, loopback: true });
}

const { once } = await import('node:events');
const { setTimeout: sleep } = await import('node:timers/promises');
const { WebSocketServer } = await import('ws');
const { default: makeWASocket, Browsers, proto, makeCacheableSignalKeyStore, initAuthCreds, addTransactionCapability, Curve,
  generateSignalPubKey, encodeWAMessage, encodeBigEndian, decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren, unpadRandomMax16 } = await import('baileys');
const { makeLibSignalRepository } = await import('../node_modules/baileys/lib/Signal/libsignal.js');
const { makeBridgeSocket, createPhoneResend } = await import('../src/socket.js');
const { flatten, gapOf } = await import('../src/extract.js');
const { makeLogger } = await import('../src/log.js');
const { lockDown } = await import('../src/wa.js');

const now = () => String(Math.floor(Date.now() / 1000));
const logs = [];
const logger = makeLogger('warn', { write: line => { logs.push(String(line).trim()); } });
const silent = makeLogger('silent', { write() {} });

/* ---- the loopback endpoint: records what the client writes, answers nothing but IQs ---- */
const wire = [];
const fmt = n => {
  if (!n || typeof n !== 'object') return String(n);
  const a = Object.entries(n.attrs || {}).map(([k, v]) => `${k}="${v}"`).join(' ');
  const c = Array.isArray(n.content) ? n.content.map(fmt).join('') : n.content == null ? '' : `[${n.content.length ?? '?'} bytes]`;
  return `<${n.tag}${a ? ' ' + a : ''}${c ? `>${c}</${n.tag}>` : '/>'}`;
};
const wss = fakeOrigin ? new WebSocketServer({ server: fakeOrigin.server }) : new WebSocketServer({ host: '127.0.0.1', port: 0 });
if (!fakeOrigin) await once(wss, 'listening');
const port = fakeOrigin ? fakeOrigin.port : wss.address().port;
let chain = Promise.resolve(), sawHello = false, helloSeen;
const hello = new Promise(r => { helloSeen = r; });
wss.on('connection', s => s.on('message', data => { chain = chain.then(() => onBytes(Buffer.from(data))).catch(() => {}); }));
async function onBytes(buf) {
  if (buf[0] === 0x57 && buf[1] === 0x41) buf = buf.subarray(4);           // "WA" + version header
  while (buf.length >= 3) {
    const len = (buf[0] << 16) | buf.readUInt16BE(1); const payload = buf.subarray(3, 3 + len); buf = buf.subarray(3 + len);
    if (!sawHello) { sawHello = true; helloSeen(); continue; }              // Noise ClientHello, never answered
    const node = await decodeBinaryNode(payload);
    wire.push(node);
    if (node.tag === 'iq') answer(node);
  }
}

/* ---- the bridge side: credentials of an already linked companion device (generated here, linked to nothing) ---- */
const ME_PN = '15550001111', ME_LID = '199990001111', DEV = 7;
const creds = initAuthCreds();
creds.me = { id: `${ME_PN}:${DEV}@s.whatsapp.net`, lid: `${ME_LID}:${DEV}@lid`, name: 'Owner' };
creds.account = { details: Buffer.alloc(8), accountSignatureKey: Buffer.alloc(32), accountSignature: Buffer.alloc(64), deviceSignature: Buffer.alloc(64) };
creds.registered = true;
const mkStore = () => { const d = {}; return {
  get: async (type, ids) => { const o = {}; for (const id of ids) { const v = d[type]?.[id]; if (v != null) o[id] = v; } return o; },
  set: async data => { for (const t in data) { d[t] ??= {}; for (const id in data[t]) { if (data[t][id] === null) delete d[t][id]; else d[t][id] = data[t][id]; } } },
  _d: d }; };
const store = mkStore();

/* ---- fake parties ---- */
const mkParty = (pn, lid) => { const c = initAuthCreds(); const s = mkStore();
  const keys = addTransactionCapability(s, silent, { maxCommitRetries: 1, delayBetweenTriesMs: 10 });
  return { creds: c, store: s, repo: makeLibSignalRepository({ creds: c, keys }, silent, async () => []), pn, lid, nextPk: 1 }; };
const contact = mkParty('15550002222', '199990002222');      // another WhatsApp user
const member = mkParty('15550003333', '199990003333');       // another member of a shared group
const ownPhone = mkParty(ME_PN, ME_LID);                     // the owner's own phone
const partyFor = jid => { const u = jid.split('@')[0].split(':')[0]; return [contact, member, ownPhone].find(p => p.pn === u || p.lid === u); };
const CONTACT = `${contact.lid}@lid`, MEMBER = `${member.lid}@lid`, GROUP = '120363000000000001@g.us';
const BRIDGE_DEV_LID = `${ME_LID}:${DEV}@lid`;

const bundleNode = async (party, jid) => {
  const kp = Curve.generateKeyPair(); const id = party.nextPk++; await party.store.set({ 'pre-key': { [id]: kp } });
  const b = (tag, content) => ({ tag, attrs: {}, content });
  return { tag: 'user', attrs: { jid }, content: [
    b('registration', encodeBigEndian(party.creds.registrationId)), b('type', Buffer.from([5])),
    b('identity', Buffer.from(party.creds.signedIdentityKey.public)),
    b('skey', [b('id', encodeBigEndian(party.creds.signedPreKey.keyId, 3)), b('value', Buffer.from(party.creds.signedPreKey.keyPair.public)), b('signature', Buffer.from(party.creds.signedPreKey.signature))]),
    b('key', [b('id', encodeBigEndian(id, 3)), b('value', Buffer.from(kp.public))]) ] };
};

/* ---- minimal server behaviour: answer IQs so Baileys' own flows can proceed ---- */
let ws;
async function answer(node) {
  const { id, xmlns } = node.attrs; const first = Array.isArray(node.content) ? node.content[0] : undefined;
  let content;
  if (xmlns === 'encrypt' && first?.tag === 'count') content = [{ tag: 'count', attrs: { value: '3' } }];
  else if (xmlns === 'encrypt' && first?.tag === 'digest') content = [{ tag: 'digest', attrs: {} }];
  else if (xmlns === 'encrypt' && first?.tag === 'key') {
    const users = [];
    for (const u of getBinaryNodeChildren(first, 'user')) { const p = partyFor(u.attrs.jid); if (p) users.push(await bundleNode(p, u.attrs.jid)); }
    content = [{ tag: 'list', attrs: {}, content: users }];
  } else if (xmlns === 'usync') {
    const list = getBinaryNodeChild(first, 'list');
    content = [{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: getBinaryNodeChildren(list, 'user').map(u => {
      const mine = u.attrs.jid.startsWith(ME_PN) || u.attrs.jid.startsWith(ME_LID);
      const devs = [{ tag: 'device', attrs: { id: '0' } }, ...(mine ? [{ tag: 'device', attrs: { id: String(DEV), 'key-index': '1' } }] : [])];
      return { tag: 'user', attrs: { jid: u.attrs.jid }, content: [{ tag: 'devices', attrs: {}, content: [{ tag: 'device-list', attrs: {}, content: devs }] }] };
    }) }] }];
  } else if (xmlns === 'w:g2' && first?.tag === 'query') {
    content = [{ tag: 'group', attrs: { id: GROUP.split('@')[0], subject: 'Site team', creation: now(), creator: MEMBER, addressing_mode: 'lid' },
      content: [contact, member, ownPhone].map(p => ({ tag: 'participant', attrs: { jid: `${p.lid}@lid`, phone_number: `${p.pn}@s.whatsapp.net` } })) }];
  }
  setImmediate(() => ws.emit(`TAG:${id}`, { tag: 'iq', attrs: { id, type: 'result', from: 's.whatsapp.net' }, content }));
}

/* ---- the socket under test ---- */
// Test-only transport settings: the loopback endpoint, and no timeouts for a handshake and keep-alive that are never answered.
const extra = { waWebSocketUrl: `ws://127.0.0.1:${port}/ws/chat`, connectTimeoutMs: 10 * 60_000, keepAliveIntervalMs: 10 * 60_000 };
let raw;
if (MODE === 'proxy') {
  // No endpoint override: the library dials WhatsApp's real name, and only the agent decides where that leads.
  const { waWebSocketUrl, ...timeouts } = extra;
  raw = makeBridgeSocket({ creds, keys: store }, { logger, extra: timeouts, agent: tunnel.agent, phone: createPhoneResend({ perHour: 3 }) });
} else if (MODE === 'bridge') {
  // As bridge.js builds it, with a small hourly limit so the limit itself can be shown.
  raw = makeBridgeSocket({ creds, keys: store }, { logger, extra, phone: createPhoneResend({ perHour: 3 }) });
} else if (MODE === 'strict') {
  raw = makeBridgeSocket({ creds, keys: store }, { logger, extra, phone: createPhoneResend({ enabled: false }) });
} else {
  const HistoryFull = proto.HistorySync.HistorySyncType.FULL;
  raw = makeWASocket({
    ...extra, logger,
    auth: { creds, keys: makeCacheableSignalKeyStore(store, logger) },
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false, syncFullHistory: false,
    shouldSyncHistoryMessage: ({ syncType }) => syncType !== HistoryFull,
    generateHighQualityLinkPreview: false,
    getMessage: async () => undefined,
  });
}
ws = raw.ws;
const emitCreds = raw.ev.emit.bind(raw.ev);       // stands for Baileys' own internal creds.update emissions
const view = lockDown(raw);                       // what src/wa.js does before any other code sees the socket
const stored = [], stubs = new Map();
// `storable` and `gap` are the verdicts of the bridge's own extract.js: what ingest would store, and what it would only count.
view.ev.on('messages.upsert', u => { for (const m of u.messages) {
  if (m?.messageStubType && m.key?.id) stubs.set(m.key.id, m);
  stored.push({ chat: m?.key?.remoteJid ?? null, id: m?.key?.id ?? null, fromMe: !!m?.key?.fromMe,
    text: m?.message?.conversation ?? m?.message?.deviceSentMessage?.message?.conversation ?? null, stub: m?.messageStubType ?? null,
    storable: !!flatten(m), gap: gapOf(m)?.kind ?? null });
} });
await hello;

const settle = async (ms = 400) => { let n; do { n = wire.length; await sleep(ms); await chain; } while (wire.length !== n); };
const steps = {};
async function step(name, fn, wait) {
  const w0 = wire.length;
  let threw = null;
  try { await fn(); } catch (e) { threw = String(e?.message || e); }
  await settle(wait);
  steps[name] = wire.slice(w0).map(n => fmt(n).slice(0, 600));
  if (threw) steps[name].push(`STEP THREW ${threw}`);
}

const sessionTo = async party => {            // a peer opens a Signal session to the bridge device, using a pre-key the bridge uploaded
  if (party.hasSession) return;
  party.hasSession = true;
  const ids = Object.keys(store._d['pre-key'] || {});
  const pkId = ids[[contact, member, ownPhone].indexOf(party)]; const pk = store._d['pre-key'][pkId];
  await party.repo.injectE2ESession({ jid: BRIDGE_DEV_LID, session: { registrationId: creds.registrationId,
    identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
    signedPreKey: { keyId: creds.signedPreKey.keyId, publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public), signature: creds.signedPreKey.signature },
    preKey: { keyId: +pkId, publicKey: generateSignalPubKey(pk.public) } } });
};
const enc1 = async (party, message) => { const e = await party.repo.encryptMessage({ jid: BRIDGE_DEV_LID, data: encodeWAMessage(message) }); return { tag: 'enc', attrs: { v: '2', type: e.type }, content: e.ciphertext }; };
const retryReceipt = (attrs, id) => ({ tag: 'receipt', attrs: { ...attrs, id, type: 'retry', t: now() },
  content: [{ tag: 'retry', attrs: { count: '1', id, t: now(), v: '1' } }, { tag: 'registration', attrs: {}, content: encodeBigEndian(contact.creds.registrationId) }] });

/* ---------------------------------------------------------------------------------------------------------- */
await step('connect', async () => {
  ws.emit('CB:success', { tag: 'success', attrs: { t: now(), lid: creds.me.lid, props: '27', location: 'frc' } });
}, 700);

await step('credsUpdate', async () => {           // what Baileys emits on pre-key upload, account sync, history progress...
  emitCreds('creds.update', { accountSyncCounter: 1 });
  raw.ev.emit('creds.update', { lastPropHash: 'abc' });
});

const MSG1 = 'AC0000000000000000000001';
await step('message', async () => {               // a contact sends an ordinary 1:1 text
  await sessionTo(contact);
  ws.emit('CB:message', { tag: 'message', attrs: { from: CONTACT, id: MSG1, t: now(), type: 'text', notify: 'Mallory' },
    content: [await enc1(contact, { conversation: 'ZZ-TEXT-FROM-CONTACT-ZZ' })] });
});

await step('retryReceipt', async () => {          // the same contact asks the bridge to "re-send" the message the contact itself sent
  ws.emit('CB:receipt', retryReceipt({ from: CONTACT }, MSG1));
}, 900);

const MSG2 = 'AC0000000000000000000002';
await step('undecryptable', async () => {         // a message the bridge cannot decrypt
  ws.emit('CB:message', { tag: 'message', attrs: { from: CONTACT, id: MSG2, t: now(), type: 'text', notify: 'Mallory' },
    content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('33' + '00'.repeat(60), 'hex') }] });
}, 2600);

const MSG4 = 'AC0000000000000000000004';
await step('unavailable', async () => {           // WhatsApp's "this message is not available on this device" placeholder
  ws.emit('CB:message', { tag: 'message', attrs: { from: CONTACT, id: MSG4, t: now(), type: 'text', notify: 'Mallory' },
    content: [{ tag: 'unavailable', attrs: { type: 'view_once' } }] });
}, 2600);

/* ---- the one thing the bridge may send: a request to the owner's own phone, and what comes of it ---- */
const OWN = `${ME_PN}@s.whatsapp.net`;
const MSG5 = 'AC0000000000000000000005', MSG6 = 'AC0000000000000000000006', MSG7 = 'AC0000000000000000000007';
await step('noCopyForThisDevice', async () => {   // three messages the server delivered no copy of: Baileys would ask the phone by itself
  for (const id of [MSG5, MSG6, MSG7]) {
    ws.emit('CB:message', { tag: 'message', attrs: { from: CONTACT, id, t: now(), type: 'text', notify: 'Mallory' }, content: [{ tag: 'unavailable', attrs: {} }] });
  }
}, 2600);

const asks = {}, requests = [];
await step('askPhone', async () => {              // the bridge asks, through the one function it has for it
  if (!HARDENED) return;
  const w0 = wire.length;
  asks.undecryptable = await view.askPhoneToResend(stubs.get(MSG2));
  asks.unavailable = await view.askPhoneToResend(stubs.get(MSG5));
  asks.again = await view.askPhoneToResend(stubs.get(MSG2));                       // one request per message
  asks.nonsense = await view.askPhoneToResend({ key: { remoteJid: GROUP } });
  asks.third = await view.askPhoneToResend(stubs.get(MSG6));
  asks.overLimit = await view.askPhoneToResend(stubs.get(MSG7));                   // the hourly limit (3 in this harness)
  await settle();
  // Decrypt each request as the owner's phone would, to show exactly what was said and to whom.
  for (const n of wire.slice(w0).filter(n => n.tag === 'message')) {
    const enc = getBinaryNodeChild(n, 'enc');
    let said = null;
    try {
      const bytes = await ownPhone.repo.decryptMessage({ jid: `${ME_PN}:${DEV}@s.whatsapp.net`, type: enc.attrs.type, ciphertext: enc.content });
      said = proto.Message.toObject(proto.Message.decode(unpadRandomMax16(bytes)), { longs: Number });
    } catch (e) { said = { undecodable: String(e?.message || e) }; }
    requests.push({ attrs: n.attrs, children: n.content.map(c => c.tag), encAttrs: enc?.attrs, meta: getBinaryNodeChild(n, 'meta')?.attrs, said });
  }
}, 900);

await step('phoneRetryReceipt', async () => {     // the phone asks for the request to be sent again: nothing is
  if (!requests.length) return;
  ws.emit('CB:receipt', retryReceipt({ from: OWN }, requests[0].attrs.id));
}, 900);

const phoneAnswer = async (stanzaId, id, webMessage) => {       // the owner's phone answers a request (peer message between own devices)
  await sessionTo(ownPhone);
  const info = proto.WebMessageInfo.encode({ key: { remoteJid: CONTACT, fromMe: false, id }, messageTimestamp: Number(now()), ...webMessage }).finish();
  ws.emit('CB:message', { tag: 'message', attrs: { from: `${ME_LID}@lid`, id: `PEER${id.slice(-6)}`, t: now(), type: 'text', category: 'peer' },
    content: [await enc1(ownPhone, { protocolMessage: { type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
      peerDataOperationRequestResponseMessage: { stanzaId, peerDataOperationResult: [{ placeholderMessageResendResponse: { webMessageInfoBytes: info } }] } } })] });
};
await step('phoneAnswers', async () => {          // the answer to the request about MSG2
  await phoneAnswer(requests[0]?.attrs.id ?? 'CONTROLREQ', MSG2, { message: { conversation: 'ZZ-RECOVERED-FROM-PHONE-ZZ' } });
}, 700);

await step('unsolicitedAnswer', async () => {     // one of the owner's devices "answers" about a message nobody asked for
  await phoneAnswer('NOBODYASKED', 'AC00000000000000000000F1', { message: { conversation: 'ZZ-FORGED-AS-CONTACT-ZZ' } });
}, 700);
steps.asks = asks; steps.requests = requests;

await step('call', async () => {
  ws.emit('CB:call', { tag: 'call', attrs: { from: CONTACT, id: 'CALLSTANZA1', t: now() },
    content: [{ tag: 'offer', attrs: { 'call-id': 'CALL1', 'call-creator': CONTACT } }] });
});

const GMSG = 'AC00000000000000000000G1';
await step('groupMessage', async () => {          // another member posts in a shared group
  await sessionTo(member);
  const body = encodeWAMessage({ conversation: 'ZZ-TEXT-FROM-GROUP-MEMBER-ZZ' });
  const g = await member.repo.encryptGroupMessage({ group: GROUP, meId: MEMBER, data: body });
  const pk = await enc1(member, { senderKeyDistributionMessage: { groupId: GROUP, axolotlSenderKeyDistributionMessage: g.senderKeyDistributionMessage } });
  ws.emit('CB:message', { tag: 'message', attrs: { from: GROUP, participant: MEMBER, id: GMSG, t: now(), type: 'text', notify: 'Bob', addressing_mode: 'lid' },
    content: [pk, { tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: g.ciphertext }] });
});

await step('groupRetryReceipt', async () => {     // a different member asks the bridge to "re-send" that member's message to the group
  ws.emit('CB:receipt', retryReceipt({ from: GROUP, participant: CONTACT }, GMSG));
}, 900);

await step('ownMessage', async () => {            // the owner writes from their phone; the copy carries a different display name
  await sessionTo(ownPhone);
  ws.emit('CB:message', { tag: 'message', attrs: { from: `${ME_LID}@lid`, recipient: CONTACT, id: 'AC00000000000000000000D1', t: now(), type: 'text', notify: 'Owner New Name' },
    content: [await enc1(ownPhone, { deviceSentMessage: { destinationJid: CONTACT, message: { conversation: 'ZZ-TEXT-FROM-OWNER-PHONE-ZZ' } } })] });
});

await step('identityChange', async () => {        // the contact re-installed WhatsApp
  ws.emit('CB:notification', { tag: 'notification', attrs: { from: CONTACT, type: 'encrypt', id: 'NOTIF1', t: now() }, content: [{ tag: 'identity', attrs: {} }] });
}, 700);

await step('dirty', async () => {
  ws.emit('CB:ib,,dirty', { tag: 'ib', attrs: { from: 's.whatsapp.net' }, content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: now() } }] });
  ws.emit('CB:ib,,dirty', { tag: 'ib', attrs: { from: 's.whatsapp.net' }, content: [{ tag: 'dirty', attrs: { type: 'groups', timestamp: now() } }] });
});

await step('offline', async () => {
  ws.emit('CB:ib,,offline_preview', { tag: 'ib', attrs: { from: 's.whatsapp.net' }, content: [{ tag: 'offline_preview', attrs: { count: '3', message: '3' } }] });
});

await step('readReceiptFromContact', async () => { // the contact's phone reports having read something; nothing is owed in return
  ws.emit('CB:receipt', { tag: 'receipt', attrs: { from: CONTACT, id: 'AC00000000000000000000R1', type: 'read', t: now() } });
});

await step('view', async () => {                  // everything the rest of the bridge can reach
  const tries = {};
  for (const f of ['sendMessage', 'readMessages', 'sendPresenceUpdate', 'relayMessage', 'sendReceipt', 'sendReceipts', 'logout', 'query', 'sendNode',
    'chatModify', 'rejectCall', 'requestPlaceholderResend', 'sendPeerDataOperationMessage', 'fetchMessageHistory', 'sendRetryRequest', 'presenceSubscribe']) {
    try { await raw[f]?.(CONTACT, { text: 'x' }); tries[f] = typeof raw[f] === 'function' ? 'CALLABLE' : 'absent'; } catch (e) { tries[f] = /read-only/.test(e.message) ? 'refused' : `threw ${e.message}`; }
  }
  steps.viewCalls = tries;
  steps.viewShape = { keys: Object.keys(view).sort(), ev: Object.keys(view.ev).sort(), emit: typeof view.ev.emit };
});

const result = { mode: MODE, steps, stored, logs, blocked, name: creds.me.name,
  proxy: fakeProxy ? { asked: fakeProxy.lines(), endpoint: String(raw.ws?.url ?? '') } : null };
try { view.end(new Error('test over')); } catch { /* already closed */ }
wss.close();
if (fakeProxy) { await fakeProxy.close(); await fakeOrigin.close(); }
process.stdout.write(JSON.stringify(result) + '\n');
setTimeout(() => process.exit(0), 100);
