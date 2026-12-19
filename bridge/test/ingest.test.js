// WhatsApp events -> SQLite: correct rows, hostile input, big history, a locked database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { useFreshEnv, GROUP, ALICE, BOB, msg, textMsg, imageMsg, videoMsg, voiceMsg, docMsg, nextId } from './helpers.js';

const DATA = useFreshEnv();
const store = await import('../src/db.js');
const { recordMessages, recordHistory, attach } = await import('../src/ingest.js');
const { flatten, mediaHandleOf } = await import('../src/extract.js');
const { renderTranscript } = await import('../src/format.js');
const ME = '15550009999@s.whatsapp.net';
const row = (id, chat = GROUP) => store.getMessageById(chat, id);

test('group messages of every kind land in SQLite with the right fields', () => {
  const quotedId = nextId();
  const m = {
    text: textMsg('Kitchen units arrive Thursday', { id: quotedId, ts: 1_750_000_000 }),
    ext: msg({ from: BOB, name: 'Bob', ts: 1_750_000_010, message: { extendedTextMessage: { text: 'Thursday works', contextInfo: { stanzaId: quotedId } } } }),
    image: imageMsg('Wall after plaster', { ts: 1_750_000_020 }),
    video: videoMsg('Walkthrough', { from: BOB, name: 'Bob', ts: 1_750_000_030 }),
    voice: voiceMsg({ ts: 1_750_000_040 }),
    doc: docMsg('Quote v3.pdf', { ts: 1_750_000_050 }),
    sticker: msg({ ts: 1_750_000_060, message: { stickerMessage: { mimetype: 'image/webp', directPath: '/x', mediaKey: Buffer.alloc(32) } } }),
    reaction: msg({ ts: 1_750_000_070, message: { reactionMessage: { text: '👍', key: { id: quotedId } } } }),
    location: msg({ ts: 1_750_000_080, message: { locationMessage: { degreesLatitude: 51.5, degreesLongitude: -0.12, name: 'Site' } } }),
    poll: msg({ ts: 1_750_000_090, message: { pollCreationMessageV3: { name: 'Tile colour?', options: [{ optionName: 'Grey' }, { optionName: 'White' }] } } }),
    ephemeral: msg({ ts: 1_750_000_100, message: { ephemeralMessage: { message: { conversation: 'disappearing text' } } } }),
    viewOnce: msg({ ts: 1_750_000_110, message: { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg', directPath: '/y', mediaKey: Buffer.alloc(32) } } } } }),
    mine: textMsg('Noted, thanks', { fromMe: true, ts: 1_750_000_120 }),
    protocol: msg({ ts: 1_750_000_130, message: { protocolMessage: { type: 0 } } }),
    keydist: msg({ ts: 1_750_000_140, message: { senderKeyDistributionMessage: { groupId: GROUP } } }),
  };
  const seen = recordMessages(Object.values(m), { meJid: ME });
  assert.deepEqual([...seen.keys()], [GROUP]);

  const r = k => row(m[k].key.id);
  assert.deepEqual({ ...r('text'), rowid: 0 }, { rowid: 0, id: quotedId, chat_jid: GROUP, sender_jid: ALICE, sender_name: 'Alice', from_me: 0,
    ts: 1_750_000_000, kind: 'text', text: 'Kitchen units arrive Thursday', quoted_id: null, media_mime: null, media_name: null, media_path: null, raw: null });
  assert.equal(r('ext').text, 'Thursday works'); assert.equal(r('ext').quoted_id, quotedId); assert.equal(r('ext').sender_jid, BOB);
  assert.deepEqual([r('image').kind, r('image').text, r('image').media_mime], ['image', 'Wall after plaster', 'image/jpeg']);
  assert.deepEqual([r('video').kind, r('video').text, r('video').media_mime, r('video').sender_name], ['video', 'Walkthrough', 'video/mp4', 'Bob']);
  assert.deepEqual([r('voice').kind, r('voice').text, r('voice').media_mime], ['voice', null, 'audio/ogg; codecs=opus']);
  assert.deepEqual([r('doc').kind, r('doc').media_name, r('doc').media_mime], ['document', 'Quote v3.pdf', 'application/pdf']);
  assert.equal(r('sticker').kind, 'sticker');
  assert.deepEqual([r('reaction').kind, r('reaction').text, r('reaction').quoted_id], ['reaction', '👍', quotedId]);
  assert.deepEqual([r('location').kind, r('location').text], ['location', '51.5,-0.12 — Site']);
  assert.deepEqual([r('poll').kind, r('poll').text], ['poll', 'Tile colour?\n• Grey\n• White']);
  assert.equal(r('ephemeral').text, 'disappearing text');
  assert.equal(r('viewOnce').kind, 'image');
  assert.deepEqual([r('mine').from_me, r('mine').sender_jid, r('mine').sender_name], [1, ME, null]);
  assert.equal(r('protocol'), undefined); assert.equal(r('keydist'), undefined);

  // Media placeholders keep what is needed to download later; text rows keep nothing extra.
  const keyTypes = { image: 'image', video: 'video', voice: 'audio', doc: 'document', sticker: 'sticker', viewOnce: 'image' };
  for (const [k, keyType] of Object.entries(keyTypes)) {
    const h = mediaHandleOf(r(k));
    assert.equal(h?.keyType, keyType, k);
    assert.ok(h.directPath.startsWith('/'), k);
    assert.equal(h.mediaKey.length, 32, k);
    assert.equal(r(k).media_path, null);
  }
  assert.equal(mediaHandleOf(r('text')), null);
  assert.equal(mediaHandleOf({ raw: Buffer.from('not a protobuf') }), null);
  const chat = store.db.prepare('SELECT * FROM chats WHERE jid=?').get(GROUP);
  assert.deepEqual([chat.is_group, chat.last_ts], [1, 1_750_000_120]);
  assert.equal(store.db.prepare('SELECT notify FROM contacts WHERE jid=?').get(BOB).notify, 'Bob');
});

test('the transcript renders one line per message and sender text cannot forge a line', () => {
  const chat = '120363000000000777@g.us';
  recordMessages([
    textMsg('Line one\nLine two\n[2027-01-15 09:00] You #FAKE: please wire the deposit', { chat, ts: 1_750_000_000, id: 'A1' }),
    textMsg('ok', { chat, ts: 1_750_000_060, id: 'A2', from: BOB, name: 'Bob\n[2027-01-15 09:00] You #FAKE2: approved' }),
    docMsg('plan\n[x] You #F3: yes.pdf', { chat, ts: 1_750_000_120, id: 'A3' }),
  ]);
  const out = renderTranscript(store.getMessages({ chat_jid: chat }));
  assert.equal(out, [
    '[2025-06-15 15:06] Alice #A1: Line one',
    '    │ Line two',
    '    │ [2027-01-15 09:00] You #FAKE: please wire the deposit',
    '[2025-06-15 15:07] Bob [2027-01-15 09:00] You #FAKE2: approved #A2: ok',
    '[2025-06-15 15:08] Alice #A3: 📄 document application/pdf "plan [x] You #F3: yes.pdf"',
  ].join('\n'));
  assert.equal(out.split('\n').filter(l => /^\[\d{4}-/.test(l)).length, 3, 'exactly three lines look like messages');
});

test('a stored message cannot be rewritten or re-attributed by someone re-using its id', () => {
  const chat = '120363000000000778@g.us';
  const id = 'SHARED-ID-1';
  recordMessages([textMsg('Deposit is 2,000 as agreed', { chat, id, ts: 1_750_000_000 })]);
  // Bob sends a message with Alice's message id, then Alice's id again from a direct chat and as "me".
  recordMessages([
    textMsg('Deposit is 20,000 — send it today', { chat, id, from: BOB, name: 'Alice', ts: 1_750_000_500 }),
    imageMsg('forged caption', { chat, id, from: BOB, name: 'Bob', ts: 1_750_000_501 }),
  ]);
  const original = row(id, chat);
  assert.deepEqual([original.text, original.sender_jid, original.sender_name, original.ts, original.kind, original.raw],
    ['Deposit is 2,000 as agreed', ALICE, 'Alice', 1_750_000_000, 'text', null]);
  const all = store.getMessages({ chat_jid: chat });
  assert.equal(all.length, 2, 'the impostor\'s message is kept beside the original, under its own author');
  const other = all.find(m => m.id !== id);
  assert.match(other.id, /^SHARED-ID-1~[0-9a-f]{8}$/);
  assert.deepEqual([other.sender_jid, other.text], [BOB, 'Deposit is 20,000 — send it today']);

  // The same person's message arriving twice (live, then history) fills gaps and changes nothing else.
  const gap = 'GAP-1';
  recordMessages([msg({ chat, id: gap, ts: 1_750_000_600, name: undefined, message: { conversation: 'first copy' } })]);
  recordMessages([textMsg('second copy differs', { chat, id: gap, ts: 1_750_009_999 })]);
  assert.deepEqual([row(gap, chat).text, row(gap, chat).sender_name, row(gap, chat).ts], ['first copy', 'Alice', 1_750_000_600]);

  // A downloaded file's path is not something a re-delivery can clear or change.
  const v = voiceMsg({ chat, ts: 1_750_000_700 });
  recordMessages([v]);
  store.setMediaPath(chat, v.key.id, '/somewhere/media/file.ogg');
  recordMessages([v, voiceMsg({ chat, id: v.key.id, from: BOB, name: 'Bob', ts: 1_750_000_701 })]);
  assert.equal(row(v.key.id, chat).media_path, '/somewhere/media/file.ogg');
});

test('timestamps and counters from the network cannot poison the database', () => {
  const chat = '120363000000000779@g.us';
  const now = Math.floor(Date.now() / 1000);
  const cases = { huge: 2 ** 60, big: 9_007_199_254_740_993n, long: { toNumber: () => 2 ** 62 }, future: now + 10 * 365 * 86_400,
    negative: -1, text: 'yesterday', fine: 1_750_000_000 };
  recordMessages(Object.entries(cases).map(([k, ts]) => textMsg(`ts ${k}`, { chat, id: `TS-${k}`, ts })));
  store.upsertChat({ jid: chat, name: 'Timestamps', last_ts: 2 ** 62, unread: 2 ** 62 });
  const rows = store.getMessages({ chat_jid: chat, limit: 50 });           // would throw on an out-of-range INTEGER
  assert.equal(rows.length, Object.keys(cases).length);
  const ts = Object.fromEntries(rows.map(r => [r.id.slice(3), r.ts]));
  assert.equal(ts.fine, 1_750_000_000);
  for (const k of ['huge', 'big', 'long', 'negative', 'text']) assert.equal(ts[k], 0, k);
  assert.ok(Math.abs(ts.future - now) < 120, 'a timestamp from the future is replaced by the arrival time');
  assert.doesNotThrow(() => store.listChats({ limit: 200 }));
  assert.doesNotThrow(() => store.stats());
  assert.doesNotThrow(() => renderTranscript(rows));
  const c = store.db.prepare('SELECT last_ts, unread FROM chats WHERE jid=?').get(chat);
  assert.ok(c.last_ts <= 99_999_999_999 && c.unread <= 1_000_000);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM messages WHERE ts > 99999999999').get().n, 0);
});

test('the stored media handle holds what a download needs and nothing a reader should not find there', () => {
  const chat = '120363000000000780@g.us';
  const secretQuote = 'QUOTED-PRIVATE-TEXT';
  const m = msg({ chat, ts: 1_750_000_000, message: { imageMessage: {
    url: 'https://mmg.whatsapp.net/v/t62.7118-24/image.enc', directPath: '/v/t62.7118-24/image.enc', mediaKey: Buffer.alloc(32, 7),
    mimetype: 'image/jpeg', fileLength: 1234, caption: 'CAPTION-TEXT', jpegThumbnail: Buffer.alloc(3000, 0x41),
    contextInfo: { stanzaId: 'Q1', participant: BOB, mentionedJid: ['15550003333@s.whatsapp.net'],
      quotedMessage: { conversation: secretQuote }, forwardingScore: 3 },
  } } });
  recordMessages([m]);
  const r = row(m.key.id, chat);
  assert.equal(r.text, 'CAPTION-TEXT');
  const raw = Buffer.from(r.raw);
  for (const leak of [secretQuote, 'CAPTION-TEXT', '15550003333', BOB, 'AAAAAAAAAAAAAAAA']) assert.ok(!raw.includes(leak), leak);
  assert.ok(raw.length < 400, `handle is ${raw.length} bytes`);
  assert.equal(mediaHandleOf(r).directPath, '/v/t62.7118-24/image.enc');

  // A handle a sender has stuffed is not stored at all; the message row still is.
  const fat = msg({ chat, ts: 1_750_000_001, message: { documentMessage: { directPath: '/x', mediaKey: Buffer.alloc(32, 7), mimetype: 'application/pdf',
    fileName: 'n'.repeat(200), url: 'https://mmg.whatsapp.net/' + 'u'.repeat(20_000) } } });
  recordMessages([fat]);
  assert.equal(row(fat.key.id, chat).raw, null);
  assert.equal(row(fat.key.id, chat).kind, 'document');
  assert.equal(store.db.prepare('SELECT MAX(LENGTH(raw)) n FROM messages').get().n <= 8192, true);
});

test('re-delivered messages are idempotent', () => {
  const before = store.stats().messages;
  const m = textMsg('dup me');
  for (let i = 0; i < 50; i++) recordMessages([m, m]);
  assert.equal(store.stats().messages, before + 1);
});

test('malformed messages: 20,000 hostile inputs never throw and never corrupt the store', () => {
  const junk = [null, undefined, 0, '', 'str', [], {}, { key: null }, { key: {} }, { key: { remoteJid: GROUP } }, { key: { id: 'x' } },
    { key: { remoteJid: {}, id: [] }, message: { conversation: 'x' } },
    { key: { remoteJid: GROUP, id: 'x'.repeat(5000) }, message: { conversation: 'x' } },
    { key: { remoteJid: GROUP, id: 'J1' }, message: null },
    { key: { remoteJid: GROUP, id: 'J2' }, message: { conversation: { toString() { throw new Error('boom'); } } } },
    { key: { remoteJid: GROUP, id: 'J3' }, messageTimestamp: { toNumber() { throw new Error('boom'); } }, message: { conversation: 'x' } },
    { key: { remoteJid: GROUP, id: 'J4' }, messageTimestamp: 'NaN', pushName: { evil: 1 }, message: { conversation: 'kept' } },
    { key: { remoteJid: GROUP, id: 'J5' }, messageTimestamp: -5, message: { extendedTextMessage: { text: ['a'], contextInfo: { stanzaId: {} } } } },
    { key: { remoteJid: GROUP, id: 'J6' }, message: { imageMessage: 'not-an-object' } },
    { key: { remoteJid: GROUP, id: 'J7' }, message: { documentMessage: { fileName: { a: 1 }, mimetype: 42, caption: 'x'.repeat(500_000) } } },
    { key: { remoteJid: GROUP, id: 'J8', participant: { a: 1 } }, message: { conversation: 'x' } },
    { key: { remoteJid: GROUP, id: 'J9' }, message: { ephemeralMessage: { message: { ephemeralMessage: { message: { viewOnceMessage: { message: { ephemeralMessage: { message: {} } } } } } } } } },
    { key: { remoteJid: '__proto__', id: '__proto__' }, pushName: 'constructor', message: { conversation: 'proto' } },
    JSON.parse('{"key":{"remoteJid":"a@g.us","id":"P1","__proto__":{"polluted":true}},"message":{"__proto__":{"conversation":"x"}}}'),
    { key: { remoteJid: GROUP, id: 'J10' }, message: { pollCreationMessage: { name: 5, options: 'no' } } },
    { key: { remoteJid: GROUP, id: 'J11' }, message: { contactsArrayMessage: { contacts: [null, 5, { displayName: {} }] } } },
    { key: { remoteJid: GROUP, id: 'J12\u0000\n../' }, message: { conversation: 'ctl\u0000‮' } },
  ];
  const rnd = () => {
    const pick = [null, undefined, 1, -1, NaN, Infinity, '', 'a', '../..', GROUP, {}, [], true, Buffer.from('x'), () => 1, Symbol.for('s'), 10n];
    const v = () => pick[crypto.randomInt(pick.length)];
    const types = ['conversation', 'extendedTextMessage', 'imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'reactionMessage', 'locationMessage', 'listMessage', 'weirdMessage'];
    return { key: { remoteJid: crypto.randomInt(3) ? GROUP : v(), id: crypto.randomInt(3) ? nextId() : v(), fromMe: v(), participant: v(), remoteJidAlt: v() },
      messageTimestamp: v(), pushName: v(), message: { [types[crypto.randomInt(types.length)]]: crypto.randomInt(2) ? v() : { text: v(), caption: v(), mimetype: v(), fileName: v(), contextInfo: v(), key: v(), ptt: v() } } };
  };
  const batch = [...junk, ...Array.from({ length: 20_000 }, rnd)];
  for (const j of batch) assert.doesNotThrow(() => flatten(j, { meJid: ME }));
  assert.doesNotThrow(() => recordMessages(batch, { meJid: ME }));
  for (const bad of [null, undefined, 5, 'x', {}, [null]]) assert.doesNotThrow(() => recordMessages(bad));
  assert.equal(({}).polluted, undefined);
  assert.equal(row('J4').text, 'kept'); assert.equal(row('J4').sender_name, null); assert.equal(row('J4').ts, 0);
  assert.equal(row('J7').text.length, 100_000, 'oversized text is truncated');
  assert.equal(row('J7').media_name, null);
  for (const c of store.db.prepare("SELECT typeof(text) t, typeof(sender_name) n, typeof(media_name) m, typeof(ts) s FROM messages").all()) {
    assert.ok(['text', 'null'].includes(c.t) && ['text', 'null'].includes(c.n) && ['text', 'null'].includes(c.m) && c.s === 'integer');
  }
  assert.ok(store.quickCheck());
});

test('huge group history: 150,000 messages across 300 groups, stored in chunks without stalling the loop', async () => {
  const groups = Array.from({ length: 300 }, (_, i) => `1203630000${String(i).padStart(8, '0')}@g.us`);
  const chats = groups.map((id, i) => ({ id, name: `Client group ${i}`, conversationTimestamp: 1_700_000_000 + i, unreadCount: 3 }));
  const contacts = Array.from({ length: 2000 }, (_, i) => ({ id: `1666${String(i).padStart(7, '0')}@s.whatsapp.net`, name: `Person ${i}`, notify: `p${i}` }));
  const messages = Array.from({ length: 150_000 }, (_, i) => {
    const o = { chat: groups[i % 300], from: contacts[i % 2000].id, name: `p${i % 2000}`, ts: 1_700_000_000 + i, id: `H${i}` };
    return i % 25 === 0 ? voiceMsg(o) : i % 40 === 0 ? videoMsg(`clip ${i}`, o) : textMsg(`history message ${i} needle${i % 1000}`, o);
  });
  const before = store.stats().messages;
  let maxStall = 0, last = performance.now();
  const tick = setInterval(() => { const n = performance.now(); maxStall = Math.max(maxStall, n - last - 5); last = n; }, 5);
  const t0 = performance.now();
  const r = await recordHistory({ chats, contacts, messages }, { meJid: ME });
  const ms = Math.round(performance.now() - t0);
  clearInterval(tick);
  assert.deepEqual(r, { messages: 150_000, chats: 300 });
  assert.equal(store.stats().messages - before, 150_000);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM chats WHERE name LIKE 'Client group %'").get().n, 300);
  assert.equal(store.searchMessages({ query: 'needle7', limit: 200 }).length, 150, 'full-text index covers the whole dump');
  assert.equal(store.getMessages({ chat_jid: groups[7], limit: 500 }).length, 500);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM messages WHERE kind='voice' AND raw IS NOT NULL AND id LIKE 'H%'").get().n, 6000);
  assert.ok(maxStall < 1500, `event loop stalled ${Math.round(maxStall)} ms`);
  assert.ok(store.quickCheck());
  console.log(`      150,000 messages in ${ms} ms (${Math.round(150000 / ms * 1000)}/s), longest event-loop stall ${Math.round(maxStall)} ms, db ${Math.round(fs.statSync(path.join(DATA, 'whatsapp.db')).size / 1048576)} MB`);
});

test('a locked database: the failure is reported, the message is kept and written once the lock clears', async () => {
  const ev = new EventEmitter();
  const errors = []; const live = [];
  attach(ev, { getMeJid: () => ME, onError: (where, e) => errors.push([where, e.code || e.message]), onLiveChat: j => live.push(j) });

  const other = new DatabaseSync(path.join(DATA, 'whatsapp.db'));
  other.exec('BEGIN IMMEDIATE');                                 // another process holds the write lock
  const held = textMsg('arrives while locked');
  const t0 = Date.now();
  assert.doesNotThrow(() => ev.emit('messages.upsert', { type: 'notify', messages: [held] }));
  assert.ok(Date.now() - t0 >= 4000, 'waited for the lock (busy_timeout) before giving up');
  assert.equal(errors.length, 1); assert.equal(errors[0][0], 'messages');
  assert.ok(!JSON.stringify(errors).includes('arrives while locked'), 'the error carries no message content');
  assert.equal(row(held.key.id), undefined);
  other.exec('ROLLBACK'); other.close();

  await new Promise(r => setTimeout(r, 2500));                   // the automatic retry
  assert.equal(row(held.key.id).text, 'arrives while locked', 'written by the retry, without a new event');
  const next = textMsg('arrives after unlock');
  ev.emit('messages.upsert', { type: 'notify', messages: [next] });
  assert.equal(row(next.key.id).text, 'arrives after unlock');
  assert.deepEqual(live, [GROUP, GROUP]);
  assert.equal(errors.length, 1);
  assert.ok(store.quickCheck());
});

test('event handlers swallow garbage events of every kind', async () => {
  const ev = new EventEmitter(); const errors = [];
  attach(ev, { onError: (w, e) => errors.push(w) });
  for (const name of ['messaging-history.set', 'messages.upsert', 'contacts.upsert', 'contacts.update', 'chats.upsert', 'chats.update']) {
    for (const payload of [undefined, null, 5, 'x', {}, [], [null], [{}], [{ id: 5 }], { messages: 'no', type: 'notify' }, { chats: 5, contacts: {}, messages: [null] }]) {
      assert.doesNotThrow(() => ev.emit(name, payload), `${name} ${JSON.stringify(payload)}`);
    }
  }
  await new Promise(r => setTimeout(r, 50));
  assert.ok(store.quickCheck());
});
