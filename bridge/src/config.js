import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Everything these processes create (auth keys, database, WAL, media) is
// private to the owning user, whatever umask the service manager hands us.
process.umask(0o077);

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');

// Optional .env next to the code; a systemd EnvironmentFile works just as well.
if (process.env.WA_MCP_NO_DOTENV !== '1') {
  try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* no .env, fine */ }
}

const int = (v, fallback) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** The single directory that holds auth keys, the database and downloaded media. */
export const DATA_DIR  = process.env.WA_MCP_DATA ? path.resolve(process.env.WA_MCP_DATA) : path.join(ROOT, 'data');
export const AUTH_DIR  = path.join(DATA_DIR, 'auth');
export const MEDIA_DIR = path.join(DATA_DIR, 'media');
export const DB_PATH   = path.join(DATA_DIR, 'whatsapp.db');

/** The API listens on IPv4 loopback only. This is not configurable. */
export const BRIDGE_HOST = '127.0.0.1';
export const BRIDGE_PORT = int(process.env.WA_MCP_PORT, 8776);
export const BRIDGE_URL  = `http://${BRIDGE_HOST}:${BRIDGE_PORT}`;

export const TOKEN_MIN_LENGTH = 32;
/** Shared secret between the MCP server and the bridge. Empty when unset. */
export const TOKEN = (process.env.WA_MCP_TOKEN || '').trim();
/** The bridge refuses to start, and the MCP refuses to call it, without a strong token. */
export function requireToken() {
  if (!TOKEN) throw new Error('WA_MCP_TOKEN is not set. Generate one with `openssl rand -hex 32` and set it for both the bridge and the MCP server.');
  if (TOKEN.length < TOKEN_MIN_LENGTH) throw new Error(`WA_MCP_TOKEN must be at least ${TOKEN_MIN_LENGTH} characters.`);
  return TOKEN;
}

/** Ask WhatsApp for the largest history dump it will give on link. Off by default. */
export const FULL_HISTORY = process.env.WA_MCP_FULL_HISTORY === '1';
/**
 * When a message arrives that this device cannot read, ask the account's own
 * phone for a copy. That request is the only message the bridge ever sends,
 * and it goes to the owner's own number. WA_MCP_PHONE_RESEND=0 switches it
 * off; the bridge then sends no message of any kind.
 */
export const PHONE_RESEND = process.env.WA_MCP_PHONE_RESEND !== '0';
/**
 * WA_MCP_PROXY=1: reach WhatsApp through the HTTP proxy named in HTTPS_PROXY
 * (or ALL_PROXY), for a machine with no direct route out. Unset or 0: those
 * variables are ignored and connections are direct. Any other value is an
 * error, so that a proxy address put here by mistake is noticed.
 */
const proxySetting = (process.env.WA_MCP_PROXY ?? '').trim();
export const USE_PROXY = proxySetting === '1';
export const PROXY_SETTING_ERROR = ['', '0', '1'].includes(proxySetting) ? null
  : 'WA_MCP_PROXY must be 1 or 0. The proxy address itself is read from HTTPS_PROXY (or ALL_PROXY).';
/** How names are compared: compatibility-normalised, lower case, no invisible characters, single spaces. */
export const normName = s => (typeof s === 'string'
  ? s.normalize('NFKC').toLowerCase().replace(/[\u00AD\u034F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g, '').replace(/\s+/g, ' ').trim()
  : '');

/**
 * WA_MCP_BLOCKLIST: comma-separated chats and people to never store or expose.
 * Each entry is one of
 *   - a JID                  ("1203630...@g.us")     matches that exact chat or person
 *   - a phone number         ("+1 555 000 1111")     full number with country code; punctuation is ignored;
 *                                                    matches that exact number, never part of another one
 *   - a name or part of one  ("family")              at least 3 characters; matches inside names only
 * An entry that cannot work (a number without country code, a one-letter name)
 * is an error, and the bridge refuses to start rather than run with a
 * blocklist that silently matches nothing or everything.
 */
export function parseBlocklist(raw) {
  const terms = [], errors = [], seen = new Set();
  String(raw || '').split(',').forEach((piece, i) => {
    const entry = piece.trim();
    if (!entry) return;
    const bad = why => errors.push(`WA_MCP_BLOCKLIST entry ${i + 1} ${why}`);   // never echo the entry itself
    let term;
    if (entry.includes('@')) {
      const v = entry.toLowerCase().replace(/:\d+@/, '@');
      if (!/^[a-z0-9._-]+@[a-z0-9.]+$/.test(v)) return bad('is not a valid JID');
      term = { kind: 'jid', value: v };
    } else if (/^[+\d][\d\s().+-]*$/.test(entry)) {
      let digits = entry.replace(/\D/g, '');
      if (digits.startsWith('00')) digits = digits.slice(2);
      if (digits.startsWith('0')) return bad('is a phone number without its country code');
      if (digits.length < 7 || digits.length > 20) return bad('is not a full phone number (7 to 20 digits, with country code); for a group use its JID');
      term = { kind: 'number', value: digits };
    } else {
      const v = normName(entry);
      if ([...v].length < 3) return bad('is too short for a name (at least 3 characters)');
      term = { kind: 'name', value: v };
    }
    term.key = `${term.kind}:${term.value}`;
    if (!seen.has(term.key)) { seen.add(term.key); terms.push(term); }
  });
  return { terms, errors };
}
const blocklist = parseBlocklist(process.env.WA_MCP_BLOCKLIST);
export const BLOCK_TERMS = blocklist.terms;
export const BLOCKLIST_ERRORS = blocklist.errors;
/** Largest attachment the bridge will download, in bytes. */
export const MEDIA_MAX_BYTES = int(process.env.WA_MCP_MEDIA_MAX_MB, 200) * 1024 * 1024;
/** Downloads are refused when they would leave the data disk with less free space than this. */
export const MEDIA_MIN_FREE_BYTES = int(process.env.WA_MCP_MIN_FREE_MB, 500) * 1024 * 1024;

/** Only these levels are accepted: lower ones make Baileys log protocol traffic. */
export const LOG_LEVEL = ['warn', 'error', 'fatal', 'silent'].includes(process.env.WA_MCP_LOG) ? process.env.WA_MCP_LOG : 'warn';

/**
 * WhatsApp Web client version to advertise, e.g. "2.3000.1023223821".
 * Unset means the version bundled with the pinned Baileys release. No version
 * is ever fetched from a host that is not WhatsApp's (see version.js).
 */
const waVersion = (() => {
  const raw = (process.env.WA_MCP_WA_VERSION || '').trim();
  if (!raw) return { value: null, error: null };
  // Three whole numbers, each one that fits the 32 bits it travels in. Anything else stops the start:
  // a value that was silently dropped would leave the operator believing it is in use.
  const parts = raw.split(/[.,]/).map(s => (/^\d{1,10}$/.test(s.trim()) ? Number(s.trim()) : NaN));
  if (parts.length !== 3 || parts.some(n => !Number.isInteger(n) || n > 0xFFFFFFFF) || parts[0] === 0) {
    return { value: null, error: 'WA_MCP_WA_VERSION must look like 2.3000.1023223821' };
  }
  return { value: parts, error: null };
})();
export const WA_VERSION = waVersion.value;
/** Set when WA_MCP_WA_VERSION is not a version. The bridge refuses to start; the value is not echoed. */
export const WA_VERSION_ERROR = waVersion.error;

/**
 * When WhatsApp rejects the client version (405), read the current one from
 * web.whatsapp.com and log in again with it (version.js). On unless
 * WA_MCP_VERSION_LOOKUP=0; then a 405 stops the bridge.
 */
export const VERSION_LOOKUP = process.env.WA_MCP_VERSION_LOOKUP !== '0';

const argv = process.argv.slice(2);
/** `--check-version`: read the current version from web.whatsapp.com over the bridge's own route, print it, and exit. */
export const CHECK_VERSION = argv.includes('--check-version');
/**
 * Linking only ever happens when the bridge is started with --login. A bridge
 * started normally that finds itself unlinked exits; it never asks WhatsApp
 * for a pairing code on its own.
 */
export const LOGIN_MODE = argv.includes('--login');
/** Number to link, digits only with country code: `--login --phone <n>` or WA_MCP_PAIR_PHONE. */
export const PAIR_PHONE = (() => {
  const i = argv.findIndex(a => a === '--phone' || a === '--pair');
  const raw = (i >= 0 ? argv[i + 1] : '') || process.env.WA_MCP_PAIR_PHONE || '';
  return String(raw).replace(/\D/g, '');
})();

/** `--acknowledge`: a person has dealt with a login WhatsApp refused; allow a start again. See refusal.js. */
export const ACKNOWLEDGE = argv.includes('--acknowledge');
/** Where a refused login is noted, so that it is not repeated after a restart of the bridge or of the machine. */
export const REFUSAL_FILE = path.join(DATA_DIR, 'refused.json');

/** Exit status for "do not restart me": bad config, unlinked, logged out, banned, replaced. */
export const EXIT_FATAL = 78;

export function ensureDirs() {
  for (const d of [DATA_DIR, AUTH_DIR, MEDIA_DIR]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    // mkdir's mode is ignored for a directory that already exists.
    fs.chmodSync(d, 0o700);
  }
}
