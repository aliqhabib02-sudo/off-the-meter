// The real, pinned Baileys socket — not a fake — driven over a loopback WebSocket
// (see wire-harness.mjs: nothing here is WhatsApp, nothing is paired, nothing
// leaves this machine). Every stanza the client writes is recorded and decoded.
//
// "bridge" is the socket exactly as src/socket.js + lockDown() build it by default.
// "strict" is the same with WA_MCP_PHONE_RESEND=0.
// "control" is a Baileys socket built the ordinary way, without this bridge's
// hardening: it must show the problems, otherwise this test would prove nothing.
// "proxy" is "bridge" with WA_MCP_PROXY=1: the library dials WhatsApp's real
// address and reaches the same local endpoint through the bridge's tunnel and
// a stand-in proxy. Only the route may differ.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ROOT, run } from './helpers.js';

const harness = path.join(ROOT, 'test/wire-harness.mjs');
let bridge, strict, control, proxied;

before(async () => {
  const go = mode => run([harness], { env: { WIRE_MODE: mode }, timeoutMs: 150_000 });
  const [b, s, c, p] = await Promise.all([go('bridge'), go('strict'), go('control'), go('proxy')]);
  const parse = r => { assert.equal(r.code, 0, r.stderr.slice(0, 2000)); return { ...JSON.parse(r.stdout.trim().split('\n').pop()), stdout: r.stdout, stderr: r.stderr }; };
  bridge = parse(b); strict = parse(s); control = parse(c); proxied = parse(p);
}, { timeout: 200_000 });

const OWN = '15550001111@s.whatsapp.net', OWN_LID = '199990001111@lid', CONTACT = '199990002222@lid';
const all = r => Object.entries(r.steps).filter(([k, v]) => Array.isArray(v) && k !== 'requests').flatMap(([, v]) => v);
const isMessage = s => /^<message[\s>]/.test(s);
const tag = s => /^<([\w:-]+)/.exec(s)?.[1] ?? s;
const attr = (s, name) => new RegExp(`^<[^>]*\\s${name}="([^"]*)"`).exec(s)?.[1];

for (const [name, get] of [['bridge', () => bridge], ['strict', () => strict], ['proxy', () => proxied]]) {
  test(`${name}: no call, no chat-state, no message to anyone else — only queries, acknowledgements and receipts`, () => {
    const r = get(), sent = all(r);
    assert.ok(sent.length >= 20, 'the harness recorded traffic');
    assert.deepEqual([...new Set(sent.map(tag))].sort(), name === 'strict' ? ['ack', 'ib', 'iq', 'presence', 'receipt'] : ['ack', 'ib', 'iq', 'message', 'presence', 'receipt']);
    assert.ok(!sent.some(s => /STEP THREW/.test(s)), sent.filter(s => /STEP THREW/.test(s)).join('\n'));
    // Every <message> the client ever wrote was produced by the bridge's own request, in that one step.
    for (const [step, stanzas] of Object.entries(r.steps)) {
      if (Array.isArray(stanzas) && step !== 'askPhone' && step !== 'requests') assert.ok(!stanzas.some(s => typeof s === 'string' && (isMessage(s) || /<enc[\s>]/.test(s))), `${step} wrote a message`);
    }
    // Queries only ask for things or maintain this device's own keys; none changes anything another user can see.
    const iq = sent.filter(s => tag(s) === 'iq').map(s => `${attr(s, 'type')} ${attr(s, 'xmlns')}`);
    const allowed = new Set(['get encrypt', 'set encrypt', 'set passive', 'get abt', 'get blocklist', 'get privacy', 'get w:g2', 'set urn:xmpp:whatsapp:dirty', 'get usync', 'get w:p']);
    for (const q of iq) assert.ok(allowed.has(q), `unexpected query: ${q}`);
    assert.deepEqual(r.blocked, [], 'Baileys attempted no connection other than its (loopback) socket');
  });
}

test('proxy (WA_MCP_PROXY=1): the proxy is asked once, for web.whatsapp.com:443, and what the library then writes is the same as without it, step for step', () => {
  assert.deepEqual(proxied.proxy.asked, ['CONNECT web.whatsapp.com:443 HTTP/1.1'], 'one tunnel, to WhatsApp\'s socket host, and no other request of any kind');
  assert.equal(proxied.proxy.endpoint, 'wss://web.whatsapp.com/ws/chat', 'the library was not pointed anywhere else: only the agent decided the route');
  assert.equal(bridge.proxy, null);
  assert.deepEqual(proxied.blocked, [], 'nothing tried to get out any other way');
  // Same steps, and in each step the same stanzas to the same addressees: the route has no part in what is sent.
  const shape = r => Object.fromEntries(Object.entries(r.steps).filter(([k, v]) => Array.isArray(v) && k !== 'requests')
    .map(([k, v]) => [k, v.map(s => [tag(s), attr(s, 'type') ?? '', attr(s, 'xmlns') ?? '', attr(s, 'to') ?? ''].join(' ')).sort()]));
  assert.deepEqual(shape(proxied), shape(bridge));
  assert.ok(Object.keys(shape(proxied)).length >= 15);
  assert.deepEqual(proxied.steps.asks, bridge.steps.asks);
  assert.deepEqual(proxied.steps.viewCalls, bridge.steps.viewCalls);
  const messages = all(proxied).filter(isMessage);
  assert.equal(messages.length, 3);
  for (const m of messages) { assert.equal(attr(m, 'to'), OWN); assert.equal(attr(m, 'category'), 'peer'); }
  // The three requests to the owner's phone, decrypted by the stand-in phone, are the same three (their stanza ids are random).
  const requests = r => r.steps.requests.map(({ attrs: { id, ...attrs }, ...rest }) => ({ attrs, ...rest }));
  assert.equal(requests(proxied).length, 3);
  assert.deepEqual(requests(proxied), requests(bridge));
  const received = r => r.stored.map(m => [m.chat, m.id, m.text ?? null, m.storable, m.gap?.kind ?? null]);
  assert.deepEqual(received(proxied), received(bridge), 'and the same messages come out the other side');
});

test('strict (WA_MCP_PHONE_RESEND=0): not one <message> is written, the phone is never asked, and its "answers" are ignored', () => {
  assert.equal(all(strict).filter(isMessage).length, 0);
  assert.deepEqual([...new Set(Object.values(strict.steps.asks))], ['off']);
  assert.deepEqual(strict.steps.askPhone, []);
  assert.deepEqual(strict.steps.requests, []);
  assert.ok(!strict.stored.some(m => m.storable && /RECOVERED|FORGED/.test(m.text ?? '')), 'nothing the phone "answered" would be stored');
});

test('bridge: the only <message> stanzas are the bridge\'s own requests to the owner\'s own phone — exactly one per message asked about', () => {
  assert.deepEqual(bridge.steps.asks, { undecryptable: 'asked', unavailable: 'asked', again: 'duplicate', nonsense: 'invalid', third: 'asked', overLimit: 'limit' });
  const messages = all(bridge).filter(isMessage);
  assert.equal(messages.length, 3, 'three requests were allowed, and three stanzas left');
  assert.deepEqual(messages, bridge.steps.askPhone.filter(isMessage));
  for (const s of messages) {
    assert.equal(attr(s, 'to'), OWN, 'addressed to the account\'s own number');
    assert.equal(attr(s, 'category'), 'peer');
    assert.equal(attr(s, 'participant'), undefined);
    assert.equal(attr(s, 'recipient'), undefined);
    assert.ok(!/<participants[\s>]|<to[\s>]/.test(s), 'no fan-out to other devices or people');
  }
  // What was said, decrypted with the fake phone's keys: the request and nothing else.
  const asked = ['AC0000000000000000000002', 'AC0000000000000000000005', 'AC0000000000000000000006'];
  assert.equal(bridge.steps.requests.length, 3);
  for (const [i, q] of bridge.steps.requests.entries()) {
    assert.deepEqual(q.attrs, { id: q.attrs.id, to: OWN, type: 'text', category: 'peer', push_priority: 'high_force' });
    assert.deepEqual(q.children, ['enc', 'device-identity', 'meta']);
    assert.deepEqual(q.meta, { appdata: 'default' });
    assert.deepEqual(q.said, { deviceSentMessage: { destinationJid: OWN, message: { protocolMessage: {
      type: 16,                                     // PEER_DATA_OPERATION_REQUEST_MESSAGE
      peerDataOperationRequestMessage: {
        peerDataOperationRequestType: 4,            // PLACEHOLDER_MESSAGE_RESEND
        placeholderMessageResendRequest: [{ messageKey: { remoteJid: CONTACT, fromMe: false, id: asked[i] } }],
      } } } } });
  }
  // The other steps of the request: one key query for the phone's own address, nothing else.
  const rest = bridge.steps.askPhone.filter(s => !isMessage(s));
  assert.deepEqual(rest.map(tag), ['iq']);
  assert.match(rest[0], /^<iq xmlns="encrypt" type="get"[^>]*><key><user jid="199990001111@lid"\/><\/key><\/iq>$/);
});

test('bridge: Baileys never asks the phone by itself, and a retry receipt for a request re-sends nothing', () => {
  // Three messages arrived without a copy for this device; stock Baileys asks the phone at once (see control).
  assert.deepEqual(bridge.steps.noCopyForThisDevice.map(tag), ['ack', 'ack', 'ack']);
  assert.ok(bridge.steps.phoneRetryReceipt.length >= 1);
  assert.ok(!bridge.steps.phoneRetryReceipt.some(s => isMessage(s) || /<enc[\s>]/.test(s)), bridge.steps.phoneRetryReceipt.join(' '));
});

test('bridge: the phone\'s answer is stored only for a message that was asked about, in the chat the server named', () => {
  const recovered = bridge.stored.filter(m => m.text === 'ZZ-RECOVERED-FROM-PHONE-ZZ');
  assert.deepEqual(recovered, [{ chat: CONTACT, id: 'AC0000000000000000000002', fromMe: false, text: 'ZZ-RECOVERED-FROM-PHONE-ZZ', stub: null, storable: true, gap: null }]);
  // An "answer" about a message nobody asked for: one of the owner's devices could otherwise plant a message as anyone.
  assert.ok(!bridge.stored.some(m => /FORGED/.test(m.text ?? '') || m.id === 'AC00000000000000000000F1'));
  assert.ok(!bridge.stored.some(m => m.storable && m.chat === null));
  // Each answer is acknowledged to the owner's own account with a delivery-level receipt, and nothing else.
  for (const step of ['phoneAnswers', 'unsolicitedAnswer']) {
    assert.deepEqual(bridge.steps[step].map(tag), ['receipt']);
    assert.equal(attr(bridge.steps[step][0], 'to'), OWN_LID);
    assert.equal(attr(bridge.steps[step][0], 'type'), 'peer_msg');
  }
});

test('bridge: unreadable messages are recognised by kind, and never as content', () => {
  const kinds = Object.fromEntries(bridge.stored.filter(m => m.gap).map(m => [m.id, m.gap]));
  assert.deepEqual(kinds, { AC0000000000000000000002: 'undecryptable', AC0000000000000000000004: 'view_once',
    AC0000000000000000000005: 'unavailable', AC0000000000000000000006: 'unavailable', AC0000000000000000000007: 'unavailable' });
  assert.ok(bridge.stored.filter(m => m.gap).every(m => !m.storable && m.text === null));
});

test('bridge: the only presence ever sent is "unavailable"; nothing announces a name, an online state or typing', () => {
  const presence = all(bridge).filter(s => tag(s) === 'presence');
  assert.equal(presence.length, 1);
  assert.equal(attr(presence[0], 'type'), 'unavailable');
  assert.deepEqual(bridge.steps.credsUpdate, [], 'credential updates are silent');
  assert.ok(!bridge.steps.ownMessage.some(s => tag(s) === 'presence'), 'the owner renaming themselves on their phone is not announced by the bridge');
  assert.equal(bridge.name, 'Owner New Name', 'the new name is still stored');
  assert.ok(!bridge.steps.dirty.some(s => tag(s) === 'presence'));
});

test('bridge: receipts are delivery-level only — never read, never played', () => {
  const receipts = all(bridge).filter(s => tag(s) === 'receipt');
  const types = [...new Set(receipts.map(s => attr(s, 'type') ?? '(none)'))].sort();
  // "peer_msg" acknowledges a message from the owner's own phone, and goes to the owner's own account only.
  assert.deepEqual(types, ['inactive', 'peer_msg', 'retry', 'sender']);
  assert.ok(receipts.filter(s => attr(s, 'type') === 'peer_msg').every(s => attr(s, 'to') === OWN_LID));
  assert.ok(!all(bridge).some(s => /^<receipt[^>]*type="(read|read-self|played|played-self)"/.test(s)));
  // A contact's own read receipt is acknowledged and nothing else.
  assert.deepEqual(bridge.steps.readReceiptFromContact.map(tag), ['ack']);
  assert.deepEqual(bridge.steps.call.map(tag), ['ack'], 'a call is acknowledged, not answered or rejected');
});

test('bridge: a "retry" receipt cannot make the account re-send anything, in a direct chat or a group', () => {
  for (const step of ['retryReceipt', 'groupRetryReceipt']) {
    assert.ok(bridge.steps[step].length >= 1, step);
    assert.ok(!bridge.steps[step].some(s => /<message[\s>]|<enc[\s>]/.test(s)), `${step}: ${bridge.steps[step].join(' ')}`);
    assert.ok(!bridge.steps[step].some(s => /xmlns="privacy"/.test(s) && /type="set"/.test(s)), 'no trusted-contact token is issued to the requester');
  }
  // The messages themselves were received and handed to the bridge.
  const texts = bridge.stored.map(m => m.text);
  assert.ok(texts.includes('ZZ-TEXT-FROM-CONTACT-ZZ') && texts.includes('ZZ-TEXT-FROM-GROUP-MEMBER-ZZ') && texts.includes('ZZ-TEXT-FROM-OWNER-PHONE-ZZ'));
});

test('bridge: an unreadable message gets the standard retry receipt, and Baileys does not message the phone about it', () => {
  for (const r of [bridge, strict]) {
    const sent = r.steps.undecryptable;
    assert.ok(sent.some(s => tag(s) === 'receipt' && attr(s, 'type') === 'retry'), 'the sender is asked to encrypt it again');
    assert.ok(!sent.some(s => /category="peer"/.test(s)));
    assert.ok(!r.steps.unavailable.some(s => /category="peer"|<message[\s>]/.test(s)));
  }
});

test('bridge: every sending function is refused and the rest of the code holds only the small view', () => {
  for (const r of [bridge, strict]) {
    for (const [name, outcome] of Object.entries(r.steps.viewCalls)) assert.equal(outcome, 'refused', name);
    assert.deepEqual(r.steps.viewShape, { keys: ['askPhoneToResend', 'end', 'ev', 'groupMetadata', 'requestPairingCode', 'user'], ev: ['off', 'on'], emit: 'undefined' });
  }
});

test('bridge: nothing reaches stdout or stderr, and log lines carry no id, number, key or message text', () => {
  for (const r of [bridge, strict]) {
    assert.equal(r.stdout.trim().split('\n').length, 1, 'stdout holds the harness result and nothing from Baileys or libsignal');
    assert.equal(r.stderr, '');
    assert.ok(r.logs.length >= 1, 'the logger was exercised');
    for (const line of r.logs) {
      assert.deepEqual(Object.keys(JSON.parse(line)).filter(k => !['level', 'time', 'msg', 'error', 'code'].includes(k)), [], line);
      assert.ok(!/199990|15550|AC0000|ZZ-|@|[0-9a-f]{16}|[A-Za-z0-9+/]{24,}/.test(line.replace(/"time":\d+/, '')), line);
    }
  }
});

test('control: a socket without the bridge\'s hardening shows every one of these problems, so the harness can see them', () => {
  const sent = all(control);
  // Re-sent as the account owner: the contact's own message back to them, and a member's message to the whole group.
  assert.ok(control.steps.retryReceipt.some(s => /^<message id="AC0000000000000000000001" to="199990002222@lid"/.test(s)));
  assert.ok(control.steps.groupRetryReceipt.some(s => /^<message id="AC00000000000000000000G1" to="120363000000000001@g\.us"/.test(s)));
  // Message stanzas to the owner's phone that nobody decided to send: Baileys asks by itself, for every unreadable message.
  assert.ok(control.steps.undecryptable.some(s => /^<message [^>]*category="peer"/.test(s)));
  assert.equal(control.steps.noCopyForThisDevice.filter(s => /^<message [^>]*category="peer"/.test(s)).length, 3);
  // A phone "answer" about a message nobody asked for is stored as if a contact had written it.
  assert.ok(control.stored.some(m => m.storable && m.chat === CONTACT && !m.fromMe && m.text === 'ZZ-FORGED-AS-CONTACT-ZZ'));
  // Presence without type "unavailable", including the account's new name.
  assert.ok(sent.filter(s => tag(s) === 'presence' && attr(s, 'type') !== 'unavailable').length >= 3);
  assert.ok(control.steps.ownMessage.some(s => /^<presence name="Owner New Name"/.test(s)));
  // Signal session state printed by libsignal.
  assert.ok(/Closing session|SessionEntry/.test(control.stdout), 'libsignal wrote session records to stdout');
  assert.ok(control.stdout.trim().split('\n').length > 1);
});
