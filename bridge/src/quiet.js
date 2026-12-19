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

// Whoever reads stderr may go away (a log collector that restarts, a supervisor that was killed). That must cost
// the status lines, not the bridge: without a listener the failed write is an uncaught error and ends the process.
process.stderr.on('error', () => {});
// Where nothing else stamps the lines (a plain log file), WA_MCP_LOG_TIME=1 puts the time in front of each.
const stamp = () => (process.env.WA_MCP_LOG_TIME === '1' ? `${new Date().toISOString()} ` : '');

/** Operator-facing status line. Callers never pass message content, keys or tokens. */
export const say = (line, tag = 'bridge') => {
  try { process.stderr.write(`${stamp()}[${tag}] ${line}\n`); } catch { /* stderr closed */ }
};
