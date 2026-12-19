// WA_MCP_BLOCKLIST: blocked chats are not in the database — checked by reading
// the rows and by scanning the raw database files for the message text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { useFreshEnv, run, ROOT, GROUP, ALICE, BOB, textMsg, imageMsg, voiceMsg, unreadableMsg } from './helpers.js';

const BLOCKED_GROUP = '120363999999999999@g.us';
const DATA = useFreshEnv({ blocklist: `Therapist, 5511999998888 ,secret project,${BLOCKED_GROUP}` });
const store = await import('../src/db.js');
const { recordMessages, recordHistory, attach } = await import('../src/ingest.js');
const { renderChatList } = await import('../src/format.js');

const THERAPIST = '15557770001@s.whatsapp.net';
const NUMBER = '5511999998888@s.whatsapp.net';
const LID = '99887766554433@lid';

/** Does this text appear anywhere in the database, its WAL, or its shared-memory file? */
function onDisk(needle) {
  return fs.readdirSync(DATA).filter(f => f.startsWith('whatsapp.db'))
    .some(f => fs.readFileSync(path.join(DATA, f)).includes(Buffer.from(needle)));
}
const rowsFor = jid => ({
  messages: store.db.prepare('SELECT COUNT(*) n FROM messages WHERE chat_jid=? OR sender_jid=?').get(jid, jid).n,
  chats: store.db.prepare('SELECT COUNT(*) n FROM chats WHERE jid=?').get(jid).n,
  contacts: store.db.prepare('SELECT COUNT(*) n FROM contacts WHERE jid=?').get(jid).n,
});
const NONE = { messages: 0, chats: 0, contacts: 0 };

test('control: an ordinary chat is stored and its text is on disk', () => {
  recordMessages([textMsg('ZZCONTROLMARKERZZ ordinary message')]);
  assert.equal(rowsFor(GROUP).messages, 1);
  assert.ok(onDisk('ZZCONTROLMARKERZZ'), 'the disk scan can see stored text');
});

test('blocked by phone number: nothing about the chat is ever written', () => {
  recordMessages([
    textMsg('ZZNUMBERMARKERZZ private', { chat: NUMBER, from: NUMBER, name: 'Someone' }),
    textMsg('ZZNUMBERMINEZZ my reply', { chat: NUMBER, fromMe: true }),
    imageMsg('ZZNUMBERCAPTIONZZ', { chat: NUMBER, from: NUMBER, name: 'Someone' }),
  ]);
  store.upsertChat({ jid: NUMBER, name: 'Someone', last_ts: 5 });
  store.upsertContact({ jid: NUMBER, name: 'Someone', notify: 'S' });
  assert.deepEqual(rowsFor(NUMBER), NONE);
  for (const m of ['ZZNUMBERMARKERZZ', 'ZZNUMBERMINEZZ', 'ZZNUMBERCAPTIONZZ']) assert.ok(!onDisk(m), m);
});

test('blocked by phone number when WhatsApp addresses the chat by LID', () => {
  recordMessages([textMsg('ZZLIDMARKERZZ', { chat: LID, from: LID, name: 'Someone', alt: NUMBER })]);
  assert.deepEqual(rowsFor(LID), NONE);
  // From now on the LID alone is enough.
  recordMessages([textMsg('ZZLIDSECONDZZ', { chat: LID, from: LID, name: 'Someone' }), textMsg('ZZLIDMINEZZ', { chat: LID, fromMe: true })]);
  assert.deepEqual(rowsFor(LID), NONE);
  for (const m of ['ZZLIDMARKERZZ', 'ZZLIDSECONDZZ', 'ZZLIDMINEZZ']) assert.ok(!onDisk(m), m);

  // The same link learned from the contact list instead of a message.
  const lid2 = '11223344556677@lid';
  store.upsertContact({ jid: lid2, notify: 'X', alts: [NUMBER] });
  recordMessages([textMsg('ZZLIDCONTACTZZ', { chat: lid2, from: lid2, name: 'X' })]);
  assert.deepEqual(rowsFor(lid2), NONE);
  assert.ok(!onDisk('ZZLIDCONTACTZZ'));
});

test('blocked by group JID: nothing is written, whoever speaks', () => {
  recordMessages([
    textMsg('ZZGROUPJIDZZ one', { chat: BLOCKED_GROUP }), textMsg('ZZGROUPJIDZZ two', { chat: BLOCKED_GROUP, from: BOB, name: 'Bob' }),
    voiceMsg({ chat: BLOCKED_GROUP }), textMsg('ZZGROUPJIDZZ mine', { chat: BLOCKED_GROUP, fromMe: true }),
  ]);
  store.upsertChat({ jid: BLOCKED_GROUP, name: 'Whatever' });
  assert.deepEqual(rowsFor(BLOCKED_GROUP), NONE);
  assert.ok(!onDisk('ZZGROUPJIDZZ'));
});

test('blocked by saved contact name: the name is matched even though messages carry a different display name', () => {
  // The address-book name arrives with the contact list; messages only carry the sender's own display name.
  store.upsertContact({ jid: THERAPIST, name: 'My Therapist (Dr. S)', notify: 'Dr. Smith' });
  recordMessages([
    textMsg('ZZNAMEMARKERZZ session notes', { chat: THERAPIST, from: THERAPIST, name: 'Dr. Smith' }),
    textMsg('ZZNAMEMINEZZ my reply', { chat: THERAPIST, fromMe: true }),
  ]);
  assert.deepEqual(rowsFor(THERAPIST), NONE);
  assert.ok(!onDisk('ZZNAMEMARKERZZ') && !onDisk('ZZNAMEMINEZZ'));
  assert.ok(!onDisk('My Therapist (Dr. S)'), 'the blocked name itself is not kept either');
});

test('a history dump applies contact names before messages, so a name-blocked chat is never written', async () => {
  const jid = '15557770002@s.whatsapp.net';
  await recordHistory({
    messages: [textMsg('ZZHISTORYMARKERZZ', { chat: jid, from: jid, name: 'Jo' }), textMsg('kept', { chat: GROUP })],
    chats: [{ id: jid, name: 'Jo', conversationTimestamp: 9 }],
    contacts: [{ id: jid, name: 'therapist jo', notify: 'Jo' }],
  });
  assert.deepEqual(rowsFor(jid), NONE);
  assert.ok(!onDisk('ZZHISTORYMARKERZZ'));
});

test('a name learned late: what was stored before is erased from the database files, not just hidden', () => {
  const jid = '15557770003@s.whatsapp.net';
  recordMessages([textMsg('ZZLATEMARKERZZ before the name was known', { chat: jid, from: jid, name: 'Sam' }), imageMsg('ZZLATECAPTIONZZ', { chat: jid, from: jid, name: 'Sam' })]);
  assert.equal(rowsFor(jid).messages, 2);
  assert.ok(onDisk('ZZLATEMARKERZZ'));
  assert.equal(store.searchMessages({ query: 'ZZLATEMARKERZZ' }).length, 1);

  store.upsertContact({ jid, name: 'Sam (therapist)', notify: 'Sam' });      // WhatsApp syncs the saved name
  assert.deepEqual(rowsFor(jid), NONE);
  assert.equal(store.searchMessages({ query: 'ZZLATEMARKERZZ' }).length, 0);
  assert.ok(!onDisk('ZZLATEMARKERZZ') && !onDisk('ZZLATECAPTIONZZ'), 'overwritten in the db and gone from the WAL');

  recordMessages([textMsg('ZZLATEAFTERZZ', { chat: jid, from: jid, name: 'Sam' })]);
  assert.deepEqual(rowsFor(jid), NONE, 'stays blocked although its name is no longer stored');
  assert.ok(!onDisk('ZZLATEAFTERZZ'));
});

test('blocked by group name: learned from a chat update, then nothing more is written', () => {
  const g = '120363111111111111@g.us';
  recordMessages([textMsg('ZZGROUPNAMEBEFOREZZ', { chat: g })]);
  const ev = new EventEmitter(); attach(ev, {});
  ev.emit('chats.update', [{ id: g, name: 'Secret Project — steering' }]);
  assert.deepEqual(rowsFor(g), NONE);
  ev.emit('messages.upsert', { type: 'notify', messages: [textMsg('ZZGROUPNAMEAFTERZZ', { chat: g }), textMsg('still here', { chat: GROUP })] });
  assert.deepEqual(rowsFor(g), NONE);
  assert.ok(!onDisk('ZZGROUPNAMEBEFOREZZ') && !onDisk('ZZGROUPNAMEAFTERZZ'));
});

test('a blocked person in an ordinary group: their messages are dropped, the group is kept', () => {
  recordMessages([
    textMsg('ZZINGROUPBLOCKEDZZ', { chat: GROUP, from: NUMBER, name: 'Someone' }),
    textMsg('ZZINGROUPBYNAMEZZ', { chat: GROUP, from: '15558880000@s.whatsapp.net', name: 'The Therapist' }),
    textMsg('ZZINGROUPKEPTZZ', { chat: GROUP, from: BOB, name: 'Bob' }),
  ]);
  assert.ok(!onDisk('ZZINGROUPBLOCKEDZZ') && !onDisk('ZZINGROUPBYNAMEZZ'));
  assert.ok(onDisk('ZZINGROUPKEPTZZ'));
  assert.ok(rowsFor(GROUP).chats === 1);
});

test('an unreadable message in a blocked chat, or from a blocked person, is not even counted', () => {
  const noted = [];
  recordMessages([
    unreadableMsg({ id: 'GAPNUMBER', chat: NUMBER, from: NUMBER, name: 'Someone' }),
    unreadableMsg({ id: 'GAPGROUP', chat: BLOCKED_GROUP, from: BOB, name: 'Bob' }),
    unreadableMsg({ id: 'GAPPERSON', chat: GROUP, from: NUMBER, name: 'Someone' }),
    unreadableMsg({ id: 'GAPNAME', chat: GROUP, from: '15558880000@s.whatsapp.net', name: 'The Therapist' }),
    unreadableMsg({ id: 'GAPKEPT', chat: GROUP, from: BOB, name: 'Bob' }),
  ], { live: true, onGap: (wa, gap) => noted.push(gap.id) });
  assert.deepEqual(noted, ['GAPKEPT'], 'the phone is never asked about a blocked chat or person');
  assert.deepEqual(store.db.prepare('SELECT chat_jid, id FROM gaps').all().map(r => ({ ...r })), [{ chat_jid: GROUP, id: 'GAPKEPT' }]);
  assert.deepEqual(store.listGaps({}).map(g => g.id), ['GAPKEPT']);
  for (const id of ['GAPNUMBER', 'GAPGROUP', 'GAPPERSON', 'GAPNAME']) assert.ok(!onDisk(id), id);
});

test('a blocked number hiding behind a hidden id (LID) in a group is still dropped', () => {
  // WhatsApp addresses the sender by LID and mentions the phone number only in the "alt" field.
  const lid = '55443322110099@lid';
  recordMessages([
    textMsg('ZZGROUPLIDALTZZ', { chat: GROUP, from: lid, name: 'Someone', participantAlt: NUMBER }),
    textMsg('ZZGROUPLIDKEPTZZ', { chat: GROUP, from: '66554433221100@lid', name: 'Carol', participantAlt: '15550003333@s.whatsapp.net' }),
  ]);
  assert.ok(!onDisk('ZZGROUPLIDALTZZ'));
  assert.ok(onDisk('ZZGROUPLIDKEPTZZ'));
  // Once the pair is known, the hidden id alone is enough — in any chat.
  recordMessages([textMsg('ZZGROUPLIDLATERZZ', { chat: GROUP, from: lid, name: 'Someone' }), textMsg('ZZLIDDMZZ', { chat: lid, from: lid, name: 'Someone' })]);
  assert.ok(!onDisk('ZZGROUPLIDLATERZZ') && !onDisk('ZZLIDDMZZ'));
  assert.equal(rowsFor(lid).messages, 0);
  assert.equal(rowsFor(GROUP).chats, 1, 'the group itself is untouched');
});

test('learning later who a hidden id belongs to erases what that person already wrote', async () => {
  const g = '120363222222222222@g.us';
  const lidA = '70000000000001@lid', lidB = '70000000000002@lid', lidC = '70000000000003@lid';
  const numB = '5511999998888', other = '15550004444@s.whatsapp.net';
  recordMessages([
    textMsg('ZZUNKNOWNLIDAZZ', { chat: g, from: lidA, name: 'A' }), textMsg('ZZUNKNOWNLIDBZZ', { chat: g, from: lidB, name: 'B' }),
    textMsg('ZZUNKNOWNLIDCZZ', { chat: lidC, from: lidC, name: 'C' }), textMsg('ZZUNKNOWNKEPTZZ', { chat: g, from: other, name: 'D' }),
  ]);
  for (const m of ['ZZUNKNOWNLIDAZZ', 'ZZUNKNOWNLIDBZZ', 'ZZUNKNOWNLIDCZZ']) assert.ok(onDisk(m), m);

  const ev = new EventEmitter(); const errors = [];
  attach(ev, { onError: (w, e) => errors.push([w, e.message]) });
  ev.emit('lid-mapping.update', { lid: lidA, pn: NUMBER });                                   // WhatsApp announces the pair
  assert.ok(!onDisk('ZZUNKNOWNLIDAZZ'));
  ev.emit('contacts.upsert', [{ id: lidC, phoneNumber: NUMBER, notify: 'C' }]);                // or it arrives with the contact list
  assert.ok(!onDisk('ZZUNKNOWNLIDCZZ'));
  assert.deepEqual(rowsFor(lidC), NONE);
  await recordHistory({ lidPnMappings: [{ lid: lidB, pn: `${numB}@s.whatsapp.net` }], messages: [] });   // or with a history batch
  assert.ok(!onDisk('ZZUNKNOWNLIDBZZ'));
  assert.ok(onDisk('ZZUNKNOWNKEPTZZ'));
  assert.deepEqual(errors, []);
  // Garbage pairs change nothing and break nothing.
  for (const junk of [null, 5, {}, { lid: 5, pn: {} }, { lid: g, pn: NUMBER }, { lid: 'x', pn: 'y' }, [{ lid: other, pn: other }]]) ev.emit('lid-mapping.update', junk);
  assert.equal(rowsFor(g).messages, 1);
  assert.deepEqual(errors, []);
});

test('a person blocked late: their earlier messages in every group, and the files downloaded for them, are erased', () => {
  const g1 = '120363333333333331@g.us', g2 = '120363333333333332@g.us';
  const late = '15557770009@s.whatsapp.net';
  const v = voiceMsg({ chat: g1, from: late, name: 'Lee' });
  const kept = voiceMsg({ chat: g1, from: BOB, name: 'Bob' });
  recordMessages([
    textMsg('ZZLATEGROUPONEZZ', { chat: g1, from: late, name: 'Lee' }), v, kept,
    textMsg('ZZLATEGROUPTWOZZ', { chat: g2, from: late, name: 'Lee' }), textMsg('ZZLATEGROUPKEPTZZ', { chat: g2, from: BOB, name: 'Bob' }),
  ]);
  const dir = path.join(DATA, 'media', 'g1');
  fs.mkdirSync(dir, { recursive: true });
  const theirs = path.join(dir, 'theirs.ogg'), bobs = path.join(dir, 'bobs.ogg');
  fs.writeFileSync(theirs, 'ZZLATEVOICEZZ'); fs.writeFileSync(bobs, 'bob');
  store.setMediaPath(g1, v.key.id, theirs); store.setMediaPath(g1, kept.key.id, bobs);
  assert.equal(store.getMessages({ chat_jid: g1 }).length, 3);

  store.upsertContact({ jid: late, name: 'Lee — therapist', notify: 'Lee' });      // the saved name arrives
  assert.equal(rowsFor(late).messages, 0);
  assert.ok(!onDisk('ZZLATEGROUPONEZZ') && !onDisk('ZZLATEGROUPTWOZZ'), 'erased from both groups, files and WAL included');
  assert.ok(!fs.existsSync(theirs), 'their downloaded voice note is deleted');
  assert.ok(fs.existsSync(bobs), 'other people\'s files are not');
  assert.deepEqual(store.getMessages({ chat_jid: g1 }).map(m => m.sender_jid), [BOB]);
  assert.ok(onDisk('ZZLATEGROUPKEPTZZ'));
  assert.equal(store.purgePending(), false, 'the write-ahead log was truncated');
  // And nothing new from them is stored, whatever name they show.
  recordMessages([textMsg('ZZLATEGROUPAFTERZZ', { chat: g1, from: late, name: 'Somebody Else' })]);
  assert.ok(!onDisk('ZZLATEGROUPAFTERZZ'));
});

test('status updates: a blocked person\'s are dropped, the sender is the person and not the list', () => {
  const status = 'status@broadcast';
  recordMessages([
    textMsg('ZZSTATUSBLOCKEDZZ', { chat: status, from: NUMBER, name: 'Someone' }),
    textMsg('ZZSTATUSNAMEDZZ', { chat: status, from: '15558881111@s.whatsapp.net', name: 'Therapist Tom' }),
    textMsg('ZZSTATUSKEPTZZ', { chat: status, from: BOB, name: 'Bob' }),
  ]);
  assert.ok(!onDisk('ZZSTATUSBLOCKEDZZ') && !onDisk('ZZSTATUSNAMEDZZ'));
  const rows = store.getMessages({ chat_jid: status });
  assert.deepEqual(rows.map(m => [m.sender_jid, m.text]), [[BOB, 'ZZSTATUSKEPTZZ']]);
});

test('entries match exactly what they name: no part-number, no JID, no message-text matches', () => {
  // Numbers that merely contain the blocked number, and a group whose JID does.
  const near = ['15511999998888@s.whatsapp.net', '55119999988889@s.whatsapp.net', '551199999888@s.whatsapp.net', '5511999998888-1600000000@g.us'];
  recordMessages(near.map((jid, i) => textMsg(`ZZNEARMISS${i}ZZ`, { chat: jid, from: jid, name: 'Neighbour' })));
  for (let i = 0; i < near.length; i++) assert.ok(onDisk(`ZZNEARMISS${i}ZZ`), near[i]);
  // A name entry is about names: the word in a message, a file name or a JID blocks nothing.
  recordMessages([
    textMsg('ZZWORDINTEXTZZ my therapist said the secret project is fine', { chat: GROUP, from: BOB, name: 'Bob' }),
    textMsg('ZZJIDWORDZZ', { chat: 'therapist@s.whatsapp.net', from: 'therapist@s.whatsapp.net', name: 'Plain' }),
  ]);
  assert.ok(onDisk('ZZWORDINTEXTZZ') && onDisk('ZZJIDWORDZZ'));
  // Names are compared after normalisation: case, width, invisible characters and spacing do not hide one.
  const sly = ['THERAPIST', 'T​he⁠rap­ist', 'ｔｈｅｒａｐｉｓｔ', 'the  Secret  Project', 'my‮therapist'];
  sly.forEach((name, i) => {
    const jid = `1555999000${i}@s.whatsapp.net`;
    recordMessages([textMsg(`ZZSLYNAME${i}ZZ`, { chat: jid, from: jid, name })]);
    assert.ok(!onDisk(`ZZSLYNAME${i}ZZ`), JSON.stringify(name));
    assert.deepEqual(rowsFor(jid), NONE);
  });
});

test('read paths never return a blocked chat', () => {
  for (const ref of [NUMBER, '+55 11 99999-8888', LID, BLOCKED_GROUP, THERAPIST, 'therapist']) {
    const r = store.resolveChat(ref);
    assert.ok(r.blocked || r.notFound, `${ref} -> ${JSON.stringify(r)}`);
  }
  assert.deepEqual(store.getMessages({ chat_jid: NUMBER }), []);
  assert.equal(store.messageContext(NUMBER, 'x'), null);
  const all = JSON.stringify([store.listChats({ limit: 200 }), store.listContacts({ limit: 200 }), store.listContacts({ query: 'therap' }), store.searchMessages({ query: 'ZZ*', limit: 200 })]);
  for (const s of ['99887766554433', '55443322110099', '70000000000001', '999999999999999', '15557770001', '15557770009', 'Therapist', 'therapist (', 'therapist jo']) assert.ok(!all.includes(s), s);
  // The blocked number itself appears nowhere (longer numbers that merely contain it are other people).
  assert.ok(!/(?<!\d)5511999998888(?![\d-])/.test(all));
  assert.ok(renderChatList(store.listChats({ limit: 200 })).includes(GROUP));
  assert.ok(store.quickCheck());
});

test('the blocked table holds JIDs and terms only', () => {
  const rows = store.db.prepare('SELECT * FROM blocked').all();
  assert.ok(rows.length >= 6);
  for (const r of rows) assert.deepEqual(Object.keys(r).sort(), ['jid', 'term']);
});

test('at startup the blocklist is applied to data stored under an older, shorter blocklist', async () => {
  // A second process, started later with one more term, purges what the term now covers.
  const code = `
    const store = await import('./src/db.js');
    const before = store.stats().messages;
    const blocked = store.syncBlocklist();
    const left = store.db.prepare("SELECT COUNT(*) n FROM messages WHERE chat_jid='${GROUP}'").get().n;
    const notes = store.db.prepare("SELECT COUNT(*) n FROM gaps WHERE chat_jid='${GROUP}'").get().n;
    console.log(JSON.stringify({ before, left, notes, unreadable: store.stats().unreadable, blocked: blocked.includes('${GROUP}') }));`;
  assert.ok(rowsFor(GROUP).messages > 0);
  assert.equal(store.gapState(GROUP, 'GAPKEPT')?.kind, 'undecryptable', 'a note about an unreadable message is there before');
  const r = await run(['--input-type=module', '-e', code], { env: { WA_MCP_DATA: DATA, WA_MCP_BLOCKLIST: `${process.env.WA_MCP_BLOCKLIST},${GROUP}` } });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.deepEqual([out.left, out.blocked], [0, true]);
  assert.deepEqual([out.notes, out.unreadable], [0, 0], 'the notes about unreadable messages in that chat went with it');
  assert.ok(out.before > 0);
  assert.ok(!onDisk('GAPKEPT'));
  assert.ok(!onDisk('ZZCONTROLMARKERZZ') && !onDisk('ZZINGROUPKEPTZZ'), 'purged text is gone from the files');
});

test('removing a term un-blocks it for new messages (old ones were deleted and stay deleted)', async () => {
  const code = `
    const store = await import('./src/db.js');
    store.syncBlocklist();
    console.log(JSON.stringify(store.db.prepare('SELECT jid FROM blocked').all().map(r => r.jid)));`;
  const r = await run(['--input-type=module', '-e', code], { env: { WA_MCP_DATA: DATA, WA_MCP_BLOCKLIST: '5511999998888' } });
  assert.equal(r.code, 0, r.stderr);
  const left = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.ok(left.includes(NUMBER) && left.includes(LID));
  assert.ok(!left.includes(THERAPIST) && !left.includes(GROUP) && !left.includes(BLOCKED_GROUP));
});
