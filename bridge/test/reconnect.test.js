// Connection lifecycle with a fake socket and a fake clock. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { useFreshEnv } from './helpers.js';

useFreshEnv();
const { createConnection, transportFailure } = await import('../src/wa.js');
const { onClose, backoffMs, BACKOFF_MAX_MS, BACKOFF_BASE_MS, STABLE_AFTER_MS, MAX_LINK_ATTEMPTS } = await import('../src/reconnect.js');

/** A manual clock: timers only fire when the test advances time. */
function clock() {
  let now = 0, seq = 0; const timers = new Map();
  return {
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: now + ms, ms }); return id; },
    clearTimer: id => { timers.delete(id); },
    pending: () => [...timers.values()],
    get now() { return now; },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]); now = next[1].at; next[1].fn();
        await new Promise(r => setImmediate(r));
      }
      now = end;
      await new Promise(r => setImmediate(r));
    },
  };
}

function harness({ linked = true, loginMode = false, pairPhone = '', pairing = async () => 'ABCD-EFGH', lookUpVersion = undefined, extra = {} } = {}) {
  const c = clock();
  const sockets = []; const sent = []; const fatals = []; const lines = [];
  const creds = linked ? { me: { id: '15550009999:1@s.whatsapp.net' }, account: {} } : {};
  const state = { conn: 'closed', me: null, lastError: null, startedAt: 0, historyDone: false };
  let pairingCalls = 0;
  const makeSocket = () => {
    const s = { ev: new EventEmitter(), user: { id: 'me', name: 'n' }, ended: 0 };
    for (const n of ['sendMessage', 'readMessages', 'sendPresenceUpdate', 'sendReceipt', 'relayMessage', 'logout']) s[n] = () => { sent.push(n); };
    s.requestPairingCode = async phone => { pairingCalls++; return pairing(phone); };
    s.groupMetadata = async () => ({});
    s.end = () => { s.ended++; };
    sockets.push(s);
    return s;
  };
  const conn = createConnection({
    makeSocket, loadAuth: async () => ({ state: { creds, keys: {} }, saveCreds: async () => {} }),
    loginMode, pairPhone, state, say: l => lines.push(l), onFatal: (reason, extra) => fatals.push({ reason, ...extra }),
    setTimer: c.setTimer, clearTimer: c.clearTimer, ...(lookUpVersion ? { lookUpVersion } : {}), ...extra,
  });
  const last = () => sockets.at(-1);
  const emit = u => { last().ev.emit('connection.update', u); return new Promise(r => setImmediate(r)); };
  const close = code => emit({ connection: 'close', lastDisconnect: { error: code == null ? new Error('x') : { output: { statusCode: code } } } });
  /** The connection under the session failing, as the library reports it: its own wrapper, a status of its own making, the cause in `data`. */
  const closeTransport = (cause, status = 500) => emit({ connection: 'close', lastDisconnect: { error: wrapped(cause, status) } });
  return { c, conn, sockets, sent, fatals, lines, state, creds, emit, close, closeTransport, last, pairingCalls: () => pairingCalls };
}

const wrapped = (cause, status = 500) => ({ output: { statusCode: status }, message: `WebSocket Error (${cause?.message})`, data: cause });
const PROXY_407 = Object.assign(new Error('the proxy refused to open the tunnel (HTTP 407)'), { code: 'PROXY_REFUSED', status: 407 });

test('policy: fatal codes stop for good, everything else backs off', () => {
  for (const code of [401, 403, 405, 411, 440, 500]) {
    for (const attempt of [1, 5, 50]) assert.equal(onClose({ code, linked: true, attempt }).action, 'exit', String(code));
  }
  for (const code of [408, 428, 503, 515, undefined, 999]) assert.equal(onClose({ code, linked: true, attempt: 1 }).action, 'reconnect', String(code));
  assert.equal(onClose({ code: 515, linked: true, attempt: 1 }).delayMs, 0);
  assert.ok(onClose({ code: 515, linked: true, attempt: 3 }).delayMs >= BACKOFF_BASE_MS, 'repeated 515 is no longer instant');
  assert.equal(onClose({ code: 408, linked: false, attempt: MAX_LINK_ATTEMPTS }).action, 'exit');
});

test('policy: a rejected client version (405) may be looked up when that is allowed, and is fatal like the others when it is not', () => {
  const lookup = onClose({ code: 405, linked: true, attempt: 1, canLookUpVersion: true, rand: () => 0.5 });
  assert.deepEqual(lookup, { action: 'lookup-version', delayMs: BACKOFF_BASE_MS }, 'and the login that follows waits like any reconnect');
  assert.ok(onClose({ code: 405, linked: true, attempt: 9, canLookUpVersion: true, rand: () => 0.5 }).delayMs > 60_000, 'the wait grows with repeated failures');
  for (const canLookUpVersion of [false, undefined]) {
    const d = onClose({ code: 405, linked: true, attempt: 1, canLookUpVersion });
    assert.equal(d.action, 'exit');
    assert.match(d.reason, /rejected this client version \(405\).*could not correct that by itself.*WA_MCP_WA_VERSION/);
  }
  // Nothing else becomes recoverable because a lookup is available.
  for (const code of [401, 403, 411, 440, 500]) assert.equal(onClose({ code, linked: true, attempt: 1, canLookUpVersion: true }).action, 'exit', String(code));
  for (const code of [408, 428, 503, undefined]) assert.equal(onClose({ code, linked: true, attempt: 1, canLookUpVersion: true }).action, 'reconnect', String(code));
  // While linking, a lookup does not extend the three attempts.
  assert.equal(onClose({ code: 405, linked: false, attempt: MAX_LINK_ATTEMPTS - 1, canLookUpVersion: true }).action, 'lookup-version');
  assert.equal(onClose({ code: 405, linked: false, attempt: MAX_LINK_ATTEMPTS, canLookUpVersion: true }).action, 'exit');
});

test('policy: a failure of the connection under the session is never WhatsApp\'s verdict, whatever status the library gives it', () => {
  // The library's 500 for "an error I do not recognise" must not be read as WhatsApp's 500, "bad session".
  for (const code of [500, 401, 403, 405, 411, 440, 408, undefined]) {
    for (const attempt of [1, 5, 50]) {
      const d = onClose({ code, linked: true, attempt, transport: {}, canLookUpVersion: true });
      assert.equal(d.action, 'reconnect', `${code}, attempt ${attempt}`);
    }
  }
  assert.ok(onClose({ code: 500, linked: true, attempt: 20, transport: {}, rand: () => 0.5 }).delayMs === BACKOFF_MAX_MS, 'waited out at the usual pace');
  // A server at WhatsApp's address answering the connection itself with "no": said as what it is, not repeated unattended.
  for (const http of [400, 401, 403, 404, 405]) {
    const d = onClose({ code: http, linked: true, attempt: 1, transport: { http }, canLookUpVersion: true });
    assert.equal(d.action, 'exit', String(http));
    assert.match(d.reason, new RegExp(`turned the connection away before any login \\(HTTP ${http}\\)\\. .*not about the linked session`));
    assert.ok(!/log(ged)? out|Link (it )?again|npm run login/.test(d.reason), 'and never with advice to link again');
  }
  // "Not now" and server trouble are waited out.
  for (const http of [408, 425, 429, 500, 502, 503]) assert.equal(onClose({ code: http, linked: true, attempt: 1, transport: { http } }).action, 'reconnect', String(http));
  // While linking, the three attempts still count.
  assert.equal(onClose({ code: 500, linked: false, attempt: MAX_LINK_ATTEMPTS, transport: {} }).action, 'exit');
});

test('telling the connection failing from WhatsApp speaking: by the library\'s wrapper, and with nothing of the error but a fixed word', () => {
  assert.equal(transportFailure({ output: { statusCode: 500 }, message: 'Stream Errored (unknown)' }), null, 'a stream error is WhatsApp speaking');
  assert.equal(transportFailure({ output: { statusCode: 403 }, message: 'Connection Failure', data: { reason: '403' } }), null);
  assert.equal(transportFailure({ output: { statusCode: 440 } }), null);
  assert.equal(transportFailure(new Error('x')), null);
  assert.equal(transportFailure(undefined), null);
  assert.deepEqual(transportFailure(wrapped(PROXY_407)), { what: 'PROXY_REFUSED' });
  assert.deepEqual(transportFailure(wrapped(Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }))), { what: 'CERT_HAS_EXPIRED' });
  assert.deepEqual(transportFailure(wrapped(Object.assign(new Error('x'), { code: 'ECONNRESET' }), 408)), { what: 'ECONNRESET' });
  assert.deepEqual(transportFailure(wrapped(new Error('Unexpected server response: 403'), 403)), { what: 'HTTP 403', http: 403 });
  // No code, or one that is not a plain word: nothing of the error is passed on.
  assert.deepEqual(transportFailure(wrapped(new Error('ZZ secret detail ZZ'))), { what: 'no connection' });
  assert.deepEqual(transportFailure(wrapped(Object.assign(new Error('x'), { code: 'not a code; drop table' }))), { what: 'no connection' });
  assert.deepEqual(transportFailure(wrapped(undefined)), { what: 'no connection' });
});

test('the proxy refusing, a certificate problem, no route: the bridge reconnects with backoff and nothing is fatal', async () => {
  const h = harness();
  await h.conn.start();
  await h.emit({ connection: 'open' });
  for (let i = 1; i <= 12; i++) {
    await h.closeTransport(i % 2 ? PROXY_407 : Object.assign(new Error('ZZ detail ZZ'), { code: 'CERT_HAS_EXPIRED' }));
    assert.deepEqual(h.fatals, [], `drop ${i}`);
    assert.equal(h.c.pending().length, 1, 'one reconnect scheduled');
    assert.equal(h.state.lastError, `could not reach WhatsApp (${i % 2 ? 'PROXY_REFUSED' : 'CERT_HAS_EXPIRED'})`);
    await h.c.advance(h.c.pending()[0].ms);
    assert.equal(h.sockets.length, i + 1);
  }
  assert.ok(h.lines.some(x => /^could not reach WhatsApp \(PROXY_REFUSED\); reconnecting in \d+s \(attempt 1\)$/.test(x)), h.lines.join('\n'));
  assert.ok(!h.lines.join('\n').includes('ZZ'), 'the error\'s own text is never repeated');
  // An HTTP "no" to the connection itself stops the bridge, with no status code for anything to mistake for WhatsApp's.
  await h.closeTransport(new Error('Unexpected server response: 403'), 403);
  assert.equal(h.fatals.length, 1);
  assert.equal(h.fatals[0].code, undefined);
  assert.match(h.fatals[0].reason, /turned the connection away before any login \(HTTP 403\)/);
});

test('a version rejected before this start: the lookup comes first, and there is no login until it has named a different version', async () => {
  const l = lookupStub();
  const noted = [];
  const h = harness({ lookUpVersion: l.fn, extra: { versionRejected: true, onVersionRejected: () => noted.push('noted') } });
  await h.conn.start();
  assert.equal(h.sockets.length, 0, 'no login with the version already refused');
  assert.equal(l.calls.length, 1);
  assert.deepEqual(noted, [], 'what the earlier run put on record stays as it wrote it');
  assert.ok(h.lines.some(x => /the client version was rejected \(405\) before this start: WhatsApp no longer accepts this client version; asking web\.whatsapp\.com/.test(x)), h.lines.join('\n'));
  await h.c.advance(3600_000);
  assert.equal(h.sockets.length, 0, 'however long the answer takes');
  await l.found('2.3000.1058888057');
  await h.c.advance(h.c.pending()[0].ms);
  assert.equal(h.sockets.length, 1, 'one login, with the version found');
  // Refused as well: the end, like any second 405 in a row.
  await h.close(405);
  assert.equal(h.fatals.length, 1);
  assert.equal(h.fatals[0].code, 405);
  assert.equal(l.calls.length, 1);

  // The moment to put a rejection on record is when it arrives, before the question is asked.
  const l2 = lookupStub(), order = [];
  const h2 = harness({ lookUpVersion: (...a) => { order.push('lookup'); return l2.fn(...a); }, extra: { onVersionRejected: () => order.push('noted') } });
  await h2.conn.start();
  await h2.close(405);
  assert.deepEqual(order, ['noted', 'lookup']);
  // Without a lookup there is nothing to ask first: the flag changes nothing, and the login goes ahead as configured.
  const h3 = harness({ extra: { versionRejected: true } });
  await h3.conn.start();
  assert.equal(h3.sockets.length, 1);
});

test('policy: backoff doubles from 2s, is capped at 5 minutes, and jitter stays within ±20%', () => {
  let prev = 0;
  for (let attempt = 1; attempt <= 200; attempt++) {
    const lo = backoffMs(attempt, () => 0), hi = backoffMs(attempt, () => 1), mid = backoffMs(attempt, () => 0.5);
    assert.ok(lo >= 1600 && hi <= BACKOFF_MAX_MS * 1.2 && lo <= mid && mid <= hi);
    assert.ok(mid >= prev); prev = mid;
  }
  assert.equal(backoffMs(1, () => 0.5), 2000);
  assert.equal(backoffMs(4, () => 0.5), 16000);
  assert.equal(backoffMs(1e9, () => 0.5), BACKOFF_MAX_MS);
});

test('an unlinked bridge started normally never creates a socket', async () => {
  const h = harness({ linked: false });
  await h.conn.start();
  assert.equal(h.sockets.length, 0);
  assert.match(h.fatals[0].reason, /not linked/);
});

test('login without a phone number, or when already linked, creates no socket', async () => {
  const a = harness({ linked: false, loginMode: true });
  await a.conn.start();
  assert.equal(a.sockets.length, 0); assert.match(a.fatals[0].reason, /phone number/);
  const b = harness({ linked: true, loginMode: true, pairPhone: '15550001111' });
  await b.conn.start();
  assert.equal(b.sockets.length, 0); assert.match(b.fatals[0].reason, /already linked/);
});

test('reconnect loop: 60 consecutive drops back off to the cap and never stack connections', async () => {
  const h = harness();
  await h.conn.start();
  const delays = [];
  for (let i = 0; i < 60; i++) {
    await h.close([428, 408, 503, undefined][i % 4]);
    const p = h.c.pending();
    assert.equal(p.length, 1, 'exactly one reconnect is ever pending');
    delays.push(p[0].ms);
    assert.equal(h.sockets.length, i + 1, 'no new socket before the delay has passed');
    await h.c.advance(p[0].ms - 1);
    assert.equal(h.sockets.length, i + 1);
    await h.c.advance(1);
    assert.equal(h.sockets.length, i + 2);
  }
  assert.ok(delays[0] >= 1600 && delays[0] <= 2400);
  assert.ok(delays.slice(10).every(d => d >= BACKOFF_MAX_MS * 0.8 && d <= BACKOFF_MAX_MS * 1.2));
  assert.ok(h.c.now > 60 * 60_000 * 3, `60 drops took ${Math.round(h.c.now / 60000)} simulated minutes, not 3 minutes`);
  assert.deepEqual(h.fatals, []);
  assert.deepEqual(h.sent, [], 'nothing was ever sent');
  assert.ok(h.sockets.slice(0, -1).every(s => s.ended >= 1), 'dead sockets are closed');
  console.log(`      60 drops → ${h.sockets.length} sockets over ${Math.round(h.c.now / 60000)} simulated minutes; delays ${delays.slice(0, 9).map(d => Math.round(d / 1000)).join('s, ')}s …`);
});

test('a connection that stays up for a minute resets the backoff; a flapping one does not', async () => {
  const h = harness();
  await h.conn.start();
  for (let i = 0; i < 6; i++) { await h.close(428); await h.c.advance(h.c.pending()[0].ms); }
  await h.emit({ connection: 'open' });
  await h.c.advance(STABLE_AFTER_MS - 1000);            // dropped just before it counted as stable
  await h.close(428);
  assert.ok(h.c.pending()[0].ms > 60_000, 'flapping keeps the long delay');
  await h.c.advance(h.c.pending()[0].ms);
  await h.emit({ connection: 'open' });
  await h.c.advance(STABLE_AFTER_MS + 1);
  await h.close(428);
  assert.ok(h.c.pending()[0].ms <= 2400, 'a stable connection starts over at 2s');
});

for (const code of [401, 403, 405, 411, 440, 500]) {
  test(`close ${code}: stop immediately, no reconnect, no re-link attempt`, async () => {
    const h = harness({ pairPhone: '15550001111' });
    await h.conn.start();
    await h.emit({ connection: 'open' });
    await h.close(code);
    assert.equal(h.fatals.length, 1);
    assert.equal(h.fatals[0].code, code);
    assert.deepEqual(h.c.pending(), []);
    await h.c.advance(24 * 3600_000);
    assert.equal(h.sockets.length, 1);
    assert.equal(h.pairingCalls(), 0, 'never asks WhatsApp for a new pairing code on its own');
    assert.equal(h.state.conn, 'stopped');
  });
}

test('linking: the pairing code is requested once, however many times WhatsApp signals readiness', async () => {
  const h = harness({ linked: false, loginMode: true, pairPhone: '15550001111' });
  await h.conn.start();
  for (let i = 0; i < 8; i++) await h.emit({ qr: `ref-${i}` });
  assert.equal(h.pairingCalls(), 1);
  assert.ok(h.lines.some(l => l.includes('ABCD-EFGH')));
  await h.close(408); await h.c.advance(h.c.pending()[0].ms);
  for (let i = 0; i < 8; i++) await h.emit({ qr: `ref2-${i}` });
  assert.equal(h.pairingCalls(), 1, 'not requested again after a reconnect');
  await h.close(408); await h.c.advance(h.c.pending()[0]?.ms ?? 0);
  await h.close(408);
  assert.match(h.fatals[0].reason, /Linking was not completed/);
  assert.equal(h.sockets.length, MAX_LINK_ATTEMPTS);
});

test('linking: a refused pairing code is not retried', async () => {
  const h = harness({ linked: false, loginMode: true, pairPhone: '15550001111', pairing: async () => { throw new Error('rate-overlimit'); } });
  await h.conn.start();
  for (let i = 0; i < 5; i++) await h.emit({ qr: `r${i}` });
  assert.equal(h.pairingCalls(), 1);
  assert.ok(h.lines.some(l => /did not issue a pairing code/.test(l)));
});

test('linking: success followed by WhatsApp\'s 515 restart reconnects at once and stays up', async () => {
  const h = harness({ linked: false, loginMode: true, pairPhone: '15550001111' });
  await h.conn.start();
  await h.emit({ qr: 'r' });
  Object.assign(h.creds, { me: { id: '15550001111:2@s.whatsapp.net' }, account: {} });   // pairing completed
  await h.close(515);
  assert.equal(h.c.pending()[0].ms, 0);
  await h.c.advance(0);
  assert.equal(h.sockets.length, 2);
  await h.emit({ connection: 'open' });
  assert.equal(h.state.conn, 'open');
  assert.deepEqual(h.fatals, []);
});

test('events from a superseded socket are ignored', async () => {
  const h = harness();
  await h.conn.start();
  const first = h.last();
  await h.close(428); await h.c.advance(h.c.pending()[0].ms);
  first.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
  first.ev.emit('connection.update', { connection: 'open' });
  assert.deepEqual(h.fatals, []);
  assert.equal(h.state.conn, 'connecting');
  assert.equal(h.sockets.length, 2);
});

test('stop() cancels any pending reconnect', async () => {
  const h = harness();
  await h.conn.start();
  await h.close(428);
  h.conn.stop();
  assert.deepEqual(h.c.pending(), []);
  await h.c.advance(3600_000);
  assert.equal(h.sockets.length, 1);
});

test('a socket factory that throws is treated as a failed attempt, not a crash', async () => {
  const c = clock(); let n = 0; const fatals = [];
  const conn = createConnection({
    makeSocket: () => { n++; throw new Error('boom'); },
    loadAuth: async () => ({ state: { creds: { me: { id: 'x' }, account: {} }, keys: {} }, saveCreds: async () => {} }),
    state: {}, onFatal: r => fatals.push(r), setTimer: c.setTimer, clearTimer: c.clearTimer,
  });
  await conn.start();
  for (let i = 0; i < 5; i++) await c.advance(c.pending()[0].ms);
  assert.equal(n, 6); assert.deepEqual(fatals, []);
});

/* ------------------------------------------------ 405: the client version */

/** A lookup the test answers by hand. */
function lookupStub() {
  const calls = [], told = []; let settle;
  const fn = () => { calls.push(1); return new Promise((resolve, reject) => { settle = { resolve, reject }; }); };
  const answer = async (how, value) => { settle[how](value); await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };
  // told: what the connection reported back about the version it was given, in order.
  const found = (label, { onAccepted = () => '' } = {}) => answer('resolve', { ok: true, label, note: '',
    accepted: () => { told.push(`accepted ${label}`); return onAccepted(); }, refused: () => { told.push(`refused ${label}`); } });
  return { fn, calls, told, found, notFound: why => answer('resolve', { ok: false, why }),
    notYet: (why, ...given) => answer('resolve', { ok: false, retry: given.length ? given[0] : true, why }),
    busy: why => answer('resolve', { ok: false, retry: true, slow: true, why }),
    crash: () => answer('reject', new Error('ZZLOOKUPZZ')) };
}

test('405 at login: one lookup, then one more login with the version found, after the usual wait', async () => {
  const l = lookupStub();
  const h = harness({ lookUpVersion: l.fn });
  await h.conn.start();
  await h.close(405);
  assert.equal(l.calls.length, 1);
  assert.deepEqual(h.c.pending(), [], 'no login is scheduled until the lookup has answered');
  assert.equal(h.state.conn, 'closed');
  assert.ok(h.lines.some(x => /WhatsApp no longer accepts this client version; asking web\.whatsapp\.com for the current one/.test(x)));
  await h.c.advance(3600_000);
  assert.equal(h.sockets.length, 1, 'however long the lookup takes');

  await l.found('2.3000.1058888057');
  assert.deepEqual(h.fatals, []);
  assert.equal(h.c.pending().length, 1);
  assert.ok(h.c.pending()[0].ms >= 1600 && h.c.pending()[0].ms <= 2400, 'not an immediate second login');
  assert.ok(h.lines.some(x => /client version is now 2\.3000\.1058888057; reconnecting in 2s \(attempt 1\)/.test(x)), h.lines.join('\n'));
  await h.c.advance(h.c.pending()[0].ms);
  assert.equal(h.sockets.length, 2);
  assert.deepEqual(l.told, [], 'the version is not reported as good before WhatsApp has accepted a login with it');
  await h.emit({ connection: 'open' });
  assert.equal(h.state.conn, 'open');
  assert.deepEqual(l.told, ['accepted 2.3000.1058888057']);
  // A drop and a reconnect inside the same minute: still the same version, reported once.
  await h.close(428); await h.c.advance(h.c.pending()[0].ms);
  await h.emit({ connection: 'open' });
  assert.deepEqual(l.told, ['accepted 2.3000.1058888057']);
  assert.deepEqual(h.sent, []);
  assert.equal(h.pairingCalls(), 0);
});

test('what keeping the version reports is passed on as a line, and a failure to keep it does not disturb the connection', async () => {
  const a = lookupStub(), ha = harness({ lookUpVersion: a.fn });
  await ha.conn.start(); await ha.close(405);
  await a.found('2.3000.1058888057', { onAccepted: () => 'client version 2.3000.1058888057 could not be saved, so the next start will look it up again' });
  await ha.c.advance(ha.c.pending()[0].ms);
  await ha.emit({ connection: 'open' });
  assert.ok(ha.lines.includes('client version 2.3000.1058888057 could not be saved, so the next start will look it up again'), ha.lines.join('\n'));

  for (const onAccepted of [() => { throw new Error('ZZKEEPZZ'); }, () => 42, () => ({}), () => undefined]) {
    const b = lookupStub(), hb = harness({ lookUpVersion: b.fn });
    await hb.conn.start(); await hb.close(405);
    await b.found('2.3000.1058888057', { onAccepted });
    await hb.c.advance(hb.c.pending()[0].ms);
    const before = hb.lines.length;
    await hb.emit({ connection: 'open' });
    assert.equal(hb.state.conn, 'open');
    assert.deepEqual(hb.fatals, []);
    assert.deepEqual(hb.lines.slice(before), ['connected to WhatsApp']);
  }
});

test('405 again with the version just looked up: stop, and say that both were rejected; never a second lookup in a row', async () => {
  const l = lookupStub();
  const h = harness({ lookUpVersion: l.fn });
  await h.conn.start();
  await h.close(405);
  await l.found('2.3000.1058888057');
  await h.c.advance(h.c.pending()[0].ms);
  await h.close(405);
  assert.equal(l.calls.length, 1);
  assert.equal(h.fatals.length, 1);
  assert.equal(h.fatals[0].code, 405);
  assert.match(h.fatals[0].reason, /rejected this client version \(405\).*WA_MCP_WA_VERSION.*The version looked up at web\.whatsapp\.com \(2\.3000\.1058888057\) was rejected as well\.$/);
  assert.deepEqual(l.told, ['refused 2.3000.1058888057'], 'reported as refused, never as accepted');
  assert.deepEqual(h.c.pending(), []);
  await h.c.advance(24 * 3600_000);
  assert.equal(h.sockets.length, 2, 'two logins in total');
  assert.equal(h.state.conn, 'stopped');
});

test('a looked-up version that connects and is rejected within the minute is not looked up again: only a connection that held earns that', async () => {
  const l = lookupStub();
  const h = harness({ lookUpVersion: l.fn });
  await h.conn.start();
  await h.close(405);
  await l.found('2.3000.1058888057');
  await h.c.advance(h.c.pending()[0].ms);
  await h.emit({ connection: 'open' });
  await h.c.advance(STABLE_AFTER_MS - 1000);
  await h.close(405);
  assert.equal(l.calls.length, 1, 'no open-then-rejected loop, however the file at web.whatsapp.com changes');
  assert.equal(h.fatals.length, 1);
  assert.match(h.fatals[0].reason, /\(2\.3000\.1058888057\) was rejected as well\.$/);
  assert.deepEqual(l.told, ['accepted 2.3000.1058888057', 'refused 2.3000.1058888057'], 'and what was kept at the login is given up again');
  assert.deepEqual(h.c.pending(), []);
});

test('a drop that is not a rejection, between the lookup and a successful login, does not earn a second lookup', async () => {
  const l = lookupStub();
  const h = harness({ lookUpVersion: l.fn });
  await h.conn.start();
  await h.close(405);
  await l.found('2.3000.1058888057');
  await h.c.advance(h.c.pending()[0].ms);
  await h.close(428); await h.c.advance(h.c.pending()[0].ms);
  await h.close(503); await h.c.advance(h.c.pending()[0].ms);
  await h.close(405);
  assert.equal(l.calls.length, 1);
  assert.equal(h.fatals.length, 1);
  assert.equal(h.sockets.length, 4);
});

test('when the lookup cannot help, the bridge stops with the reason, once', async () => {
  for (const [finish, expected] of [
    [l => l.notFound('Looking up the current version failed: web.whatsapp.com could not be reached.'), /could not correct that by itself\..*WA_MCP_WA_VERSION.*Looking up the current version failed: web\.whatsapp\.com could not be reached\.$/],
    [l => l.notFound(undefined), /WA_MCP_WA_VERSION to the current WhatsApp Web version \(see README, Configure\) and start again\.$/],
    [l => l.crash(), /Looking up the current version failed\.$/],
  ]) {
    const l = lookupStub();
    const h = harness({ lookUpVersion: l.fn });
    await h.conn.start();
    await h.close(405);
    await finish(l);
    assert.equal(h.fatals.length, 1);
    assert.equal(h.fatals[0].code, 405);
    assert.match(h.fatals[0].reason, expected);
    assert.ok(!h.fatals[0].reason.includes('ZZLOOKUPZZ') && !h.lines.join('\n').includes('ZZLOOKUPZZ'));
    assert.deepEqual(h.c.pending(), []);
    await h.c.advance(24 * 3600_000);
    assert.equal(h.sockets.length, 1);
    assert.equal(l.calls.length, 1);
    assert.equal(h.state.conn, 'stopped');
  }
});

test('a version that was accepted and is retired later can be looked up again: once per rejection, for as long as the bridge runs', async () => {
  const l = lookupStub();
  const h = harness({ lookUpVersion: l.fn });
  await h.conn.start();
  for (let round = 1; round <= 5; round++) {
    await h.emit({ connection: 'open' });
    await h.c.advance(STABLE_AFTER_MS + 1);
    await h.close(405);
    assert.equal(l.calls.length, round);
    await l.found(`2.3000.10000000${round}`);
    assert.equal(h.c.pending().length, 1);
    await h.c.advance(h.c.pending()[0].ms);
    assert.equal(h.sockets.length, round + 1);
  }
  assert.deepEqual(h.fatals, []);
  assert.deepEqual(h.sent, []);
});

test('stopping while the lookup is under way: its answer, good or bad, starts nothing', async () => {
  for (const finish of [l => l.found('2.3000.1058888057'), l => l.notFound('x'), l => l.crash()]) {
    const l = lookupStub();
    const h = harness({ lookUpVersion: l.fn });
    await h.conn.start();
    await h.close(405);
    h.conn.stop();
    await finish(l);
    assert.deepEqual(h.c.pending(), []);
    await h.c.advance(3600_000);
    assert.equal(h.sockets.length, 1);
    assert.deepEqual(h.fatals, [], 'a stop asked for by the operator is not reported as a failure');
    assert.equal(h.state.conn, 'stopped');
  }
});

test('linking: a rejected version is looked up and the pairing code is still asked for once', async () => {
  const l = lookupStub();
  const h = harness({ linked: false, loginMode: true, pairPhone: '15550001111', lookUpVersion: l.fn });
  await h.conn.start();
  await h.close(405);
  assert.equal(h.pairingCalls(), 0, 'WhatsApp refused before pairing was on offer');
  await l.found('2.3000.1058888057');
  await h.c.advance(h.c.pending()[0].ms);
  for (let i = 0; i < 4; i++) await h.emit({ qr: `ref-${i}` });
  assert.equal(h.pairingCalls(), 1);
  assert.deepEqual(h.fatals, []);
  // And the lookup does not buy extra attempts: the third closed socket ends the run.
  await h.close(408); await h.c.advance(h.c.pending()[0].ms);
  await h.close(408);
  assert.match(h.fatals[0].reason, /Linking was not completed/);
  assert.equal(h.sockets.length, MAX_LINK_ATTEMPTS);
  assert.equal(h.pairingCalls(), 1);
});

test('a lookup that did not get through is asked again with backoff, for as long as it takes, and no login happens meanwhile', async () => {
  const l = lookupStub();
  const h = harness({ lookUpVersion: l.fn });
  await h.conn.start();
  await h.close(405);
  const waits = [];
  const ROUNDS = 40;
  for (let n = 1; n <= ROUNDS; n++) {
    assert.equal(l.calls.length, n);
    await l.notYet('Looking up the current version failed: web.whatsapp.com could not be reached.');
    assert.deepEqual(h.fatals, [], 'not a reason to stop: the network is waited out, as for a dropped connection');
    assert.equal(h.c.pending().length, 1, 'one timer, for the next lookup');
    waits.push(h.c.pending()[0].ms);
    assert.equal(h.sockets.length, 1);
    assert.equal(h.state.conn, 'closed');
    await h.c.advance(h.c.pending()[0].ms - 1);
    assert.equal(l.calls.length, n, 'not before the wait is over');
    await h.c.advance(1);
  }
  for (const [i, ms] of waits.entries()) {
    const nominal = Math.min(BACKOFF_BASE_MS * 2 ** i, BACKOFF_MAX_MS);
    assert.ok(ms >= nominal * 0.8 && ms <= nominal * 1.2, `wait ${i + 1}: ${ms} for a nominal ${nominal}`);
  }
  assert.ok(waits.at(-1) <= BACKOFF_MAX_MS * 1.2 && waits.at(-1) >= BACKOFF_MAX_MS * 0.8, 'capped at five minutes');
  assert.match(h.state.lastError, /405.*could not be looked up yet/);
  assert.ok(h.lines.some(x => /could not be reached\. No login is attempted meanwhile; asking again in 2s \(lookup 1\)/.test(x)), h.lines.join('\n'));

  // It gets through: one login, after the usual wait, and the status no longer says the lookup is pending.
  assert.equal(l.calls.length, ROUNDS + 1);
  await l.found('2.3000.1058888057');
  assert.equal(h.c.pending().length, 1);
  assert.ok(h.c.pending()[0].ms <= 2400);
  assert.doesNotMatch(h.state.lastError, /could not be looked up yet/);
  await h.c.advance(h.c.pending()[0].ms);
  assert.equal(h.sockets.length, 2);
  await h.emit({ connection: 'open' });
  assert.equal(h.state.conn, 'open');
  assert.deepEqual(h.fatals, []);
  assert.deepEqual(h.sent, []);
});

test('waiting for another lookup: a definite answer ends it, stop() cancels it, and only an explicit "try again" is one', async () => {
  // A definite failure after two that were not.
  const a = lookupStub(), ha = harness({ lookUpVersion: a.fn });
  await ha.conn.start(); await ha.close(405);
  await a.notYet('x'); await ha.c.advance(ha.c.pending()[0].ms);
  await a.notYet('x'); await ha.c.advance(ha.c.pending()[0].ms);
  await a.notFound('Looking up the current version failed: the answer from web.whatsapp.com did not contain a version.');
  assert.equal(ha.fatals.length, 1);
  assert.match(ha.fatals[0].reason, /could not correct that by itself\..*did not contain a version\.$/);
  assert.deepEqual(ha.c.pending(), []);
  assert.deepEqual([a.calls.length, ha.sockets.length], [3, 1]);

  // stop() while the next lookup is scheduled.
  const b = lookupStub(), hb = harness({ lookUpVersion: b.fn });
  await hb.conn.start(); await hb.close(405);
  await b.notYet('x');
  assert.equal(hb.c.pending().length, 1);
  hb.conn.stop();
  assert.deepEqual(hb.c.pending(), []);
  await hb.c.advance(24 * 3600_000);
  assert.deepEqual([b.calls.length, hb.sockets.length, hb.fatals.length], [1, 1, 0]);

  // Anything but retry === true is final.
  for (const retry of ['yes', 1, {}, null, undefined, false]) {
    const c = lookupStub(), hc = harness({ lookUpVersion: c.fn });
    await hc.conn.start(); await hc.close(405);
    await c.notYet('x', retry);
    assert.equal(hc.fatals.length, 1, String(retry));
    assert.deepEqual(hc.c.pending(), []);
  }

  // A server that answered "busy" is asked again at the slowest pace from the first time on, not after two seconds.
  const e = lookupStub(), he = harness({ lookUpVersion: e.fn });
  await he.conn.start(); await he.close(405);
  for (let n = 1; n <= 3; n++) {
    await e.busy('Looking up the current version failed: web.whatsapp.com did not serve the file (HTTP 429).');
    const ms = he.c.pending()[0].ms;
    assert.ok(ms >= BACKOFF_MAX_MS * 0.8 && ms <= BACKOFF_MAX_MS * 1.2, `wait ${n}: ${ms}`);
    await he.c.advance(ms);
  }
  assert.deepEqual([e.calls.length, he.sockets.length, he.fatals.length], [4, 1, 0]);
  assert.ok(he.lines.some(x => /\(HTTP 429\)\. No login is attempted meanwhile; asking again in \d{3}s \(lookup 1\)/.test(x)), he.lines.join('\n'));

  // While linking there is a person at the terminal: a lookup that did not get through ends the run with the reason, no waiting.
  for (const answer of [s => s.notYet('Looking up the current version failed: web.whatsapp.com could not be reached.'), s => s.busy('Looking up the current version failed: web.whatsapp.com did not serve the file (HTTP 503).')]) {
    const f = lookupStub(), hf = harness({ linked: false, loginMode: true, pairPhone: '15550001111', lookUpVersion: f.fn });
    await hf.conn.start(); await hf.close(405);
    await answer(f);
    assert.equal(hf.fatals.length, 1);
    assert.match(hf.fatals[0].reason, /could not correct that by itself\..*Looking up the current version failed: web\.whatsapp\.com /);
    assert.deepEqual(hf.c.pending(), []);
    assert.deepEqual([f.calls.length, hf.sockets.length, hf.pairingCalls()], [1, 1, 0]);
  }

  // After the lookup finally succeeds, a second 405 still ends it: the retries did not earn another lookup.
  const d = lookupStub(), hd = harness({ lookUpVersion: d.fn });
  await hd.conn.start(); await hd.close(405);
  await d.notYet('x'); await hd.c.advance(hd.c.pending()[0].ms);
  await d.found('2.3000.1058888057'); await hd.c.advance(hd.c.pending()[0].ms);
  await hd.close(405);
  assert.equal(hd.fatals.length, 1);
  assert.match(hd.fatals[0].reason, /\(2\.3000\.1058888057\) was rejected as well\.$/);
  assert.deepEqual([d.calls.length, hd.sockets.length], [2, 2]);
});
