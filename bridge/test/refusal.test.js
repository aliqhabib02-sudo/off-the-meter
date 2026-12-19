// The note of a refused login: what counts as one, and when it stops holding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDataDir } from './helpers.js';
import { HELD_CODES, readRefusal, writeRefusal, clearRefusal, stillHolds, awaitsLookup, describeRefusal } from '../src/refusal.js';

test('written whole and private, read back as written, removed without complaint', () => {
  const file = path.join(tmpDataDir('refusal'), 'refused.json');
  assert.equal(readRefusal(file), null);
  writeRefusal(file, { code: 403, reason: 'WhatsApp refused this account (403 forbidden).', setting: '' }, new Date('2026-12-19T10:00:00Z'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['refused.json'], 'no temporary file left behind');
  assert.deepEqual(readRefusal(file), { code: 403, reason: 'WhatsApp refused this account (403 forbidden).', at: '2026-12-19T10:00:00.000Z', setting: '', version: '', pending: false });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).sort(), ['at', 'code', 'reason', 'setting'], 'nothing in the file that the refusal does not need');
  assert.equal(describeRefusal(readRefusal(file)), 'status 403, 2026-12-19T10:00:00.000Z: WhatsApp refused this account (403 forbidden).');
  assert.equal(clearRefusal(file), true);
  assert.equal(clearRefusal(file), true, 'gone is gone');
  assert.equal(readRefusal(file), null);
});

test('a rejected client version is noted as an open question until the current version is known', () => {
  const file = path.join(tmpDataDir('refusal'), 'refused.json');
  writeRefusal(file, { code: 405, reason: 'rejected', setting: '', version: '2.3000.1023223821', pending: true });
  const open = readRefusal(file);
  assert.deepEqual([open.code, open.version, open.pending], [405, '2.3000.1023223821', true]);
  assert.equal(awaitsLookup(open), true);
  assert.equal(stillHolds(open, { setting: '' }), true, 'it is still a refusal: what a start does about it is to ask first');
  assert.equal(stillHolds(open, { setting: '2.3000.9' }), false);
  // The answer came and was refused as well, or cannot help: the same note, no longer open.
  writeRefusal(file, { code: 405, reason: 'rejected again', setting: '', version: '2.3000.2' });
  assert.equal(awaitsLookup(readRefusal(file)), false);
  // Only a 405 can be an open question, and only a version that looks like one is read back.
  fs.writeFileSync(file, JSON.stringify({ code: 403, reason: 'x', pending: true, version: '2.3000.1; rm -rf' }));
  assert.deepEqual([readRefusal(file).pending, readRefusal(file).version, awaitsLookup(readRefusal(file))], [false, '', false]);
});

test('a note that cannot be written as it should be is still left as a note; a note that cannot be removed is said to be there', () => {
  const dir = tmpDataDir('refusal'), file = path.join(dir, 'refused.json');
  fs.mkdirSync(`${file}.${process.pid}`);                           // where the temporary file would go: writing it fails
  writeRefusal(file, { code: 440, reason: 'replaced' });
  assert.equal(fs.statSync(file).size, 0);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(readRefusal(file).code, 0, 'an empty note reads as one nobody can read');
  assert.equal(stillHolds(readRefusal(file), {}), true, 'which holds as well');
  // A note that is already there is not replaced by an empty one.
  fs.writeFileSync(file, JSON.stringify({ code: 403, reason: 'first' }));
  writeRefusal(file, { code: 440, reason: 'second' });
  assert.equal(readRefusal(file).code, 403);
  fs.rmSync(file); fs.mkdirSync(file); fs.writeFileSync(path.join(file, 'x'), '');   // something that is not a note and will not go
  assert.equal(clearRefusal(file), false);
});

test('only a changed version setting releases a refusal, and only a 405', () => {
  assert.deepEqual([...HELD_CODES], [403, 405, 411, 440, 500]);
  for (const code of HELD_CODES) {
    const same = stillHolds({ code, setting: '2.3000.1' }, { setting: '2.3000.1' });
    const changed = stillHolds({ code, setting: '2.3000.1' }, { setting: '2.3000.2' });
    assert.equal(same, true, String(code));
    assert.equal(changed, code !== 405, String(code));
  }
  assert.equal(stillHolds({ code: 405, setting: '' }, {}), true, 'unset then, unset now: nothing changed');
  assert.equal(stillHolds({ code: 405, setting: '' }, { setting: '2.3000.9' }), false);
  assert.equal(stillHolds({ code: 0, setting: '' }, { setting: '2.3000.9' }), true, 'an unreadable note is not a 405');
});

test('what is read back is bounded and printable, whatever the file holds', () => {
  const file = path.join(tmpDataDir('refusal'), 'refused.json');
  fs.writeFileSync(file, JSON.stringify({ code: 440, reason: `line one\n\u001b[31mred\u0007${'x'.repeat(2000)}`, at: '<script>', setting: 'y'.repeat(500), extra: 'ignored' }));
  const r = readRefusal(file);
  assert.equal(r.code, 440);
  assert.ok(r.reason.length <= 400 && !/[\u0000-\u001f]/.test(r.reason));
  assert.equal(r.at, '');
  assert.equal(r.setting.length, 40);
  assert.deepEqual(Object.keys(r).sort(), ['at', 'code', 'pending', 'reason', 'setting', 'version']);
  fs.rmSync(file); fs.mkdirSync(file);                              // not a file at all
  assert.equal(readRefusal(file).code, 0);
  assert.match(readRefusal(file).reason, /could not be read/);
});
