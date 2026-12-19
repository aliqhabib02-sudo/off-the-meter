/**
 * What to do when the WhatsApp socket closes. Free of imports so the policy
 * can be tested without a connection.
 *
 * WhatsApp status codes (Baileys DisconnectReason):
 *   401 loggedOut · 403 forbidden · 408 timedOut/connectionLost · 411 multideviceMismatch
 *   428 connectionClosed · 440 connectionReplaced · 500 badSession · 503 unavailableService
 *   515 restartRequired
 * and, not in that list, 405: the answer to a login with a client version WhatsApp no longer accepts.
 *
 * 405 is the one of these the bridge can put right by itself: it can ask WhatsApp which
 * version is current (version.js) and log in again with that. It does so once per failed
 * login. If that login is refused as well, it stops like the others.
 */

/**
 * These codes count only when WhatsApp itself said them, inside the session. The connection under the session can
 * fail too (no route, the proxy, TLS), and the library reports such a failure with a status of its own making, 500
 * for anything it does not recognise. That is not WhatsApp's verdict on anything; see `transport` below and wa.js.
 */

/** Codes where trying again cannot help and repeating looks like abuse. */
const FATAL = {
  401: 'This device was logged out or unlinked. Link it again with `npm run login -- --phone <number>`.',
  403: 'WhatsApp refused this account (403 forbidden). Check the account on the phone before trying again.',
  // The same login would be refused the same way every time; only a different version can help.
  405: 'WhatsApp rejected this client version (405) and the bridge could not correct that by itself. Set WA_MCP_WA_VERSION to the current WhatsApp Web version (see README, Configure) and start again.',
  411: 'Multi-device mismatch (411). Update WhatsApp on the phone, then link again.',
  440: 'Another client is using these credentials (440 connection replaced). Only one bridge may run.',
  500: 'The stored session is invalid (500 bad session). Link again with `npm run login -- --phone <number>`.',
};

/** HTTP answers to the connection itself that mean "not now": waited out like a dropped connection. */
const WAIT_OUT_HTTP = [408, 425, 429];
const turnedAway = http => `WhatsApp's server turned the connection away before any login (HTTP ${http}). That is about this network address or this client, not about the linked session, which is untouched. Find out why before starting again.`;

export const BACKOFF_BASE_MS = 2_000;
export const BACKOFF_MAX_MS  = 5 * 60_000;
/** A connection that stayed open this long resets the backoff. */
export const STABLE_AFTER_MS = 60_000;
/** While waiting for the pairing code to be entered, give up after this many closed sockets. */
export const MAX_LINK_ATTEMPTS = 3;

/** Delay before reconnect attempt number `attempt` (1-based), with ±20% jitter. */
export function backoffMs(attempt, rand = Math.random) {
  const exp = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(30, Math.max(0, attempt - 1)));
  return Math.round(exp * (0.8 + 0.4 * rand()));
}

/**
 * @param code     status code of the close, if any
 * @param linked   whether this device is linked to an account
 * @param attempt  consecutive closes without a stable connection, including this one
 * @param canLookUpVersion  the current version may be looked up now: the lookup is on, and
 *                          there has been none since the last login that succeeded
 * @param transport  set when the close was not WhatsApp speaking but the connection under the session failing
 *                   (wa.js, transportFailure): { http } when a server answered the connection itself with an HTTP
 *                   status, {} for everything else. `code` is ignored then.
 * @returns {{action:'exit', reason:string} | {action:'reconnect', delayMs:number} | {action:'lookup-version', delayMs:number}}
 */
export function onClose({ code, linked, attempt, canLookUpVersion = false, rand = Math.random, transport = null }) {
  const gaveUpLinking = !linked && attempt >= MAX_LINK_ATTEMPTS;
  if (transport) {
    // No login was made, so nothing here is about the account or the session, and nothing is noted as a refusal.
    // The one thing not to repeat unattended: a server at WhatsApp's address that turns the connection itself away.
    const http = Number(transport.http) || 0;
    if (http >= 400 && http < 500 && !WAIT_OUT_HTTP.includes(http)) return { action: 'exit', reason: turnedAway(http) };
    code = undefined;
  }
  if (code === 405 && canLookUpVersion && !gaveUpLinking) return { action: 'lookup-version', delayMs: backoffMs(attempt, rand) };
  if (FATAL[code]) return { action: 'exit', reason: FATAL[code] };
  if (gaveUpLinking) {
    return { action: 'exit', reason: 'Linking was not completed. Run `npm run login -- --phone <number>` when ready to enter the code.' };
  }
  // 515 is WhatsApp asking for an immediate reconnect, normally right after pairing.
  if (code === 515 && attempt <= 2) return { action: 'reconnect', delayMs: 0 };
  return { action: 'reconnect', delayMs: backoffMs(attempt, rand) };
}
