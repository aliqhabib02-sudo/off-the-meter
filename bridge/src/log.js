/**
 * The logger handed to Baileys. Baileys attaches whatever it has at hand to
 * its warnings — message keys, sender ids, whole protocol stanzas, error
 * objects that carry them — so nothing it passes is written as given. A log
 * line consists of the level, the time, Baileys' own fixed description of the
 * event (with anything that looks like an id or a number removed) and, for
 * errors, the error's class and status code. No field of the logged object is
 * copied.
 */
import pino from 'pino';

/** Remove anything that could identify a person, a chat or a message from a free-text line. */
export const scrub = s => String(s ?? '')
  .replace(/\S*@\S*/g, '[id]')                              // JIDs, addresses
  .replace(/https?:\S+/gi, '[url]')
  .replace(/\b(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{10,}\b/g, '[id]')   // message ids, hashes, keys
  .replace(/[A-Za-z0-9_+\/=-]{20,}/g, '[id]')                // long tokens without a digit (hex or base64 can be)
  .replace(/\d{5,}/g, '[n]')                                // phone numbers, counters
  .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
  .slice(0, 160);

const label = v => (typeof v === 'string' || typeof v === 'number' ? scrub(String(v)).slice(0, 40) : undefined);

/** What may be said about an error: its class and its code. Never its message, data or stack. */
function describeError(obj) {
  if (!obj || typeof obj !== 'object') return {};
  const e = obj instanceof Error ? obj : [obj.err, obj.error, obj.e].find(x => x && typeof x === 'object');
  if (!e) return {};
  const out = {};
  const name = label(e.name), code = label(e.code ?? e.output?.statusCode ?? e.statusCode);
  if (name) out.error = name;
  if (code) out.code = code;
  return out;
}

export function makeLogger(level, destination = pino.destination(2)) {
  const logger = pino({
    level,
    base: null,
    hooks: {
      logMethod(args, method) {
        const first = args[0];
        const msg = typeof first === 'string' ? first : typeof args[1] === 'string' ? args[1] : '';
        method.call(this, describeError(first), scrub(msg));
      },
    },
  }, destination);
  // Child loggers would add their bindings to every line; there is nothing in them we want.
  logger.child = () => logger;
  return logger;
}
