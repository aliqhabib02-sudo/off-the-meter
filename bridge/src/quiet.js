/**
 * Import this before anything else. It makes `console` silent for the whole
 * process, because a dependency of Baileys (libsignal) prints complete Signal
 * session records — private ratchet keys included — with console.info when a
 * session is replaced. Under systemd that output would land in the journal.
 *
 * The bridge's own status lines go through say(), straight to stderr.
 */
const nothing = () => {};
for (const name of ['log', 'info', 'debug', 'warn', 'error', 'trace', 'dir', 'dirxml', 'table', 'group', 'groupCollapsed',
  'groupEnd', 'time', 'timeEnd', 'timeLog', 'count', 'countReset', 'assert', 'profile', 'profileEnd', 'timeStamp']) {
  try { Object.defineProperty(console, name, { value: nothing, writable: false, configurable: false }); } catch { /* already locked */ }
}

/** Operator-facing status line. Callers never pass message content, keys or tokens. */
export const say = (line, tag = 'bridge') => { try { process.stderr.write(`[${tag}] ${line}\n`); } catch { /* stderr closed */ } };
