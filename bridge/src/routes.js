/**
 * The bridge's entire API surface: one status read and one media download.
 * There is no route that sends, marks read, or signals presence, and no flag
 * that can add one.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { HttpError, isInside, safeMediaPath } from './guards.js';

const EXT_BY_MIME = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
  'video/mp4': '.mp4', 'video/3gpp': '.3gp', 'audio/ogg': '.ogg', 'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a', 'application/pdf': '.pdf',
};

const isId = v => typeof v === 'string' && v.length > 0 && v.length <= 256;
const MAX_PARALLEL_DOWNLOADS = 3;

/** True when `p`, with every symbolic link in it resolved, is still under the media directory. */
function reallyInside(mediaDir, p) {
  try { return isInside(fs.realpathSync(mediaDir), fs.realpathSync(p)); } catch { return false; }
}

function freeBytesIn(dir) {
  try { const s = fs.statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } catch { return Infinity; }
}

/**
 * @param store          db.js
 * @param state          connection status object
 * @param mediaHandleOf  row -> { keyType, mediaKey, directPath, url, fileLength } | null
 * @param downloadMedia  async (handle) => Readable | Readable[] | Buffer   (CDN fetch + decrypt only)
 * @param mediaDir       absolute directory attachments are written under
 * @param maxBytes       largest attachment accepted
 * @param minFreeBytes   refuse to download when the disk would be left with less than this
 * @param phoneResend    whether WA_MCP_PHONE_RESEND is on (reported in /status, nothing more)
 * @param viaProxy       whether WA_MCP_PROXY is on (reported in /status, nothing more)
 * @param proxyError     () => what the proxy last answered instead of a tunnel, as one fixed word, or null
 * @param clientVersion  () => { wa_version, wa_version_source } (reported in /status, nothing more)
 */
export function buildRoutes({ store, state, mediaHandleOf, downloadMedia, mediaDir, maxBytes, minFreeBytes = 0,
  freeBytes = freeBytesIn, normId = x => x, phoneResend = false, viaProxy = false, proxyError = () => null, clientVersion = () => ({}) }) {
  const inflight = new Map();
  const tooLarge = () => new HttpError(413, `attachment is larger than ${Math.round(maxBytes / 1048576)} MB`);

  async function fetchMedia(chatJid, id) {
    if (store.isBlocked(chatJid)) throw new HttpError(404, 'no such message');
    const row = store.getVisibleMessage(chatJid, id);
    if (!row) throw new HttpError(404, 'no such message');
    if (row.media_path && isInside(mediaDir, row.media_path) && row.media_path !== mediaDir) {
      let st = null;
      try { st = fs.lstatSync(row.media_path); } catch { /* not downloaded any more */ }
      if (st?.isFile() && reallyInside(mediaDir, row.media_path)) return { path: row.media_path, bytes: st.size, mime: row.media_mime, kind: row.kind, cached: true };
    }
    const handle = mediaHandleOf(row);
    if (!handle) throw new HttpError(400, 'message has no downloadable media attached');
    if (handle.fileLength > maxBytes) throw tooLarge();

    const ext = (row.media_name ? path.extname(row.media_name) : '') || EXT_BY_MIME[row.media_mime] || '.bin';
    const out = safeMediaPath(mediaDir, chatJid, id, ext);
    fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
    // Nothing a sender controls can create a link here. If something on this machine
    // has, the file is not written through it.
    if (!reallyInside(mediaDir, path.dirname(out))) throw new HttpError(500, 'the media directory contains a symbolic link; refusing to write through it');
    if (freeBytes(mediaDir) - handle.fileLength < minFreeBytes) throw new HttpError(507, 'not enough free disk space for this attachment');
    const tmp = `${out}.${crypto.randomBytes(6).toString('hex')}.part`;

    let bytes = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        bytes += chunk.length;
        cb(bytes > maxBytes ? tooLarge() : null, chunk);
      },
    });
    try {
      const got = await downloadMedia(handle);
      const stages = Buffer.isBuffer(got) || got instanceof Uint8Array ? [Readable.from([Buffer.from(got)])] : [].concat(got);
      if (!stages.length || stages.some(s => !s || typeof s.pipe !== 'function')) throw new Error('no media stream');
      // pipeline() owns every stage: an error in any of them — a reset
      // connection, a stalled body, a failed integrity check — rejects here.
      await pipeline(...stages, meter, fs.createWriteStream(tmp, { mode: 0o600, flags: 'wx' }));
      fs.renameSync(tmp, out);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      if (e instanceof HttpError) throw e;
      // Deliberately generic: the underlying error can carry media URLs and keys.
      throw new HttpError(502, "media could not be downloaded; it may have expired on WhatsApp's servers");
    }
    store.setMediaPath(chatJid, id, out);
    return { path: out, bytes, mime: row.media_mime, kind: row.kind, cached: false };
  }

  return {
    'GET /status': async () => ({
      read_only: true,
      // 'on': the account's own phone is asked for messages this device could not read. Nothing else is ever sent.
      phone_resend: phoneResend ? 'on' : 'off',
      // 'proxy': WhatsApp is reached through the configured HTTP proxy. Never the proxy's address.
      network: viaProxy ? 'proxy' : 'direct',
      // What the proxy said when it was last asked for a tunnel and did not open one: 'HTTP 407' and the like, or a
      // fixed word. null once a tunnel has opened since, and always without a proxy. For whoever keeps the bridge running.
      proxy_error: viaProxy ? proxyError() ?? null : null,
      // The WhatsApp Web version announced at login, and whether it is the library's, the operator's or one looked up after a 405.
      ...clientVersion(),
      connected: state.conn === 'open',
      connection: state.conn,
      me: state.me ? { id: normId(state.me.id), name: state.me.name } : null,
      history_complete: !!state.historyDone,
      last_error: state.lastError,
      uptime_s: Math.round((Date.now() - state.startedAt) / 1000),
      ...store.stats(),
    }),
    'POST /download': async b => {
      if (!isId(b.jid) || !isId(b.id)) throw new HttpError(400, 'jid and id are required');
      const k = JSON.stringify([b.jid, b.id]);
      if (!inflight.has(k)) {
        if (inflight.size >= MAX_PARALLEL_DOWNLOADS) throw new HttpError(429, 'too many downloads in progress; try again shortly');
        inflight.set(k, fetchMedia(b.jid, b.id).finally(() => inflight.delete(k)));
      }
      return inflight.get(k);
    },
  };
}
