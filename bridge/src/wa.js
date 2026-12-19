/**
 * Owns the WhatsApp socket's lifecycle: link, reconnect with backoff, give up
 * when WhatsApp says stop. The socket factory is injected, so all of this is
 * exercised in tests with a fake socket and never needs a real account.
 */
import { onClose as defaultPolicy, STABLE_AFTER_MS, backoffMs } from './reconnect.js';

/**
 * The only socket functions this bridge is allowed to call. Three are Baileys'
 * own: a group-name query, the pairing code, and closing the socket. The
 * fourth is added by socket.js and can do one thing: ask the account's own
 * phone for a message this device could not read (refused when that is off).
 */
const ALLOWED_CALLS = new Set(['groupMetadata', 'requestPairingCode', 'end', 'askPhoneToResend']);

/**
 * Make a Baileys socket incapable of sending on our behalf. Every function on
 * it except the ones above is replaced with one that throws, and the rest of
 * the bridge only ever receives the small view returned here.
 * (Baileys' own protocol housekeeping uses internal closures and is unaffected.)
 */
export function lockDown(raw) {
  for (const name of Object.keys(raw)) {
    if (typeof raw[name] === 'function' && !ALLOWED_CALLS.has(name)) {
      raw[name] = () => { throw new Error(`${name}() is disabled: this bridge is read-only`); };
    }
  }
  const call = name => (...args) => {
    if (typeof raw[name] !== 'function') throw new Error(`${name}() is unavailable`);
    return raw[name](...args);
  };
  // Listeners only. The emitter itself stays private: emitting on it can make
  // Baileys change what it sends (online state, account name).
  const ev = Object.freeze({
    on: (event, handler) => { raw.ev.on(event, handler); },
    off: (event, handler) => { raw.ev.off(event, handler); },
  });
  return Object.freeze({
    ev,
    get user() { return raw.authState?.creds?.me ?? raw.user; },
    groupMetadata: call('groupMetadata'),
    requestPairingCode: call('requestPairingCode'),
    end: call('end'),
    askPhoneToResend: call('askPhoneToResend'),
  });
}

/**
 * A close that is not WhatsApp speaking: the WebSocket, TLS or the tunnel under them failed. Baileys wraps every
 * such error as "WebSocket Error (...)" and gives the ones it does not recognise status 500. In WhatsApp's own
 * answers 500 means a bad session; here it means the proxy said no, a certificate was wrong, or nobody was there.
 * @returns null when WhatsApp said it inside the session; otherwise { what, http? }: a word for the status line,
 *          and the HTTP status if a server answered the connection itself with one
 */
export function transportFailure(err) {
  if (!/^WebSocket Error\b/.test(String(err?.message ?? ''))) return null;
  const cause = err.data;
  const http = /Unexpected server response: (\d{3})\b/.exec(String(cause?.message ?? ''));
  if (http) return { what: `HTTP ${http[1]}`, http: Number(http[1]) };
  // A code is a fixed word (ECONNRESET, PROXY_REFUSED, CERT_HAS_EXPIRED). The message is never used: it is not ours.
  return { what: typeof cause?.code === 'string' && /^[A-Z][A-Z0-9_]{2,40}$/.test(cause.code) ? cause.code : 'no connection' };
}

/**
 * @param makeSocket   (auth) => raw Baileys socket
 * @param loadAuth     async () => ({ state: { creds, keys }, saveCreds })
 * @param loginMode    started with --login
 * @param pairPhone    digits of the number to link (login mode only)
 * @param onSocket     (view) => void, called for every new socket so handlers can be attached
 * @param onOpen       () => void, called each time WhatsApp has accepted a login
 * @param onFatal      (reason, { code }) => void, the bridge must stop
 * @param lookUpVersion  async () => { ok: true, label, accepted, refused } | { ok: false, why, retry, slow }: switch to the
 *                       client version WhatsApp names as current (version.js). Absent when the lookup is switched off.
 * @param onVersionRejected  () => void, called when WhatsApp has rejected the client version and the current one is
 *                       about to be looked up: the moment to put the rejection on record (refusal.js)
 * @param versionRejected  true when an earlier run was told so and did not get as far as a different version. This run
 *                       then starts with the lookup instead of a login. Needs lookUpVersion.
 * @param say          (line) => void, operator-facing status lines (never message content)
 * @param state        shared status object, mutated in place
 */
export function createConnection({
  makeSocket, loadAuth, loginMode = false, pairPhone = '', onSocket = () => {}, onOpen = () => {}, onFatal, say = () => {},
  state, policy = defaultPolicy, setTimer = setTimeout, clearTimer = clearTimeout, lookUpVersion = null,
  onVersionRejected = () => {}, versionRejected = false,
}) {
  let current = null;        // read-only view of the live socket
  let attempt = 0;           // consecutive closes without a stable connection
  let opens = 0;
  let pending = null, stable = null;
  let pairingRequested = false;
  let stopped = false;
  // null: no version lookup since the last connection that held. Otherwise what the lookup found ('' while it runs).
  let lookedUp = null;
  let trial = null;          // the lookup's answer while the version it found is on trial
  let onRecord = false;      // the rejection being dealt with came from an earlier run's record, not from WhatsApp just now

  const fatal = (reason, extra = {}) => {
    if (stopped) return;
    stopped = true;
    clearTimer(pending); clearTimer(stable);
    state.conn = 'stopped';
    state.lastError = reason;
    onFatal(reason, extra);
  };

  async function open() {
    if (stopped) return;
    pending = null;
    let auth, saveCreds;
    try { ({ state: auth, saveCreds } = await loadAuth()); }
    catch { return fatal('Could not read the stored WhatsApp credentials.'); }
    if (stopped) return;

    // `me` alone is not proof: asking for a pairing code already writes it.
    // `account` only exists once WhatsApp has confirmed the link.
    const isLinked = () => !!auth?.creds?.me?.id && !!auth.creds.account;
    if (opens === 0) {
      if (!isLinked() && !loginMode) return fatal('This device is not linked. Run `npm run login -- --phone <number>` once, then start the bridge.');
      if (!isLinked() && !pairPhone) return fatal('Linking needs the phone number: `npm run login -- --phone <number>` (digits only, with country code).');
      if (isLinked() && loginMode) return fatal('This device is already linked. Start the bridge normally.');
    }
    opens++;

    let view;
    try { view = lockDown(makeSocket(auth)); }
    catch (e) { return scheduleAfterClose(undefined, isLinked(), `socket could not be created (${e?.name || 'Error'})`); }
    current = view;
    state.conn = 'connecting';
    view.ev.on('creds.update', (...a) => { try { const r = saveCreds(...a); r?.catch?.(() => {}); } catch { /* next update retries */ } });
    onSocket(view);

    view.ev.on('connection.update', u => {
      if (view !== current || stopped || !u) return;      // a superseded socket has no say

      if (u.qr && !isLinked() && loginMode && !pairingRequested) {
        // WhatsApp is ready to pair. Ask for a code exactly once per run.
        pairingRequested = true;
        Promise.resolve().then(() => view.requestPairingCode(pairPhone))
          .then(code => say(`Pairing code: ${code}\nOn the phone: WhatsApp → Linked devices → Link a device → Link with phone number instead.`))
          .catch(() => say('WhatsApp did not issue a pairing code. Wait a few minutes before running login again.'));
      }

      if (u.connection === 'connecting') state.conn = 'connecting';
      if (u.connection === 'open') {
        state.conn = 'open';
        state.me = view.user ? { id: view.user.id, name: view.user.name } : null;
        state.lastError = null;
        say('connected to WhatsApp');
        try { onOpen(); } catch { /* housekeeping must not disturb a connection */ }
        if (trial && !trial.kept) {  // WhatsApp took the login with the looked-up version: now it is worth keeping
          trial.kept = true;
          let note = '';
          try { note = trial.answer.accepted?.(); } catch { /* keeping it is a convenience, not a condition */ }
          if (note && typeof note === 'string') say(note);
        }
        clearTimer(stable);
        // Only a connection that held earns another lookup; one that opens and is rejected again does not.
        stable = setTimer(() => { attempt = 0; lookedUp = null; trial = null; }, STABLE_AFTER_MS);
      }
      if (u.connection === 'close') {
        const err = u.lastDisconnect?.error;
        const transport = transportFailure(err);
        const code = transport ? undefined : err?.output?.statusCode;
        current = null;
        try { view.end(undefined); } catch { /* already closed */ }
        scheduleAfterClose(Number.isInteger(code) ? code : undefined, isLinked(),
          transport ? `could not reach WhatsApp (${transport.what})` : `connection closed (${Number.isInteger(code) ? code : 'no code'})`, transport);
      }
    });
  }

  function scheduleAfterClose(code, linked, what, transport = null) {
    if (stopped) return;
    clearTimer(stable); clearTimer(pending);
    state.conn = 'closed';
    state.lastError = what;
    attempt++;
    const decision = policy({ code, linked, attempt, canLookUpVersion: typeof lookUpVersion === 'function' && lookedUp === null, transport });
    if (decision.action === 'exit') {
      const also = code === 405 && lookedUp ? ` The version looked up at web.whatsapp.com (${lookedUp}) was rejected as well.` : '';
      if (also) { try { trial?.answer.refused?.(); } catch { /* nothing was kept */ } }
      return fatal(decision.reason + also, { code });
    }
    const reconnect = () => { pending = setTimer(() => { open().catch(() => scheduleAfterClose(undefined, linked, 'reconnect failed')); }, decision.delayMs); };
    if (decision.action === 'lookup-version') {
      // One answer per failed login, whatever it is: a second 405 in a row ends above.
      lookedUp = '';
      // On record before the question is asked: this process may not live to hear the answer. A rejection that
      // an earlier run recorded stays as that run wrote it, with the time WhatsApp said so.
      if (!onRecord) { try { onVersionRejected(); } catch { /* said by the caller; the lookup goes ahead */ } }
      onRecord = false;
      say(`${what}: WhatsApp no longer accepts this client version; asking web.whatsapp.com for the current one`);
      const giveUp = why => fatal(`${policy({ code, linked, attempt }).reason}${why ? ` ${why}` : ''}`, { code });
      let asked = 0;
      const ask = () => {
        asked++;
        Promise.resolve().then(() => lookUpVersion()).then(found => {
          if (stopped) return;
          const why = typeof found?.why === 'string' ? found.why : '';
          if (found?.ok) {
            lookedUp = String(found.label);
            trial = { answer: found, kept: false };
            state.lastError = what;
            say(`client version is now ${lookedUp}${found.note ? ` (${found.note})` : ''}; reconnecting in ${Math.round(decision.delayMs / 1000)}s (attempt ${attempt})`);
            return reconnect();
          }
          // Waiting is for a service that runs unattended. While linking, a person is at the terminal: say why and end.
          if (found?.retry !== true || !linked) return giveUp(why);
          // The question did not get through. Like a dropped connection, that is waited out, not a reason to stop:
          // the same question again, with the same backoff, and no login in between. A server that answered
          // "busy" is asked at the slowest pace from the start.
          const wait = backoffMs(found.slow === true ? Infinity : asked);
          state.lastError = `${what}; the current client version could not be looked up yet`;
          say(`${why || 'Looking up the current version failed.'} No login is attempted meanwhile; asking again in ${Math.round(wait / 1000)}s (lookup ${asked})`);
          pending = setTimer(ask, wait);
        }, () => { if (!stopped) giveUp('Looking up the current version failed.'); });
      };
      ask();
      return;
    }
    say(`${what}; reconnecting in ${Math.round(decision.delayMs / 1000)}s (attempt ${attempt})`);
    reconnect();
  }

  return {
    // After a rejection on record, the first thing is the question, not the login that was refused.
    start: async () => {
      if (!versionRejected || typeof lookUpVersion !== 'function') return open();
      onRecord = true;
      return scheduleAfterClose(405, true, 'the client version was rejected (405) before this start');
    },
    stop() {
      stopped = true;
      clearTimer(pending); clearTimer(stable);
      state.conn = 'stopped';
      try { current?.end(undefined); } catch { /* already closed */ }
      current = null;
    },
    get socket() { return current; },
    get attempt() { return attempt; },
  };
}
