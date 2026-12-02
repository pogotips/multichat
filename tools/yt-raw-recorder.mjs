#!/usr/bin/env node
// Anonymous raw-frame recorder — waits for a channel's YouTube live stream,
// then appends every raw get_live_chat response of that stream to
// ~/yt-raw/<videoId>.jsonl so a staged incoming live-redirect can be proven
// present or absent in the ANONYMOUS feed (the same feed tools/yt-poller sees).
//
// No cookies, no auth, no API key, no posts anywhere — fetch only, to YouTube.
// Not part of the poller: never imported by tools/yt-poller, not in its
// Dockerfile COPY list, no deps beyond Node's built-in fetch (Node >=20.3, for AbortSignal.any).
//
// Usage:
//   node tools/yt-raw-recorder.mjs <channelId|@handle>
//   node tools/yt-raw-recorder.mjs --video <videoId>      (fixed video, e.g. smoke tests)
//   YT_RAW_DIR=/some/dir ...                              (default ~/yt-raw)
//
// Output, one JSON object per line, append-only, written synchronously per line:
//   {"receivedAt": ISO, "raw": <get_live_chat response, untouched>}
//   {"receivedAt": ISO, "page": {"source", "videoId", "ytInitialData"|"html"}}
//     at every connect: the /live page the poller resolves from, plus the
//     /live_chat page (whose ytInitialData carries the chat's initial actions,
//     incl. any banner already pinned before we connected).
//
// Fetch path mirrors the poller's library (youtube-chat getOptionsFromLivePage:
// same regexes, same first-continuation pick) plus the desktop UA and
// Accept-Language header YouTube requires, else it serves an interstitial.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36';
export const HEADERS = { 'user-agent': BROWSER_UA, 'accept-language': 'en-US,en;q=0.9' };
export const MAX_FILE_BYTES = 1024 * 1024 * 1024; // 1 GB
export const POLL_INTERVAL_MS = 1_000; // youtube-chat's default
export const HEARTBEAT_MS = 60_000;
export const FETCH_TIMEOUT_MS = 15_000;
export const WAIT_LIVE_MS = 30_000; // between "not live yet" probes
export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;
export const MAX_CONSECUTIVE_ERRORS = 10; // then drop the session and re-resolve

// ---------------------------------------------------------------- pure parts

// "UC..." (24 chars) is a channel id; anything else is a handle.
export function parseTarget(arg) {
  const s = String(arg || '').trim();
  if (!s) return null;
  if (/^UC[A-Za-z0-9_-]{22}$/.test(s)) return { channelId: s };
  const handle = s.replace(/^@/, '');
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(handle)) return null;
  return { handle };
}

export function liveUrlFor(target) {
  if (target.videoId) return `https://www.youtube.com/watch?v=${encodeURIComponent(target.videoId)}`;
  if (target.channelId) return `https://www.youtube.com/channel/${target.channelId}/live`;
  return `https://www.youtube.com/@${target.handle}/live`;
}

// Same extraction as youtube-chat's getOptionsFromLivePage, but returns a
// reason instead of throwing. { ok: true, videoId, apiKey, clientVersion,
// continuation } | { ok: false, reason }.
export function parseLivePage(html) {
  const idMatch = html.match(/<link rel="canonical" href="https:\/\/www.youtube.com\/watch\?v=(.+?)">/);
  if (!idMatch) return { ok: false, reason: 'not_found' };
  const videoId = idMatch[1];
  // Scraped text goes into a file path and URLs: only a real 11-char id passes,
  // anything else takes the same path as "no video found".
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return { ok: false, reason: 'not_found' };
  if (/['"]isReplay['"]:\s*(true)/.test(html)) return { ok: false, reason: 'replay', videoId };
  const key = html.match(/['"]INNERTUBE_API_KEY['"]:\s*['"](.+?)['"]/);
  if (!key) return { ok: false, reason: 'no_api_key', videoId };
  const ver = html.match(/['"]clientVersion['"]:\s*['"]([\d.]+?)['"]/);
  if (!ver) return { ok: false, reason: 'no_client_version', videoId };
  const cont = html.match(/['"]continuation['"]:\s*['"](.+?)['"]/);
  if (!cont) return { ok: false, reason: 'no_continuation', videoId };
  return { ok: true, videoId, apiKey: key[1], clientVersion: ver[1], continuation: cont[1] };
}

// Pulls the ytInitialData object out of a page. Brace-matches (string-aware)
// from the assignment instead of regexing to the closing `;</script>`, which
// breaks on payloads containing that sequence. Returns null when absent or
// unparsable — the caller then stores the raw html instead.
export function extractInitialData(html) {
  const m = html.match(/(?:window\[['"]ytInitialData['"]\]|var ytInitialData)\s*=\s*/);
  if (!m) return null;
  const start = html.indexOf('{', m.index + m[0].length);
  if (start === -1 || start !== m.index + m[0].length) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

// Next continuation token from a get_live_chat response, or null (stream over).
export function nextContinuation(resp) {
  const c = resp?.continuationContents?.liveChatContinuation?.continuations?.[0];
  return c?.invalidationContinuationData?.continuation
    || c?.timedContinuationData?.continuation
    || null;
}

// Distinct non-chat action types in one response. Chat rows (addChatItemAction)
// are excluded; everything else is named by its action key. A banner command is
// expanded to its content renderer (banner:liveChatBannerRedirectRenderer) —
// that is the one that proves a redirect. Reactions (frameworkUpdates payload
// keys) are included as framework:<payloadKey>.
export function nonChatActionTypes(resp) {
  const out = new Set();
  const actions = resp?.continuationContents?.liveChatContinuation?.actions;
  for (const action of Array.isArray(actions) ? actions : []) {
    if (!action || typeof action !== 'object') continue;
    for (const key of Object.keys(action)) {
      if (key === 'clickTrackingParams' || key === 'addChatItemAction') continue;
      out.add(key);
      if (key === 'addBannerToLiveChatCommand') {
        const contents = action[key]?.bannerRenderer?.liveChatBannerRenderer?.contents;
        for (const ck of Object.keys(contents || {})) out.add(`banner:${ck}`);
      }
    }
  }
  const mutations = resp?.frameworkUpdates?.entityBatchUpdate?.mutations;
  for (const mut of Array.isArray(mutations) ? mutations : []) {
    for (const pk of Object.keys(mut?.payload || {})) out.add(`framework:${pk}`);
  }
  return [...out];
}

export function formatResponseLine(receivedAt, raw) {
  return `${JSON.stringify({ receivedAt: new Date(receivedAt).toISOString(), raw })}\n`;
}

export function formatPageLine(receivedAt, { source, videoId, html }) {
  const ytInitialData = extractInitialData(html);
  const page = ytInitialData ? { source, videoId, ytInitialData } : { source, videoId, html };
  return `${JSON.stringify({ receivedAt: new Date(receivedAt).toISOString(), page })}\n`;
}

// Exponential backoff, 1s doubling to a 60s cap. attempt is 1-based.
export function backoffMs(attempt) {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1));
}

export function formatHeartbeat({ videoId, responses, bytes, actionTypes }) {
  const types = [...actionTypes].sort().join(',') || '-';
  return `[yt-raw] ${videoId || 'waiting-for-live'} responses=${responses} bytes=${bytes} nonChatActionTypes=${types}`;
}

// Byte accounting for one output file. `bytes` starts at the file's existing
// size so a reconnect to the same video continues towards the same cap.
// wouldExceed() is checked BEFORE writing so the file never passes the cap.
export function createByteBudget(initialBytes, maxBytes = MAX_FILE_BYTES) {
  let bytes = initialBytes;
  return {
    get bytes() {
      return bytes;
    },
    wouldExceed: (n) => bytes + n > maxBytes,
    add: (n) => {
      bytes += n;
    },
  };
}

// ------------------------------------------------------------------ I/O part

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() {
    clearTimeout(t);
    signal.removeEventListener('abort', done);
    resolve();
  }
  signal.addEventListener('abort', done);
});

function withTimeout(signal) {
  return AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
}

async function fetchText(url, signal) {
  const res = await fetch(url, { headers: HEADERS, signal: withTimeout(signal) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.text();
}

async function fetchLiveChat({ apiKey, clientVersion, continuation }, signal) {
  const res = await fetch(`https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { ...HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ context: { client: { clientVersion, clientName: 'WEB' } }, continuation }),
    signal: withTimeout(signal),
  });
  if (!res.ok) throw new Error(`get_live_chat -> HTTP ${res.status}`);
  return res.json();
}

export async function run(target, { outDir = path.join(os.homedir(), 'yt-raw'), log = console.log, err = console.error } = {}) {
  const ac = new AbortController();
  const stop = () => ac.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  fs.mkdirSync(outDir, { recursive: true });

  // Per-video state, kept across reconnects of the same video.
  const files = new Map(); // videoId -> { fd, budget, responses, actionTypes, capped }
  let current = null;
  const openFile = (videoId) => {
    let f = files.get(videoId);
    if (f) return f;
    const file = path.join(outDir, `${videoId}.jsonl`);
    const fd = fs.openSync(file, 'a');
    f = { file, fd, budget: createByteBudget(fs.fstatSync(fd).size), responses: 0, actionTypes: new Set(), capped: false };
    files.set(videoId, f);
    log(`[yt-raw] recording ${videoId} -> ${file}`);
    return f;
  };
  const write = (f, line) => {
    const n = Buffer.byteLength(line);
    if (f.budget.wouldExceed(n)) {
      if (!f.capped) {
        f.capped = true;
        err(`[yt-raw] !!! SIZE CAP: ${f.file} reached ${MAX_FILE_BYTES} bytes — RECORDING STOPPED for this video !!!`);
      }
      return false;
    }
    fs.writeSync(f.fd, line);
    f.budget.add(n);
    return true;
  };

  const hb = setInterval(() => {
    log(formatHeartbeat(current
      ? { videoId: current.videoId, responses: current.f.responses, bytes: current.f.budget.bytes, actionTypes: current.f.actionTypes }
      : { videoId: null, responses: 0, bytes: 0, actionTypes: new Set() }));
  }, HEARTBEAT_MS);

  let waitErrors = 0;
  while (!ac.signal.aborted) {
    // 1. resolve the live video
    let opts;
    try {
      const html = await fetchText(liveUrlFor(target), ac.signal);
      const parsed = parseLivePage(html);
      if (!parsed.ok) {
        if (waitErrors++ === 0 || waitErrors % 20 === 0) log(`[yt-raw] not live yet (${parsed.reason}); retrying every ${WAIT_LIVE_MS / 1000}s`);
        await sleep(WAIT_LIVE_MS, ac.signal);
        continue;
      }
      waitErrors = 0;
      opts = { ...parsed, liveHtml: html };
    } catch (e) {
      if (ac.signal.aborted) break;
      waitErrors++;
      err(`[yt-raw] resolve failed: ${e.message}`);
      await sleep(backoffMs(Math.min(waitErrors, 6)), ac.signal);
      continue;
    }

    const f = openFile(opts.videoId);
    if (f.capped) {
      await sleep(WAIT_LIVE_MS, ac.signal);
      continue;
    }
    current = { videoId: opts.videoId, f };
    write(f, formatPageLine(Date.now(), { source: 'live', videoId: opts.videoId, html: opts.liveHtml }));
    try {
      const chatHtml = await fetchText(`https://www.youtube.com/live_chat?v=${encodeURIComponent(opts.videoId)}`, ac.signal);
      write(f, formatPageLine(Date.now(), { source: 'live_chat', videoId: opts.videoId, html: chatHtml }));
    } catch (e) {
      if (ac.signal.aborted) break;
      err(`[yt-raw] live_chat page fetch failed (non-fatal): ${e.message}`);
    }

    // 2. poll until the session ends
    let continuation = opts.continuation;
    let errors = 0;
    while (!ac.signal.aborted && !f.capped) {
      let resp;
      try {
        resp = await fetchLiveChat({ apiKey: opts.apiKey, clientVersion: opts.clientVersion, continuation }, ac.signal);
      } catch (e) {
        if (ac.signal.aborted) break;
        errors++;
        err(`[yt-raw] poll error ${errors}/${MAX_CONSECUTIVE_ERRORS}: ${e.message}`);
        if (errors >= MAX_CONSECUTIVE_ERRORS) break; // re-resolve from the top
        await sleep(backoffMs(errors), ac.signal);
        continue;
      }
      errors = 0;
      if (write(f, formatResponseLine(Date.now(), resp))) {
        f.responses++;
        for (const t of nonChatActionTypes(resp)) f.actionTypes.add(t);
      }
      const next = nextContinuation(resp);
      if (!next) {
        log(`[yt-raw] ${opts.videoId}: no further continuation — session ended`);
        break;
      }
      continuation = next;
      await sleep(POLL_INTERVAL_MS, ac.signal);
    }
    current = null;
    if (!ac.signal.aborted) await sleep(WAIT_LIVE_MS, ac.signal);
  }

  clearInterval(hb);
  for (const [videoId, f] of files) {
    log(formatHeartbeat({ videoId, responses: f.responses, bytes: f.budget.bytes, actionTypes: f.actionTypes }));
    fs.closeSync(f.fd);
  }
  log('[yt-raw] stopped cleanly');
}

function main() {
  const argv = process.argv.slice(2);
  let target;
  if (argv[0] === '--video') {
    if (!/^[A-Za-z0-9_-]{11}$/.test(argv[1] || '')) {
      console.error('usage: node tools/yt-raw-recorder.mjs --video <videoId>');
      process.exit(1);
    }
    target = { videoId: argv[1] };
  } else {
    target = parseTarget(argv[0]);
    if (!target) {
      console.error('usage: node tools/yt-raw-recorder.mjs <channelId|@handle>  |  --video <videoId>');
      process.exit(1);
    }
  }
  const outDir = process.env.YT_RAW_DIR || undefined;
  run(target, { outDir }).catch((e) => {
    console.error(`[yt-raw] fatal: ${e.stack || e.message}`);
    process.exit(1);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
