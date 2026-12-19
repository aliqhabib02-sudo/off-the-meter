// The one message the bridge may send — a request to the account's own phone for a
// message this device could not read — and the proof that the way it opens lets
// nothing else through. No socket here: Baileys' part is played by a function that
// follows its requestPlaceholderResend() step for step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proto } from 'baileys';
import { useFreshEnv, GROUP, ALICE, BOB, T0, msg, textMsg, unreadableMsg } from './helpers.js';

useFreshEnv();
const { createPhoneResend, refuseToSend, socketOptions, PHONE_ASKS_PER_HOUR } = await import('../src/socket.js');
const store = await import('../src/db.js');
const { recordMessages, recordHistory } = await import('../src/ingest.js');
const { gapOf } = await import('../src/extract.js');
const { createFollowUp } = await import('../src/gaps.js');
const { renderTranscript, renderGapList } = await import('../src/format.js');

const OWN = '15550009999@s.whatsapp.net';
const ME = () => '15550009999:7@s.whatsapp.net';
const PEER_REQUEST = proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE;
const RESEND = proto.Message.PeerDataOperationRequestType.PLACEHOLDER_MESSAGE_RESEND;
const HISTORY = proto.Message.PeerDataOperationRequestType.HISTORY_SYNC_ON_DEMAND;
const CIPHERTEXT = proto.WebMessageInfo.StubType.CIPHERTEXT;

const requestFor = messageKey => ({ protocolMessage: {
  peerDataOperationRequestMessage: { placeholderMessageResendRequest: [{ messageKey }], peerDataOperationRequestType: RESEND },
  type: PEER_REQUEST } });
const wrapped = (message, destinationJid = OWN) => ({ deviceSentMessage: { destinationJid, message }, messageContextInfo: message.messageContextInfo });

/**
 * Baileys' requestPlaceholderResend, without the socket: consult the cache, register,
 * consult again, build the request, hand it to the gate the way relayMessage does.
 * `relay(message, gate)` stands for relayMessage; the default does what Baileys does.
 */
function baileys(phone, gate, relay) {
  const calls = [];
  const send = relay ?? ((message, g) => { g(message, [OWN]); g(wrapped(message), [OWN]); return 'REQUEST-ID'; });
  const request = async (messageKey, msgData) => {
    if (await phone.cache.get(messageKey?.id)) return undefined;             // "already requested resend"
    await phone.cache.set(messageKey?.id, msgData || true);
    await new Promise(r => setImmediate(r));                                 // (two seconds, in Baileys)
    if (!(await phone.cache.get(messageKey?.id))) return 'RESOLVED';
    const id = send(requestFor(messageKey), gate);
    calls.push(messageKey.id);
    return id;
  };
  return { request, calls };
}

const stub = unreadableMsg;

test('strict mode: the gate is the unconditional refusal, nothing can be asked, and the default socket is strict', async () => {
  const phone = createPhoneResend({ enabled: false });
  assert.equal(phone.gateFor(ME), refuseToSend);
  const b = baileys(phone, phone.gateFor(ME));
  assert.equal(await phone.ask(b.request, stub({ id: 'S1' })), 'off');
  assert.deepEqual(b.calls, []);
  // Whatever Baileys asks the cache, the answer is "already requested".
  assert.ok(await phone.cache.get('S1'));
  assert.equal(await b.request({ remoteJid: GROUP, fromMe: false, id: 'S1', participant: ALICE }), undefined);
  assert.deepEqual(b.calls, []);
  const o = socketOptions({ auth: { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, logger: { child() { return this; }, trace() {}, debug() {}, info() {}, warn() {}, error() {} } });
  assert.equal(o.patchMessageBeforeSending, refuseToSend, 'a socket built without a phone-resend controller cannot send');
});

test('one request passes the gate: the one ask() is sending, in the two forms Baileys uses, once each, to the owner\'s number', async () => {
  const phone = createPhoneResend();
  const gate = phone.gateFor(ME);
  const seen = [];
  const b = baileys(phone, gate, (message, g) => {
    seen.push(g(message, [OWN]) === message);
    const w = wrapped(message);
    seen.push(g(w, [OWN]) === w);
    // A second pass of either form — a replay inside the same call — is refused.
    assert.throws(() => g(message, [OWN]), /read-only/);
    assert.throws(() => g(wrapped(message), [OWN]), /read-only/);
    return 'REQUEST-ID';
  });
  const s = stub({ id: 'M1' });
  assert.equal(await phone.ask(b.request, s), 'asked');
  assert.deepEqual(seen, [true, true], 'the message is passed through unchanged');
  assert.deepEqual(b.calls, ['M1']);
  // What passed encodes to the request and nothing else.
  const key = { remoteJid: GROUP, fromMe: false, id: 'M1', participant: ALICE };
  const onWire = proto.Message.toObject(proto.Message.decode(proto.Message.encode(wrapped(requestFor(key))).finish()));
  assert.deepEqual(onWire, { deviceSentMessage: { destinationJid: OWN, message: { protocolMessage: { type: PEER_REQUEST,
    peerDataOperationRequestMessage: { peerDataOperationRequestType: RESEND, placeholderMessageResendRequest: [{ messageKey: key }] } } } } });
  // Once ask() has returned the gate is shut again, even for the very same request.
  assert.throws(() => gate(requestFor(key), [OWN]), /read-only/);
  assert.throws(() => gate(wrapped(requestFor(key)), [OWN]), /read-only/);
});

test('while a request is in flight, the gate still refuses everything that is not exactly that request to exactly that number', async () => {
  const phone = createPhoneResend();
  const gate = phone.gateFor(ME);
  const key = { remoteJid: GROUP, fromMe: false, id: 'M2', participant: ALICE };
  const good = () => requestFor({ ...key });
  const pdo = m => m.protocolMessage.peerDataOperationRequestMessage;
  const refused = [];
  const tryAll = (message, g) => {
    const attempts = {
      'a text to the group': [{ conversation: 'hello' }, [GROUP]],
      'a text to the owner': [{ conversation: 'hello' }, [OWN]],
      'the request, to a contact': [good(), [ALICE]],
      'the request, to the group': [good(), [GROUP]],
      'the request, to the owner and a contact': [good(), [OWN, ALICE]],
      'the request, to the owner twice': [good(), [OWN, OWN]],
      'the request, to another device of the owner': [good(), ['15550009999:3@s.whatsapp.net']],
      'the request, to nobody': [good(), []],
      'the request, with no recipient list (group path)': [good(), undefined],
      'the request with text added': [{ ...good(), conversation: 'hello' }, [OWN]],
      'the request with an extended text added': [{ ...good(), extendedTextMessage: { text: 'hello' } }, [OWN]],
      'the request with context info': [{ ...good(), messageContextInfo: { messageSecret: Buffer.alloc(32) } }, [OWN]],
      'a different protocol message (revoke)': [{ protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key } }, [OWN]],
      'the request with a revoke key added': [(() => { const m = good(); m.protocolMessage.key = key; return m; })(), [OWN]],
      'a history request to the phone': [(() => { const m = good(); pdo(m).peerDataOperationRequestType = HISTORY; return m; })(), [OWN]],
      'the request with a history request added': [(() => { const m = good(); pdo(m).historySyncOnDemandRequest = { chatJid: GROUP, onDemandMsgCount: 50 }; return m; })(), [OWN]],
      'two messages asked for at once': [(() => { const m = good(); pdo(m).placeholderMessageResendRequest.push({ messageKey: { ...key, id: 'OTHER' } }); return m; })(), [OWN]],
      'a different message id': [requestFor({ ...key, id: 'OTHER' }), [OWN]],
      'the same id in a different chat': [requestFor({ ...key, remoteJid: BOB }), [OWN]],
      'the same id from a different sender': [requestFor({ ...key, participant: BOB }), [OWN]],
      'the same id marked as the owner\'s own': [requestFor({ ...key, fromMe: true }), [OWN]],
      'a key with an extra field': [requestFor({ ...key, server_id: '1' }), [OWN]],
      'wrapped for another destination': [wrapped(good(), ALICE), [OWN]],
      'wrapped, to a contact': [wrapped(good()), [ALICE]],
      'wrapped twice': [wrapped(wrapped(good())), [OWN]],
      'wrapped with context info': [{ ...wrapped(good()), messageContextInfo: { messageSecret: Buffer.alloc(32) } }, [OWN]],
      'wrapped with text beside it': [{ ...wrapped(good()), conversation: 'hello' }, [OWN]],
      'a class instance instead of a plain object': [proto.Message.create(good()), [OWN]],
      'nothing': [null, [OWN]],
    };
    for (const [what, [m, to]] of Object.entries(attempts)) {
      try { g(m, to); refused.push(`PASSED: ${what}`); } catch (e) { assert.match(e.message, /read-only/, what); refused.push(what); }
    }
    g(message, [OWN]); g(wrapped(message), [OWN]);       // and after all that, the real one still goes through
    return 'REQUEST-ID';
  };
  const b = baileys(phone, gate, tryAll);
  assert.equal(await phone.ask(b.request, stub({ id: 'M2' })), 'asked');
  assert.equal(refused.length, 29);
  assert.deepEqual(refused.filter(r => r.startsWith('PASSED')), []);
});

test('an unlinked socket, or one whose own number is unknown, sends nothing even for an approved request', async () => {
  for (const me of [() => undefined, () => '', () => { throw new Error('no creds'); }]) {
    const phone = createPhoneResend();
    const b = baileys(phone, phone.gateFor(me));
    assert.equal(await phone.ask(b.request, stub({ id: 'U1' })), 'failed');
    assert.deepEqual(b.calls, []);
  }
});

test('Baileys cannot ask the phone on its own: not for an unknown message, not while or after the bridge asks about one', async () => {
  const phone = createPhoneResend();
  const gate = phone.gateFor(ME);
  const b = baileys(phone, gate);
  const key = { remoteJid: GROUP, fromMe: false, id: 'M3', participant: ALICE };
  // Its own automatic call, as made for every unreadable message.
  assert.equal(await b.request(key), undefined);
  assert.equal(await b.request(key, { key }), undefined);
  assert.deepEqual(b.calls, []);
  // The bridge asks; a call from Baileys racing with it gets nowhere and adds nothing.
  const [mine, theirs] = await Promise.all([phone.ask(b.request, stub({ id: 'M3' })), b.request(key, { key })]);
  assert.equal(mine, 'asked');
  assert.equal(theirs, undefined);
  assert.deepEqual(b.calls, ['M3'], 'one request, not two');
  assert.equal(await b.request(key), undefined, 'afterwards it is "already requested"');
  assert.deepEqual(b.calls, ['M3']);
  // Registering a request through the cache directly does not open the gate.
  await phone.cache.set('M4', { key: { ...key, id: 'M4' } });
  assert.throws(() => gate(requestFor({ ...key, id: 'M4' }), [OWN]), /read-only/);
  // Nor can anything but ask() decide which envelope the phone's answer will be put in.
  const s5 = stub({ id: 'M5' });
  const asking = phone.ask(b.request, s5);
  await phone.cache.set('M5', { key: { remoteJid: BOB, fromMe: false, id: 'M5' } });
  assert.equal(await asking, 'asked');
  assert.deepEqual((await phone.cache.get('M5')).key, s5.key);
});

test('one request per message, at most 20 an hour, counted across sockets; a failed request is not repeated', async () => {
  assert.equal(PHONE_ASKS_PER_HOUR, 20);
  let t = 1_800_000_000_000;
  const phone = createPhoneResend({ now: () => t });
  const first = baileys(phone, phone.gateFor(ME)), second = baileys(phone, phone.gateFor(ME));     // two sockets: before and after a reconnect
  const results = [];
  for (let i = 0; i < 25; i++) results.push(await phone.ask((i % 2 ? second : first).request, stub({ id: `H${i}` })));
  assert.deepEqual(results.slice(0, 20), Array(20).fill('asked'));
  assert.deepEqual(results.slice(20), Array(5).fill('limit'));
  assert.equal(first.calls.length + second.calls.length, 20);
  assert.equal(await phone.ask(first.request, stub({ id: 'H3' })), 'duplicate');
  t += 59 * 60_000;
  assert.equal(await phone.ask(first.request, stub({ id: 'H20' })), 'limit', 'still inside the hour');
  t += 2 * 60_000;
  assert.equal(await phone.ask(first.request, stub({ id: 'H20' })), 'asked');
  assert.equal(await phone.ask(first.request, stub({ id: 'H3' })), 'duplicate', 'never twice for one message');
  for (const bad of [null, {}, { key: {} }, { key: { id: 'x' } }, { key: { remoteJid: GROUP, id: '' } }, { key: { remoteJid: GROUP, id: 'x'.repeat(300) } }]) {
    assert.equal(await phone.ask(first.request, bad), 'invalid');
  }
  // A socket that dies mid-request: counted, not retried, nothing left open.
  const dead = async () => { throw new Error('Connection Closed'); };
  assert.equal(await phone.ask(dead, stub({ id: 'D1' })), 'failed');
  const gate = phone.gateFor(ME);
  assert.throws(() => gate(requestFor({ remoteJid: GROUP, fromMe: false, id: 'D1', participant: ALICE }), [OWN]), /read-only/);
});

test('the phone\'s answer is merged into the envelope the server delivered; an answer nobody asked for has no envelope at all', async () => {
  let t = 1_800_000_000_000;
  const phone = createPhoneResend({ now: () => t });
  const b = baileys(phone, phone.gateFor(ME));
  const s = stub({ id: 'A1', from: BOB });
  assert.equal(await phone.ask(b.request, s), 'asked');
  // What Baileys does when the answer arrives: read the record, put the phone's content on it.
  const record = await phone.cache.get('A1');
  assert.deepEqual(record.key, s.key);
  record.message = { conversation: 'recovered' };
  assert.equal((await phone.cache.get('A1')).message, undefined, 'each read is a fresh copy');
  await phone.cache.del('A1');
  assert.deepEqual((await phone.cache.get('A1')).key, s.key, 'a late or repeated answer is still matched to the same envelope');
  // Not asked: an empty record, so the "answer" becomes a message with no chat and no id.
  const nobody = await phone.cache.get('NEVER-ASKED');
  assert.deepEqual(nobody, {});
  nobody.message = { conversation: 'planted' };
  assert.equal(recordMessages([nobody], { live: true }).size, 0);
  assert.equal(store.stats().messages, 0);
  // After a day the record is gone and an answer is no longer believed.
  t += 25 * 3600_000;
  await phone.ask(b.request, stub({ id: 'A2' }));
  assert.deepEqual(await phone.cache.get('A1'), {});
});

/* ------------------------------------------------- counting what could not be read */

test('an unreadable live message is noted with chat, id, time and reason — and nothing else', () => {
  const noted = [];
  const onGap = (wa, gap) => noted.push(gap.id);
  recordMessages([
    stub({ id: 'G1', ts: T0 + 10 }),
    stub({ id: 'G2', ts: T0 + 20, why: 'Message absent from node' }),
    { ...msg({ id: 'G3', ts: T0 + 30 }), key: { remoteJid: GROUP, id: 'G3', fromMe: false, participant: ALICE, isViewOnce: true }, message: undefined },
    stub({ id: 'G4', chat: BOB, from: BOB, ts: T0 + 40, name: 'Bob' }),
    textMsg('readable', { id: 'OK1', ts: T0 + 50 }),
  ], { live: true, onGap });
  assert.deepEqual(noted, ['G1', 'G2', 'G3', 'G4']);
  const rows = store.db.prepare('SELECT * FROM gaps ORDER BY ts').all();
  assert.deepEqual(rows.map(r => ({ ...r })), [
    { chat_jid: GROUP, id: 'G1', ts: T0 + 10, kind: 'undecryptable', asked_ts: null, resolved_ts: null },
    { chat_jid: GROUP, id: 'G2', ts: T0 + 20, kind: 'unavailable', asked_ts: null, resolved_ts: null },
    { chat_jid: GROUP, id: 'G3', ts: T0 + 30, kind: 'view_once', asked_ts: null, resolved_ts: null },
    { chat_jid: BOB, id: 'G4', ts: T0 + 40, kind: 'undecryptable', asked_ts: null, resolved_ts: null },
  ]);
  assert.deepEqual(store.db.prepare('PRAGMA table_info(gaps)').all().map(c => c.name), ['chat_jid', 'id', 'ts', 'kind', 'asked_ts', 'resolved_ts']);
  // Not a word of it anywhere else: no message row, no sender, no error text.
  assert.deepEqual(store.db.prepare('SELECT id FROM messages').all().map(r => r.id), ['OK1']);
  const dump = JSON.stringify(store.db.prepare('SELECT * FROM gaps').all()) + JSON.stringify(store.db.prepare("SELECT * FROM messages WHERE id != 'OK1'").all());
  assert.ok(!/Bad MAC|absent from node|Alice|15550001111/.test(dump), 'neither the failure text nor the sender is kept');
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM contacts").get().n, 1, 'no contact is created from an unreadable message (the one here wrote OK1)');
  const s = store.stats();
  assert.deepEqual([s.unreadable, s.unreadable_missing], [4, 4]);
});

test('what is not counted: history batches, repeats, status and channel traffic, device-to-device traffic, readable messages', () => {
  const before = store.stats().unreadable;
  const noted = [];
  recordMessages([stub({ id: 'G1' })], { live: true, onGap: (w, g) => noted.push(g.id) });                    // the sender tried again, still unreadable
  recordMessages([stub({ id: 'OK1' })], { live: true, onGap: (w, g) => noted.push(g.id) });                   // already stored readable
  recordMessages([stub({ id: 'N1' })], { onGap: (w, g) => noted.push(g.id) });                                // not live
  recordMessages([
    stub({ id: 'N2', chat: 'status@broadcast' }),
    stub({ id: 'N3', chat: '120363000000000009@newsletter' }),
    { ...stub({ id: 'N4', chat: '15550009999@s.whatsapp.net', from: '15550009999@s.whatsapp.net' }), category: 'peer' },
    { ...stub({ id: 'N5' }), messageStubType: proto.WebMessageInfo.StubType.GROUP_CREATE },
    { key: { id: 'N6' }, messageStubType: CIPHERTEXT },
    { messageStubType: CIPHERTEXT },
    null,
  ], { live: true, onGap: (w, g) => noted.push(g.id) });
  assert.deepEqual(noted, []);
  assert.equal(store.stats().unreadable, before);
  assert.equal(gapOf(textMsg('hello')), null);
  assert.equal(gapOf({ ...stub({ id: 'X' }), message: { conversation: 'hello' } }), null, 'a message with content is not a gap');
});

test('when the message turns up readable — from the sender or from the phone — the note is closed, and the transcript shows what is still missing', async () => {
  recordMessages([textMsg('here it is after all', { id: 'G1', ts: T0 + 10 })], { live: true });
  const g1 = store.gapState(GROUP, 'G1');
  assert.ok(g1.resolved_ts >= T0);
  assert.equal(store.gapState(GROUP, 'G2').resolved_ts, null);
  assert.deepEqual([store.stats().unreadable, store.stats().unreadable_missing], [4, 3]);
  await recordHistory({ messages: [textMsg('from history', { id: 'G2', ts: T0 + 20 })] });
  assert.ok(store.gapState(GROUP, 'G2').resolved_ts, 'a history copy closes it too');
  assert.equal(store.stats().unreadable_missing, 2);

  assert.deepEqual(store.listGaps({ state: 'missing' }).map(g => g.id), ['G4', 'G3']);
  assert.deepEqual(store.listGaps({ chat_jid: GROUP }).map(g => g.id), ['G3', 'G2', 'G1']);
  assert.deepEqual(store.listGaps({ state: 'recovered', since: T0 + 15 }).map(g => g.id), ['G2']);
  const list = renderGapList(store.listGaps({}));
  assert.match(list, /^\[2025-06-15 15:07\] 15550002222 \[15550002222@s\.whatsapp\.net\] #G4: could not be decrypted — still missing$/m);
  assert.match(list, /#G3: is view-once, which WhatsApp shows on the phone only — still missing$/m);
  assert.match(list, /#G1: could not be decrypted — recovered \d{4}-\d\d-\d\d \d\d:\d\d$/m);

  const lines = renderTranscript([...store.getMessages({ chat_jid: GROUP }), ...store.listGaps({ chat_jid: GROUP, state: 'missing' }).map(g => ({ ...g, gap: true }))]
    .sort((a, b) => a.ts - b.ts)).split('\n');
  assert.deepEqual(lines.map(l => l.replace(/^\[[^\]]+\] /, '')), [
    'Alice #G1: here it is after all',
    'Alice #G2: from history',
    '⚠ a message here is view-once, which WhatsApp shows on the phone only (#G3, still missing)',
    'Alice #OK1: readable',
  ]);
});

test('follow-up: after a pause the phone is asked once for what is still missing — never for view-once, recovered or erased messages', async () => {
  let t = Date.now();
  const asked = [];
  const answers = [];
  const follow = createFollowUp({ store, perHour: 3, delayMs: 8000, retryMs: 60_000, now: () => t,
    ask: async s => { asked.push(s.key.id); return answers.shift() ?? 'asked'; } });
  const live = ms => recordMessages(ms, { live: true, onGap: (wa, gap) => follow.add(wa, gap) });
  const recent = Math.floor(t / 1000) - 60;
  live([stub({ id: 'F1', ts: recent }), stub({ id: 'F2', ts: recent }), stub({ id: 'F3', ts: recent, why: 'Message absent from node' }),
    { key: { remoteJid: GROUP, id: 'F4', fromMe: false, participant: ALICE, isViewOnce: true }, messageTimestamp: recent }]);
  assert.equal(follow.waiting, 3, 'the view-once message is counted but never queued');
  await follow.run();
  assert.deepEqual(asked, [], 'not before the sender has had time to send it again');
  live([textMsg('second attempt worked', { id: 'F2', ts: recent })]);
  t += 8001;
  await follow.run();
  assert.deepEqual(asked, ['F1', 'F3']);
  assert.ok(store.gapState(GROUP, 'F1').asked_ts && store.gapState(GROUP, 'F3').asked_ts);
  assert.equal(store.gapState(GROUP, 'F2').asked_ts, null);
  assert.equal(follow.waiting, 0);
  // The stub handed over holds a key and an envelope; there is no content to hold.
  live([stub({ id: 'F5', ts: recent })]);
  t += 8001;
  answers.push('offline');
  await follow.run();
  assert.deepEqual(asked, ['F1', 'F3', 'F5']);
  assert.equal(follow.waiting, 1, 'kept while the bridge is disconnected');
  assert.equal(store.gapState(GROUP, 'F5').asked_ts, null);
  await follow.run();
  assert.deepEqual(asked, ['F1', 'F3', 'F5', 'F5'], 'tried again once connected');
  assert.ok(store.gapState(GROUP, 'F5').asked_ts);
  asked.length = 0;
  // Three were asked within the hour (counted in the database, so a restart changes nothing): the fourth waits.
  live([stub({ id: 'F6', ts: recent }), stub({ id: 'F7', ts: Math.floor(t / 1000) - 15 * 86_400 })]);
  t += 8001;
  await follow.run();
  assert.deepEqual(asked, [], 'the hourly limit holds');
  assert.equal(follow.waiting, 2);
  assert.equal(store.gapsAskedSince(Math.floor(t / 1000) - 3600), 3);
  store.db.prepare('UPDATE gaps SET asked_ts = asked_ts - 4000 WHERE asked_ts IS NOT NULL').run();
  await follow.run();
  assert.deepEqual(asked, ['F6'], 'asked once the hour has passed; the 15-day-old one is too old to ask about');
  assert.equal(follow.waiting, 0);
  assert.equal(store.gapState(GROUP, 'F7').asked_ts, null);
  // A failed request is not repeated.
  live([stub({ id: 'F8', ts: recent })]);
  t += 8001; answers.push('failed');
  store.db.prepare('UPDATE gaps SET asked_ts = asked_ts - 4000 WHERE asked_ts IS NOT NULL').run();
  await follow.run(); await follow.run();
  assert.deepEqual(asked.filter(id => id === 'F8'), ['F8']);
  assert.equal(store.gapState(GROUP, 'F8').asked_ts, null);
});

test('the list of notes is bounded: the oldest are dropped past 10,000', () => {
  const before = store.stats().unreadable;
  store.transaction(() => { for (let i = 0; i < 10_050; i++) store.recordGap({ id: `B${i}`, chat_jid: GROUP, sender_jid: ALICE, ts: T0 + 1000 + i, kind: 'undecryptable' }); });
  assert.ok(before > 0);
  assert.equal(store.stats().unreadable, 10_000);
  assert.equal(store.gapState(GROUP, 'B10049').kind, 'undecryptable');
  assert.equal(store.gapState(GROUP, 'G1'), null, 'the oldest went first');
});
