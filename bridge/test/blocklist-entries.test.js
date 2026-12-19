// WA_MCP_BLOCKLIST entries as people actually write them: numbers with "+",
// spaces and brackets, international "00" prefixes, hidden ids — and entries
// that cannot work, which are refused instead of silently matching nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { useFreshEnv, GROUP, BOB, textMsg } from './helpers.js';

const HIDDEN = '81234567890123@lid';
const DATA = useFreshEnv({ blocklist: `+55 (11) 99999-8888, 0044 20 7946 0958 ,Family,${HIDDEN},15550007777:12@s.whatsapp.net` });
const { parseBlocklist, BLOCK_TERMS, BLOCKLIST_ERRORS } = await import('../src/config.js');
const store = await import('../src/db.js');
const { recordMessages } = await import('../src/ingest.js');

const onDisk = needle => fs.readdirSync(DATA).filter(f => f.startsWith('whatsapp.db'))
  .some(f => fs.readFileSync(path.join(DATA, f)).includes(Buffer.from(needle)));

test('entries are read as a number, a JID or a name — and the configured list parsed cleanly', () => {
  assert.deepEqual(BLOCKLIST_ERRORS, []);
  assert.deepEqual(BLOCK_TERMS.map(t => t.key), ['number:5511999998888', 'number:442079460958', 'name:family', `jid:${HIDDEN}`, 'jid:15550007777@s.whatsapp.net']);
  const kinds = raw => parseBlocklist(raw).terms.map(t => `${t.kind}:${t.value}`);
  assert.deepEqual(kinds('+1 (555) 000-1111'), ['number:15550001111']);
  assert.deepEqual(kinds('1.555.000.1111, 15550001111 , +15550001111'), ['number:15550001111'], 'the same number written three ways is one entry');
  assert.deepEqual(kinds('120363000000000001@G.US'), ['jid:120363000000000001@g.us']);
  assert.deepEqual(kinds('  Mum & Dad  ,ＦＡＭＩＬＹ'), ['name:mum & dad', 'name:family']);
  assert.deepEqual(kinds(''), []); assert.deepEqual(kinds(' , ,'), []); assert.deepEqual(kinds(undefined), []);
});

test('entries that cannot work are errors, reported by position and never by content', () => {
  const cases = {
    '011 99999-8888': /entry 1 is a phone number without its country code/,
    '12345': /entry 1 is not a full phone number/,
    '+1 555': /entry 1 is not a full phone number/,
    '123456789012345678901': /entry 1 is not a full phone number/,
    'ab': /entry 1 is too short for a name/,
    '​​a​': /entry 1 is too short for a name/,
    'not a jid@': /entry 1 is not a valid JID/,
    'a@b@c': /entry 1 is not a valid JID/,
    'family, x': /entry 2 is too short for a name/,
  };
  for (const [raw, why] of Object.entries(cases)) {
    const { errors } = parseBlocklist(raw);
    assert.equal(errors.length, 1, raw);
    assert.match(errors[0], why, raw);
    for (const piece of raw.split(',').map(s => s.trim()).filter(s => s.length > 1)) assert.ok(!errors[0].includes(piece), `the entry is not echoed: ${raw}`);
  }
});

test('a number written with +, spaces and brackets blocks that person everywhere', () => {
  const jid = '5511999998888@s.whatsapp.net';
  recordMessages([
    textMsg('ZZPUNCTDMZZ', { chat: jid, from: jid, name: 'P' }),
    textMsg('ZZPUNCTGROUPZZ', { chat: GROUP, from: jid, name: 'P' }),
    textMsg('ZZPUNCTDEVICEZZ', { chat: GROUP, from: '5511999998888:7@s.whatsapp.net', name: 'P' }),
    textMsg('ZZPUNCTKEPTZZ', { chat: GROUP, from: BOB, name: 'Bob' }),
  ]);
  for (const m of ['ZZPUNCTDMZZ', 'ZZPUNCTGROUPZZ', 'ZZPUNCTDEVICEZZ']) assert.ok(!onDisk(m), m);
  assert.ok(onDisk('ZZPUNCTKEPTZZ'));
  assert.ok(store.resolveChat('+55 11 99999 8888').blocked);
});

test('an international 00 prefix is the same number', () => {
  const jid = '442079460958@s.whatsapp.net';
  recordMessages([textMsg('ZZDOUBLEZEROZZ', { chat: jid, from: jid, name: 'UK' })]);
  assert.ok(!onDisk('ZZDOUBLEZEROZZ'));
});

test('a JID entry with a device suffix, or for a hidden id, covers the person under both addresses', () => {
  recordMessages([textMsg('ZZDEVICEJIDZZ', { chat: '15550007777@s.whatsapp.net', from: '15550007777@s.whatsapp.net', name: 'Dev' })]);
  assert.ok(!onDisk('ZZDEVICEJIDZZ'));
  // The list names the hidden id; WhatsApp addresses the sender by phone number and mentions the hidden id as the alt.
  const phone = '15550008888@s.whatsapp.net';
  recordMessages([textMsg('ZZHIDDENBYPHONEZZ', { chat: GROUP, from: phone, name: 'H', participantAlt: HIDDEN })]);
  assert.ok(!onDisk('ZZHIDDENBYPHONEZZ'));
  recordMessages([textMsg('ZZHIDDENDMZZ', { chat: phone, from: phone, name: 'H' }), textMsg('ZZHIDDENLIDDMZZ', { chat: HIDDEN, from: HIDDEN, name: 'H' })]);
  assert.ok(!onDisk('ZZHIDDENDMZZ') && !onDisk('ZZHIDDENLIDDMZZ'));
  assert.ok(store.isBlocked(phone) && store.isBlocked(HIDDEN));
});

test('a name entry covers a group by its subject and a person by any of their names', () => {
  const g = '120363444444444444@g.us';
  store.upsertChat({ jid: g, name: 'The Rivera FAMILY 🏡' });
  recordMessages([textMsg('ZZFAMILYGROUPZZ', { chat: g, from: BOB, name: 'Bob' })]);
  assert.ok(!onDisk('ZZFAMILYGROUPZZ'));
  assert.equal(store.listChats({ limit: 200 }).some(c => c.jid === g), false);
  assert.ok(store.quickCheck());
});
