/**
 * The WhatsApp Web client version announced at login, and what happens when
 * WhatsApp stops accepting it.
 *
 * WhatsApp retires old web client versions; a login with one is answered with
 * 405. The remedy is the version WhatsApp's own web client carries today, which
 * is written in https://web.whatsapp.com/sw.js. After a 405 the bridge reads
 * that file: a GET to a WhatsApp host, with no cookie, credential or account
 * identifier in it. One number is taken from the answer. Nothing else in the
 * answer is used and nothing in it is executed. The only other time the file is
 * read is when a person runs `npm run check-version`.
 *
 * The version found is tried in one login. It is written to disk only after
 * WhatsApp has accepted it, and a saved version is used only while the setting
 * it replaced (WA_MCP_WA_VERSION, or the library's version) is unchanged.
 *
 * WA_MCP_VERSION_LOOKUP=0 turns the lookup after a 405 off; the bridge then stops on 405.
 */
import fs from 'node:fs';

export const VERSION_URL = 'https://web.whatsapp.com/sw.js';
/**
 * The two headers this request sets, the same two the library sends in its own lookup. They make the
 * request look like a browser opening the page, which is what WhatsApp's server expects for this file.
 * fetch adds its usual ones (accept, accept-encoding and the like); none of them identifies the account.
 */
const HEADERS = Object.freeze({
  'sec-fetch-site': 'none',
  'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
});
const TIMEOUT_MS = 20_000;
const MAX_BYTES = 8 * 1024 * 1024;
/** Each part of a version travels as an unsigned 32-bit number. */
const MAX_PART = 0xFFFFFFFF;

const WHY = {
  LOOKUP_NETWORK: 'web.whatsapp.com could not be reached',
  LOOKUP_HTTP: 'web.whatsapp.com did not serve the file',
  LOOKUP_TOO_LARGE: 'the answer from web.whatsapp.com was larger than expected',
  LOOKUP_NOT_FOUND: 'the answer from web.whatsapp.com did not contain a version',
};
/**
 * Failures that say nothing about the version, so that asking again later can help. No login is involved in asking.
 *   'soon'  the request did not arrive or the answer did not come back: the network or the proxy
 *   'later' WhatsApp's server answered that it is busy (408, 429, 5xx): asked again at the slowest pace only
 *   false   anything else, a redirect included, is an answer, and the same question would get it again
 */
const worthAnotherTry = (code, status) => (code === 'LOOKUP_NETWORK' ? 'soon'
  : code === 'LOOKUP_HTTP' && (status === 408 || status === 429 || status >= 500) ? 'later' : false);
/** An error that says which step failed and never carries any of the response. */
const failure = (code, status) => Object.assign(new Error(WHY[code]), { code, ...(status ? { status } : {}) });

export const isVersion = v => Array.isArray(v) && v.length === 3 && v[0] > 0 &&
  v.every(n => Number.isInteger(n) && n >= 0 && n <= MAX_PART);
export const formatVersion = v => (isVersion(v) ? v.join('.') : 'unknown');
export const sameVersion = (a, b) => isVersion(a) && isVersion(b) && a.every((n, i) => n === b[i]);
/** The only shape a lookup produces: [2, 3000, revision]. */
const isLookedUp = v => isVersion(v) && v[0] === 2 && v[1] === 3000 && v[2] > 0;

/** The version written in the text of sw.js, as [2, 3000, revision], or null. */
export function parseVersion(text) {
  if (typeof text !== 'string') return null;
  // Written as "client_revision":1058888057, with or without backslashes before the quotes. The number has to
  // end the way a value in that list ends (, or }), so a longer number, a decimal or a cut-off answer is not a version.
  const m = /\\?"client_revision\\?":\s*(\d{6,10})\s*[,}]/.exec(text);
  const revision = m ? Number(m[1]) : 0;
  return revision > 0 && revision <= MAX_PART ? [2, 3000, revision] : null;
}

/**
 * Ask WhatsApp which web client version is current.
 * @param fetch  the fetch to use. With a proxy it is the tunnel's (proxy.js), so the request takes the same route as everything else.
 * @returns      [2, 3000, revision]
 * @throws       Error with .code LOOKUP_NETWORK | LOOKUP_HTTP | LOOKUP_TOO_LARGE | LOOKUP_NOT_FOUND
 */
export async function lookUpVersion({ fetch, timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES } = {}) {
  if (typeof fetch !== 'function') throw failure('LOOKUP_NETWORK');
  const signal = AbortSignal.timeout(timeoutMs);
  let timer;
  // The signal ends a request that hangs; this ends the wait for a body that stops arriving without an error.
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(failure('LOOKUP_NETWORK')), timeoutMs + 1000); });
  const read = (async () => {
    let res;
    // A redirect is never followed. 'manual' hands it back as the answer it is (HTTP 3xx) instead of as a network error.
    try { res = await fetch(VERSION_URL, { method: 'GET', redirect: 'manual', headers: { ...HEADERS }, signal }); }
    catch { throw failure('LOOKUP_NETWORK'); }
    if (!res?.ok || !res.body) {
      try { await res?.body?.cancel(); } catch { /* already closed */ }
      throw failure('LOOKUP_HTTP', Number(res?.status) || 0);
    }
    const decoder = new TextDecoder();
    let text = '', bytes = 0;
    try {
      // Leaving the loop early cancels the stream, so an oversized answer is never read to its end.
      for await (const chunk of res.body) {
        bytes += chunk.byteLength;
        if (bytes > maxBytes) throw failure('LOOKUP_TOO_LARGE');
        text += decoder.decode(chunk, { stream: true });
      }
    } catch (e) { throw e?.code === 'LOOKUP_TOO_LARGE' ? e : failure('LOOKUP_NETWORK'); }
    // Parsed once, when complete: a number cut in half by a chunk boundary would read as a different version.
    const version = parseVersion(text);
    if (!version) throw failure('LOOKUP_NOT_FOUND');
    return version;
  })();
  read.catch(() => {});          // if the deadline wins, the late failure of the read has nowhere to go
  try { return await Promise.race([read, deadline]); } finally { clearTimeout(timer); }
}

/**
 * A version saved after an earlier lookup: { version, base, lookedUpAt }. base is the version the settings gave
 * when it was looked up. Anything in the file that the bridge would not have written means there is none.
 */
export function readSavedVersion(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 1024) return null;
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isLookedUp(o?.version) || !isVersion(o.base)) return null;
    const at = typeof o.looked_up_at === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]{8,12}Z$/.test(o.looked_up_at) ? o.looked_up_at : null;
    return { version: [...o.version], base: [...o.base], lookedUpAt: at };
  } catch { return null; }
}

/** Written beside the database, private to the owner, replaced in one step. */
export function saveVersion(file, { version, base }, now = new Date()) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.rmSync(tmp, { force: true });
    // 'wx': the file is created here or not at all, so nothing that was put in its place is written through.
    fs.writeFileSync(tmp, `${JSON.stringify({ version, base, looked_up_at: now.toISOString() })}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to remove */ }
    throw e;
  }
}

/** Forget the saved version. */
export function removeSavedVersion(file) {
  try { fs.rmSync(file, { force: true }); } catch { /* not a file of ours; left alone */ }
}

/**
 * Which version to announce at start. The settings give one: WA_MCP_WA_VERSION when set, otherwise the
 * version the library carries. A saved version replaces it only if it was looked up, and accepted by
 * WhatsApp, while the settings gave exactly that version. Change the setting (or the library) and the
 * setting is used as given, whatever was saved before.
 * @param saved  { version, base } from readSavedVersion, or null
 * @returns {{ version: number[]|null, source: 'bundled'|'configured'|'looked-up' }}
 */
export function chooseVersion({ configured = null, saved = null, bundled = null } = {}) {
  const fromSettings = isVersion(configured) ? { version: [...configured], source: 'configured' }
    : { version: isVersion(bundled) ? [...bundled] : null, source: 'bundled' };
  if (isLookedUp(saved?.version) && sameVersion(saved.base, fromSettings.version) && !sameVersion(saved.version, fromSettings.version)) {
    return { version: [...saved.version], source: 'looked-up' };
  }
  return fromSettings;
}

/**
 * Holds the version in use for the life of the process and replaces it when WhatsApp rejects it.
 * @param configured  WA_MCP_WA_VERSION as [a, b, c], or null
 * @param bundled     the version the library carries
 * @param file        where a looked-up version is kept between runs
 * @param lookup      async () => version; called by refresh() only
 * @param enabled     false when WA_MCP_VERSION_LOOKUP=0
 */
export function createVersionKeeper({ configured = null, bundled = null, file, lookup, enabled = true, now = () => new Date() }) {
  const saved = readSavedVersion(file);
  /** What the settings give, saved file aside. A looked-up version is kept only against this. */
  const fromSettings = chooseVersion({ configured, bundled });
  let current = chooseVersion({ configured, saved, bundled });
  let lookedUpAt = current.source === 'looked-up' ? saved.lookedUpAt : null;

  return Object.freeze({
    enabled,
    get version() { return current.version; },
    get source() { return current.source; },
    /** What the socket is given. null leaves the choice to the library, exactly as when nothing is configured. */
    forSocket: () => (current.source === 'bundled' ? null : current.version),
    /** For /status: two plain facts, nothing else. */
    status: () => ({ wa_version: formatVersion(current.version), wa_version_source: current.source }),
    describe() {
      const how = current.source === 'configured' ? 'set in WA_MCP_WA_VERSION'
        : current.source === 'looked-up' ? `looked up at web.whatsapp.com${lookedUpAt ? ` on ${lookedUpAt.slice(0, 10)}` : ''}`
        : 'the one the library carries';
      return `${formatVersion(current.version)} (${how})`;
    },
    /**
     * WhatsApp rejected the version in use. Ask for the current one and switch to it for the next login.
     * Nothing is written yet: the caller reports how that login went.
     * @returns {{ ok: true, label: string, note: string, accepted: () => string, refused: () => void }
     *          | { ok: false, why: string, retry?: boolean, slow?: boolean }}
     *          accepted  WhatsApp took the login: the version is saved. Returns a line to show, or ''.
     *          refused   WhatsApp rejected it as well: nothing of it is kept.
     *          retry     the lookup itself did not get through; the same question may be asked again
     *          slow      ... because WhatsApp's server said it is busy: ask again at the slowest pace only
     */
    async refresh() {
      if (!enabled) return { ok: false, why: 'Looking up the current version is switched off (WA_MCP_VERSION_LOOKUP=0).' };
      const rejected = current;
      let found;
      try { found = await lookup(); }
      catch (e) {
        const code = typeof e?.code === 'string' && WHY[e.code] ? e.code : 'LOOKUP_NETWORK';
        const status = Number(e?.status) || 0;
        const again = worthAnotherTry(code, status);
        return {
          ok: false, retry: again !== false, ...(again === 'later' ? { slow: true } : {}),
          why: `Looking up the current version failed: ${WHY[code]}${code === 'LOOKUP_HTTP' ? ` (HTTP ${status})` : ''}.`,
        };
      }
      if (!isLookedUp(found)) return { ok: false, why: `Looking up the current version failed: ${WHY.LOOKUP_NOT_FOUND}.` };
      if (sameVersion(found, rejected.version)) {
        return { ok: false, why: `web.whatsapp.com names ${formatVersion(found)} as current, and that is the version that was just rejected.` };
      }
      const mine = current = { version: [...found], source: 'looked-up' };
      const at = now();
      lookedUpAt = at.toISOString();
      let settled = false;
      return {
        ok: true,
        label: formatVersion(mine.version),
        note: rejected.source === 'configured' ? `WA_MCP_WA_VERSION (${formatVersion(rejected.version)}) is out of date and can be removed` : '',
        accepted() {
          if (settled || current !== mine) return '';
          settled = true;
          if (!isVersion(fromSettings.version)) return '';
          try { saveVersion(file, { version: mine.version, base: fromSettings.version }, at); return ''; }
          catch { return `client version ${formatVersion(mine.version)} could not be saved, so the next start will look it up again`; }
        },
        refused() {
          if (current !== mine) return;
          settled = true;
          removeSavedVersion(file);
        },
      };
    },
  });
}
