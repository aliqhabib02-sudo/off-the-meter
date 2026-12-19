// Shared test plumbing. Every test file runs in its own process with its own
// throwaway data directory. Nothing here, or in any test, contacts WhatsApp.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { signRequest, verifyResponse, PROOF_HEADER } from '../src/auth.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TOKEN = 'test-token-0123456789abcdefghijklmnopqrstuvwxyz-ABCDEFG';

export function tmpDataDir(tag = 'wa') {
  return fs.mkdtempSync(path.join(os.tmpdir(), `wamcp-${tag}-`));
}

/** Point this process's config at a fresh data dir. Call before importing src modules. */
export function useFreshEnv({ blocklist = '', token = TOKEN } = {}) {
  const dir = tmpDataDir();
  Object.assign(process.env, { WA_MCP_NO_DOTENV: '1', WA_MCP_DATA: dir, WA_MCP_BLOCKLIST: blocklist, WA_MCP_TOKEN: token, TZ: 'UTC' });
  for (const k of ['WA_MCP_FULL_HISTORY', 'WA_MCP_PAIR_PHONE', 'WA_MCP_WA_VERSION', 'WA_MCP_VERSION_LOOKUP', 'WA_MCP_LOG', 'WA_MCP_PORT']) delete process.env[k];
  return dir;
}

/** Put this in `authorization` to have request() sign the call the way the MCP server does. */
export const SIGNED = 'sign-this-request';

/**
 * Raw HTTP request, so tests control Host/Origin/Content-Type exactly.
 * `signWith` is the token used for signing (default: the right one). The result
 * says whether the answer carried the bridge's proof (`proven`).
 */
export function request(port, { method = 'GET', path: p = '/', headers = {}, body, host, connectTo = '127.0.0.1', signWith = TOKEN, now } = {}) {
  let nonce = null;
  headers = { ...headers };
  if (headers.authorization === SIGNED) {
    const signed = signRequest(signWith, { method, path: p, body: body ?? '', ...(now ? { now } : {}) });
    headers.authorization = signed.header; nonce = signed.nonce;
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: connectTo, port, method, path: p, headers: { ...(host ? { host } : {}), ...headers }, agent: false }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
        const proven = !!nonce && verifyResponse(signWith, res.headers[PROOF_HEADER], { nonce, status: res.statusCode, body: text });
        resolve({ status: res.statusCode, text, json, headers: res.headers, proven, sent: headers });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export const authed = (extra = {}) => ({ authorization: SIGNED, 'content-type': 'application/json', ...extra });

export function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

/** Run a node script to completion; returns { code, stdout, stderr }. */
export function run(args, { env = {}, timeoutMs = 20000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env: { PATH: process.env.PATH, WA_MCP_NO_DOTENV: '1', TZ: 'UTC', ...env } });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
}

/* ---- WhatsApp message fixtures (plain objects in Baileys' WAMessage shape) ---- */

let seq = 0;
export const nextId = () => `3EB0${(++seq).toString(16).toUpperCase().padStart(16, '0')}`;
export const GROUP = '120363000000000001@g.us';
export const ALICE = '15550001111@s.whatsapp.net';
export const BOB = '15550002222@s.whatsapp.net';

// Fixture timestamps are in the recent past (a timestamp from the future is replaced on ingest).
export const T0 = 1_750_000_000;

export function msg({ chat = GROUP, from = ALICE, name = 'Alice', fromMe = false, ts = T0, id = nextId(), message, alt, participantAlt } = {}) {
  const group = chat.endsWith('@g.us') || chat.endsWith('@broadcast');
  return {
    key: { remoteJid: chat, id, fromMe, ...(group && !fromMe ? { participant: from } : {}), ...(alt ? { remoteJidAlt: alt } : {}),
      ...(participantAlt ? { participantAlt } : {}) },
    messageTimestamp: ts,
    pushName: fromMe ? undefined : name,
    message,
  };
}
export const textMsg = (text, o = {}) => msg({ ...o, message: { conversation: text } });
/** A message that arrived but could not be read, as Baileys reports it: a key and an envelope, no content. (2 = CIPHERTEXT) */
export const unreadableMsg = ({ why = 'Bad MAC', ...o } = {}) => ({ ...msg(o), message: undefined, messageStubType: 2, messageStubParameters: [why] });

/** Every fixture attachment uses this key; test/fake-cdn.mjs encrypts with it. The path names the key type. */
export const MEDIA_KEY = Buffer.alloc(32, 7);
const media = (keyType, extra = {}) => ({
  url: `https://mmg.whatsapp.net/v/t62.7118-24/${keyType}.enc?ccb=11-4`,
  directPath: `/v/t62.7118-24/${keyType}.enc?ccb=11-4`,
  mediaKey: MEDIA_KEY, fileEncSha256: Buffer.alloc(32, 1), fileSha256: Buffer.alloc(32, 2),
  fileLength: 1234, ...extra,
});
export const imageMsg = (caption, o = {}, extra = {}) => msg({ ...o, message: { imageMessage: media('image', { mimetype: 'image/jpeg', caption, ...extra }) } });
export const videoMsg = (caption, o = {}, extra = {}) => msg({ ...o, message: { videoMessage: media('video', { mimetype: 'video/mp4', caption, seconds: 12, ...extra }) } });
export const voiceMsg = (o = {}, extra = {}) => msg({ ...o, message: { audioMessage: media('audio', { mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 9, ...extra }) } });
export const docMsg = (fileName, o = {}, extra = {}) => msg({ ...o, message: { documentMessage: media('document', { mimetype: 'application/pdf', fileName, ...extra }) } });
