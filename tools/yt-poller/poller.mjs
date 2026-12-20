#!/usr/bin/env node
// Watches the streamer's current YouTube live chat and forwards normalized
// messages to the multichat Worker's /ingest/yt endpoint.
//
// Uses `youtube-chat` (innertube-based scraper, no API key/quota cost),
// locally patched via patch-package (patches/) to mark membership items and
// parse membership-gift renderers the stock parser drops — `npm install`
// (postinstall) must run before `npm start` for those events to flow.
// If this library proves unmaintained/broken, switch to the official
// `liveChatMessages.list` polling endpoint instead — that requires an API
// key + a `liveChatId` lookup and burns YouTube Data API quota on every
// poll (each `liveChatMessages.list` call costs quota units, and the
// response's `pollingIntervalMillis` should be respected — polling faster
// than that risks 403/quotaExceeded on an active stream).
//
// Env:
//   YT_CHANNEL_ID             YouTube channel id, e.g. "UCxxxxxxxxxxxxxxxxxxxxxx", or a
//                             comma-separated list ("UCaaa...,UCbbb...") — the poller attaches to
//                             whichever listed channel is live (see rediscovery.mjs selectChannel).
//   MULTICHAT_URL             Base URL of the multichat worker, e.g. "https://multichat.example.com"
//   MULTICHAT_INGEST_SECRET   Shared secret (same value as the MULTICHAT_INGEST_SECRET wrangler secret)
//   YOUTUBE_API_KEY           Optional. Data API key for live-counts (videos.list,
//                             1 quota unit/poll, only spent while a session is live).
//                             Absent = counts feature is simply off; chat is unaffected.
//   WATCHDOG_LIVENESS_GATE    Optional, default on. 'off' reverts the zombie watchdog to the
//                             fixed 3-minute threshold (see README.md).

import path from 'node:path';
import { LiveChat } from 'youtube-chat';
import { normalizeChatItem, takeGlobalEmojiRenderCount } from './normalize.mjs';
import { classifyYtItem } from './recovery.mjs';
import {
  enqueueRetry, drainBatch, drainForShutdown, isRetryable, RETRY_QUEUE_MAX, SEND_CONCURRENCY, nextAttempt, noteSendStatus,
  formatIngestFailureLog, formatIngestErrorLog, isPayloadRejection,
} from './retry-queue.mjs';
import {
  bumpCount, isIgnoredUnknown, shouldCaptureUnknown, summarizeUnknownRenderers, appendCapture, CAPTURE_DIR, CAPTURE_FILE, CAPTURE_MAX_BYTES, REACTIONS_CAPTURE_FILE, REDIRECTS_CAPTURE_FILE,
  reactionCaptureLine, aggregateReactionBuckets, shouldPostReaction, reactionPostPayload, computeBuildId,
} from './capture.mjs';
import { classifyRedirectBanner, createBannerIdSet, sendRedirectGuarded } from './redirect.mjs';
import { createVideoIdTracker, fetchYtVideoState } from './yt-counts.mjs';
import {
  probeCurrentLive, startWithTimeout, ATTACH_TIMEOUT_MS, createRediscoveryGate, resolveRediscoveryOutcome, formatRediscoveryLog,
  parseChannelList, walkChannels, chooseAttach, decideChannelSwitch, formatDiscoveryLog,
} from './rediscovery.mjs';
import {
  HEARTBEAT_INTERVAL_MS, REDISCOVERY_GATE_MS, resolveLiveness, selectWatchdogThreshold, watchdogTick, createQuietBackoff, makeGuardedTick, describeErr, maskSecrets,
} from './watchdog.mjs';

// Which code is running, computed once at boot (logged in poller_boot and poller_heartbeat).
const BUILD_ID = computeBuildId(import.meta.dirname);

const { YT_CHANNEL_ID, MULTICHAT_URL, MULTICHAT_INGEST_SECRET, YOUTUBE_API_KEY, WATCHDOG_LIVENESS_GATE: WATCHDOG_LIVENESS_GATE_RAW } =
  process.env;
// round-3 audit kill switch (FIX 3): default on; set to the literal string
// 'off' to fall back to the pre-liveness-gate behavior instantly via Dockge
// (env edit + container recreate), no rebuild/rsync needed to recover from a
// misbehaving gate mid-stream. Wired to the same "liveness unavailable" path
// as no-API-key/no-videoId below — 'gate_off' is a fourth value alongside
// 'live'/'not_live'/'unknown' so heartbeat consumers can tell "off on
// purpose" from "couldn't determine liveness this cycle".
const WATCHDOG_LIVENESS_GATE = WATCHDOG_LIVENESS_GATE_RAW !== 'off';

// Comma-separated list, trimmed/deduped (rediscovery.mjs parseChannelList); a
// single value is a one-element list and behaves exactly as before.
const YT_CHANNELS = parseChannelList(YT_CHANNEL_ID);

if (YT_CHANNELS.length === 0 || !MULTICHAT_URL || !MULTICHAT_INGEST_SECRET) {
  console.error('Missing required env: YT_CHANNEL_ID, MULTICHAT_URL, MULTICHAT_INGEST_SECRET');
  process.exit(1);
}
{
  let urlOk = false;
  try {
    const u = new URL(MULTICHAT_URL);
    urlOk = u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    // urlOk stays false
  }
  if (!urlOk) {
    // Never print the value: a malformed URL can still carry credentials.
    console.error('Invalid MULTICHAT_URL: must be an http(s) URL');
    process.exit(1);
  }
}
// YOUTUBE_API_KEY is optional: absent means counts simply never populate
// (chat/heartbeat delivery is unaffected either way).

// The one secret set for every log/post path below (the heartbeat guardTick
// masks with the same set): any error text that can reach a log line goes
// through maskErr / maskSecrets so a fetch error echoing a key-bearing URL
// never prints a secret value.
const LOG_SECRETS = [MULTICHAT_INGEST_SECRET, YOUTUBE_API_KEY].filter(Boolean);
const maskErr = (err) => describeErr(err, LOG_SECRETS);

const INGEST_URL = MULTICHAT_URL.replace(/\/$/, '') + '/ingest/yt';

// Concurrent-viewers + like-count tracking — see yt-counts.mjs. Gated on
// CURRENTLY holding a live video id (never the last-known one), so an ended
// stream's stats can't keep flowing and quota is only spent while actually
// live. The id comes straight off youtube-chat's own `start` event
// (LiveChat.liveId, resolved via fetchLivePage) — no search.list, no second
// discovery call.
const videoIdTracker = createVideoIdTracker();

const MAX_BACKOFF_MS = 60_000;
let backoffMs = 2000;

// "Live Stream was not found" means the stream literally isn't live yet —
// there is no load to back off from, so growing this exponentially (it was
// settling at MAX_BACKOFF_MS=60s) only adds pure discovery lag at stream
// start. 2026-07-20's incident: this error repeated for ~8-9 minutes at
// stream start while backoff climbed toward 60s. A constant, short retry
// cadence bounds discovery lag to ~this + YouTube's own propagation delay.
// 20s (top of the 15-20s target range, not 15s) — this cadence also applies
// 24/7 while the channel is offline (1,884 not-found hits over 38h per the
// triage), and pre-deploy review flagged that a fixed 15s sustained forever
// trades stream-start latency for steady-state YouTube rate-limit exposure.
// Scoped to this one error message so real errors (rate limits, auth,
// network) keep the exponential backoff they actually need.
const NOT_FOUND_BACKOFF_MS = 20_000;

// Dedupe cache spans the whole process lifetime (survives reconnects) — its
// entire purpose is catching items a new session's history burst re-sends
// that a prior session already delivered.
const seenYtIds = new Set();

// Fixture harvesting for unrecognized renderer types (Jewels, and whatever
// YT ships after it) — counts are cumulative for the process lifetime and
// ride the heartbeat payload; raw items land in a bounded JSONL capture file.
const unknownRendererCounts = {};
const CAPTURE_PATH = path.join(CAPTURE_DIR, CAPTURE_FILE);
// Live reaction bursts (heart/like fountain) — log-only capture file, same
// dir/cap as CAPTURE_PATH, plus a status POST through the normal ingest lane
// (see the 'chat' listener's emojiFountain branch below). reactionsSeen is
// cumulative for the process lifetime, same convention as unknownRendererCounts.
const REACTIONS_CAPTURE_PATH = path.join(CAPTURE_DIR, REACTIONS_CAPTURE_FILE);
let reactionsSeen = 0;
// Dedupes the ingest POST against the SAME rolling-window entity being
// re-emitted across consecutive polls — updateTimeUsec only advances once
// YouTube's fountain window actually recomputes, not on every poll that
// happens to return it, so without this an unchanged burst would post (and
// visibly re-trigger) as a brand-new one each time it's re-sent. A same-usec
// poll can still carry a larger running total than the last one posted
// (the window hasn't rolled yet, but more reactions landed in it) — that
// must still post, as a delta (see reactionPostPayload), not be dropped.
// Capture (below) is intentionally NOT deduped by this — the raw per-poll
// record is exhaust for debugging, and seeing a repeated updateTimeUsec
// there is itself useful signal, not noise.
let lastReaction = null; // { usec, total, emoji }

// Live-redirect banners (see redirect.mjs). They already arrive as
// 'unknownAction' items, so detection hangs off that branch below; raw
// redirect banners (only) also land in their own capped capture file.
// redirectsSeen counts distinct redirect banners first seen this process
// (classified or not), cumulative like reactionsSeen. bannerIds is its own
// bounded set — never classifyYtItem's chat-id cache.
const REDIRECTS_CAPTURE_PATH = path.join(CAPTURE_DIR, REDIRECTS_CAPTURE_FILE);
let redirectsSeen = 0;
const bannerIds = createBannerIdSet();

// Single send path for every non-heartbeat message (live and recovered
// alike) — this is what kills the cold-boot stampede: without it, a history
// burst's items each open their own concurrent TLS connection via a bare
// fetch(), and enough of them at once starve each other past the 10s
// timeout even though the worker answers every one in single-digit ms
// (observed live: 27 concurrent posts on cold boot, all client-side timeout,
// zero server-side failures). Routing through the queue caps how many are
// ever in flight at once.
const retryQueue = [];
const RETRY_BACKOFF_INITIAL_MS = 5_000;
const RETRY_BACKOFF_MAX_MS = 60_000;
let retryBackoffMs = RETRY_BACKOFF_INITIAL_MS;

// Per-heartbeat-cycle counters for the poller_heartbeat log (see the
// setInterval below) — reset every 15s alongside it. One bounded log line
// per cycle; log silence itself, not these numbers, is the primary
// "is the poller alive" signal. cyclePosted counts post() attempts, not
// confirmed deliveries — retry re-sends go through sendOnce directly (via
// drainBatch), never back through post(), so they can't inflate this past
// cycleFetched. cycleFailed counts sendOnce failures and does include retry
// re-attempts, since a retry storm this cycle is itself useful signal.
// cycleDropped (2026-10-12) counts 400/413 payload rejections separately —
// those items are dropped on first failure (isPayloadRejection,
// retry-queue.mjs), never retried, and are not a delivery failure of the
// ingest path, so they must never inflate `failed`.
//
// Change 3 (round-3 audit — do NOT rename `fetched`, it ships in the
// /ingest/yt heartbeat body and is logged Worker-side as
// ev:'yt_poller_health'; renaming breaks saved observability queries and
// opens a poller/Worker version-skew window): cycleFetched counts raw
// youtube-chat library 'chat' events PRE-DEDUPE, including the history
// re-burst a fresh reconnect's continuation re-serves — it is not "messages
// delivered". `cyclePosted`/`posted` is the field that answers that
// question; two rounds of this audit misread fetched:0 as "chat is dead"
// when it is also the expected steady state for live-but-silent chat. See
// README.md for the same distinction.
let cycleFetched = 0;
let cyclePosted = 0;
let cycleFailed = 0;
let cycleDropped = 0;
// Retry-queue overflow evictions this cycle (enqueueRetry's onEvict) — chat
// shifted off the front of the bounded queue during an outage.
let cycleEvicted = 0;
// Drained from normalize.mjs's non-sampled counter each cycle — see
// takeGlobalEmojiRenderCount there for why this exists alongside the
// existing 2%-sampled yt_global_emoji_render log.
let cycleGlobalEmojiRenders = 0;

// forensics rec 4 (internal doc, 2026-08-05): heartbeat-payload
// health fields + the empty-200 zombie watchdog. lastChatAt/liveChatSessionActive/
// currentLiveChat are module-level (not run()-scoped) because the heartbeat
// setInterval below is itself module-level and outlives any single run()
// call/reconnect — they're the bridge between a run()-scoped LiveChat session
// and the persistent heartbeat cadence.
let lastChatAt = null;           // ms epoch of the last real chat item, across reconnects
let liveChatSessionActive = false; // true only between a session's 'start' and 'end'
let currentLiveChat = null;        // current run()'s LiveChat instance, for the watchdog's forced-reconnect
const quietBackoff = createQuietBackoff(); // zombie reconnects in a row that brought back no new message + the recovery age cap for the next run() only (watchdog.mjs quiet-chat backoff)
let zeroStreak = 0;              // consecutive ungated heartbeat cycles with cycleFetched===0 while a session is active
// Bumped on every 'start' — lets an in-flight rediscovery probe (up to 8s)
// notice a session swap happened underneath it and discard its own result
// instead of tearing down a session it was never actually measuring.
let sessionGeneration = 0;
// The channel the current run() attached to (list order head until a discovery
// walk picks otherwise). Read by the rediscovery probe to know which channel
// is "held" and which are the others.
let currentChannelId = YT_CHANNELS[0];
// One "no YOUTUBE_API_KEY, liveness unknown" warning per process.
let warnedNoKeyDiscovery = false;
// The heartbeat interval and the counts/liveness poll are the same tick —
// see the setInterval below. Every *_MS/*_CYCLES watchdog constant is
// derived from HEARTBEAT_INTERVAL_MS (defined in watchdog.mjs, imported
// above) so they can never drift out of sync with the actual cadence (FIX 2
// of the round-3 audit: an assumed-but-unverified interval would silently
// age out every liveness sample and turn the gate into a no-op). Guarded by
// a source-text regression test (test/heartbeat-interval.test.mjs) against
// watchdog.mjs rather than a runtime assertion, since poller.mjs isn't
// import-safe in a test process (see zombie-watchdog.test.mjs).
//
// Threshold-selection + zeroStreak decision logic (ZOMBIE_WATCHDOG_MIN,
// REDISCOVERY_MIN, LEGACY_ZOMBIE_WATCHDOG_MIN, LIVENESS_MAX_AGE_MS,
// resolveLiveness, watchdogTick) lives in watchdog.mjs — see that file for
// the round-3 audit rationale (false-fire history, check-then-act,
// fail-open liveness freshness). Kept there rather than inline so
// zombie-watchdog.test.mjs can import the real decision function instead of
// re-typing it.
//
// Independent cadence + single-flight gate for the rediscovery probe itself
// (HIGH finding, round-3 audit review round): the old design self-reset via
// a full teardown on every fire ('end' -> fresh run() -> zeroStreak
// restart). check-then-act removed that teardown in the common case, so
// nothing else guaranteed probe spacing if the zeroStreak reset around the
// no-teardown path were ever wrong in a future edit — this gate makes
// spacing correct on its own, independent of that bookkeeping.
const rediscoveryGate = createRediscoveryGate({ minIntervalMs: REDISCOVERY_GATE_MS });

let lastLiveness = { state: 'unknown', at: 0 };

// Ingest-tail RTT tracking (Phase 3) — RTT is
// measured entirely on this process's own clock (performance.now(), never
// diffed against a worker-side timestamp — that would measure clock skew
// between two machines, not latency). Reset every 15s alongside the counters
// above; folds into the same poller_heartbeat line rather than a new log
// stream. Every sendOnce() attempt counts, success or failure — a
// client-side timeout is itself latency evidence.
const RTT_BUCKET_KEYS = ['lt100', 'lt250', 'lt500', 'lt1s', 'lt2s', 'lt5s', 'lt10s', 'gte10s'];
function freshRttBuckets() {
  return Object.fromEntries(RTT_BUCKET_KEYS.map((k) => [k, 0]));
}
let cycleRttBuckets = freshRttBuckets();
let cycleRttMaxMs = 0;
let cycleRttCount = 0;

function rttBucketFor(ms) {
  if (ms < 100) return 'lt100';
  if (ms < 250) return 'lt250';
  if (ms < 500) return 'lt500';
  if (ms < 1000) return 'lt1s';
  if (ms < 2000) return 'lt2s';
  if (ms < 5000) return 'lt5s';
  if (ms < 10000) return 'lt10s';
  return 'gte10s';
}

function recordRtt(ms) {
  cycleRttCount++;
  if (ms > cycleRttMaxMs) cycleRttMaxMs = ms;
  cycleRttBuckets[rttBucketFor(ms)]++;
}

// Short, not cryptographic — only needs to be unique enough to join against
// the DO's ingest_timing log for this one request within the same window.
function randReqId() {
  return Math.random().toString(36).slice(2, 10);
}

// Single POST attempt, no queue side effects — used as the sendFn drainBatch
// calls back into, and directly for heartbeats (which never touch the queue).
// sendOnceResult carries the HTTP status too (null on a network error/timeout)
// for the one caller that needs it, the yt_redirect guard.
async function sendOnce(msg, ctx) {
  return (await sendOnceResult(msg, ctx)).ok;
}

async function sendOnceResult(msg, ctx) {
  // Heartbeat sends carry their tick's ctx: once that tick is stale (guard
  // released at the ceiling) its late result must not touch the newer cycle's
  // rtt / failure counters or the send-status map. Chat sends (drain loop)
  // pass no ctx and are never stale.
  const stale = () => Boolean(ctx && ctx.isStale());
  const reqId = randReqId();
  const attempt = nextAttempt(msg);
  const rttStart = performance.now();
  try {
    const res = await fetch(INGEST_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Multichat-Secret': MULTICHAT_INGEST_SECRET,
        'X-Req-Id': reqId,
      },
      body: JSON.stringify(msg),
      signal: AbortSignal.timeout(10_000),
    });
    if (!stale()) { recordRtt(performance.now() - rttStart); noteSendStatus(msg, res.ok ? undefined : res.status); }
    if (!res.ok) {
      // A 400/413 is a payload rejection: the item is dropped, not retried
      // (drainBatch), so it counts as `dropped`, never `failed`. Counted
      // BEFORE reading the body: if res.text() threw, the catch below would
      // otherwise book a drop as a failure.
      if (msg.type !== 'heartbeat' && !stale()) {
        if (isPayloadRejection(res.status)) cycleDropped++; else cycleFailed++;
      }
      // Non-throwing body read: the catch below is for transport errors only,
      // so a failed body read can never book this response a second time.
      const body = await res.text().catch((err) => `[body read failed: ${maskErr(err)}]`);
      console.error(maskSecrets(formatIngestFailureLog(res.status, body, attempt), LOG_SECRETS));
    }
    return { ok: res.ok, status: res.status };
  } catch (err) {
    if (!stale()) { recordRtt(performance.now() - rttStart); noteSendStatus(msg, undefined); }
    console.error(formatIngestErrorLog(maskErr(err), attempt));
    if (msg.type !== 'heartbeat' && !stale()) cycleFailed++;
    return { ok: false, status: null };
  }
}

// `draining` guards re-entrancy for the whole async body (not just a
// setTimeout wait), so a post() landing mid-drain can never start a second
// overlapping loop racing the same queue.
let draining = false;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function drainLoop() {
  if (draining) return;
  draining = true;
  try {
    while (retryQueue.length > 0) {
      const { attempted, sent, dropped } = await drainBatch(retryQueue, sendOnce, SEND_CONCURRENCY, RETRY_QUEUE_MAX, () => { cycleEvicted++; });
      if (attempted === 0) break;
      // A dropped payload rejection is not a transient failure: no backoff for it,
      // so the chat queued behind it goes out on the next batch immediately.
      if (sent + dropped < attempted) {
        // Any failure in the batch backs off before the next one — a steady
        // partial-failure state (some succeed, some fail every round) would
        // otherwise retry with zero delay between batches and hammer a
        // degraded endpoint. Only a fully clean batch resets to the floor.
        retryBackoffMs = Math.min(retryBackoffMs * 2, RETRY_BACKOFF_MAX_MS);
        await sleep(retryBackoffMs);
      } else {
        retryBackoffMs = RETRY_BACKOFF_INITIAL_MS;
      }
    }
  } finally {
    draining = false;
  }
}

async function post(msg, ctx) {
  if (msg.type !== 'heartbeat') cyclePosted++;
  if (!isRetryable(msg)) {
    // Heartbeat: direct send, no queue, no retry — see isRetryable's comment.
    // Return value used only by the heartbeat caller below; every other
    // caller of post() still fires-and-forgets it, same as before.
    return sendOnce(msg, ctx);
  }
  enqueueRetry(retryQueue, msg, RETRY_QUEUE_MAX, () => { cycleEvicted++; });
  drainLoop().catch((err) => console.error(`drain loop failed: ${maskErr(err)}`)); // fire-and-forget: draining guard makes repeated calls free
}

// yt_redirect send path: outside the shared retry queue entirely (see
// sendRedirectGuarded) — 4xx drops at once, 5xx/network gets at most 3 tries,
// then drops with a yt_redirect_post_dropped log. Fire-and-forget by design:
// a rejected redirect loses that one row, never chat.
function postRedirect(msg) {
  cyclePosted++;
  sendRedirectGuarded(msg, sendOnceResult).catch((err) => console.error(`redirect send failed: ${maskErr(err)}`));
}

// Detect + classify a redirect banner on an unknownAction's raw action and
// post it. Runs AFTER the generic unknown-renderer capture, independent of
// whether that write succeeded (its own try/catch at the call site).
function handleRedirectBanner(raw) {
  const c = classifyRedirectBanner(raw, videoIdTracker.get());
  if (!c) return;
  // A sticky banner re-served after a reconnect is seen once: no second
  // capture line, no second post. No usable id = nothing to dedupe on.
  if (c.bannerId && !bannerIds.firstSight(c.bannerId)) return;
  redirectsSeen++;
  try {
    appendCapture(REDIRECTS_CAPTURE_PATH, raw, CAPTURE_MAX_BYTES);
  } catch (err) {
    console.error(`redirects capture write failed: ${maskErr(err)}`);
  }
  if (!c.dir) {
    console.log(JSON.stringify({ ev: 'yt_redirect_unclassified', reason: c.reason, bannerId: c.bannerId, ...c.detail }));
    return;
  }
  postRedirect({ type: 'yt_redirect', dir: c.dir, name: c.name, bannerId: c.bannerId });
}

// "not live yet" — no load to back off from; retry on a short constant cadence.
function isStreamNotFound(msg) {
  return typeof msg === 'string' && /stream was not found/i.test(msg);
}

// delayMs given → use it verbatim and do NOT grow the exponential backoff (the
// not-live-yet case). Omitted → normal exponential backoff for real errors.
let reconnectTimer = null;
function scheduleReconnect(delayMs) {
  const delay = delayMs != null ? delayMs : backoffMs;
  console.error(`reconnecting in ${delay}ms`);
  if (shuttingDown) return;
  reconnectTimer = setTimeout(runGuarded, delay);
  if (delayMs == null) backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
}

// run() is the reconnect loop: an unexpected throw must cost one log line and a
// retry, never an unhandled rejection (Node exits the process on those).
function runGuarded() {
  run().catch((err) => {
    console.error(`run failed: ${maskErr(err)}`);
    scheduleReconnect();
  });
}

// Defensive stringify for errorHistory entries (yt_session_end's lastErrors,
// below) — this is the poller's own error path, which must never itself
// throw. err.message is normally a string, but nothing guarantees it (a
// library could set a non-string/circular .message); String() never throws
// on those the way JSON.stringify would, but wrap anyway in case a custom
// toString() does. Capped separately from ERROR_HISTORY_MAX (entry count)
// so one pathological message can't blow out the log line.
const ERROR_HISTORY_ENTRY_MAX_LEN = 300;
function safeErrorText(value) {
  let s;
  try {
    s = typeof value === 'string' ? value : String(value);
  } catch {
    s = '[unstringifiable error]';
  }
  return s.length > ERROR_HISTORY_ENTRY_MAX_LEN ? s.slice(0, ERROR_HISTORY_ENTRY_MAX_LEN) : s;
}

// youtube-chat's poll loop doesn't self-heal from a broken chat session (a
// stale/invalid continuation token from its unofficial page-scraping) — on
// error it just logs and keeps polling the same session forever. Seen live:
// hours of "Request failed with status code 400" with zero chat delivered,
// only cleared by a manual restart. Force that same recovery automatically.
const MAX_CONSECUTIVE_ERRORS = 8;

// True from the second run() call onward in this process — the first call
// is a cold boot (nothing to recover), every call after is a reconnect
// (natural 'end' or the forced reconnect above), matching hasConnectedOnce
// in the worker's own gap-recovery gate.
let hasRunBefore = false;

// Multi-channel discovery walk (>1 channel only): one fetchLivePage per
// channel, liveness per hit, then selectChannel via chooseAttach. Every
// failure branch lands on list order with all-unknown liveness (the first
// channel), never on an empty candidate list — so a broken walk degrades to
// today's single-channel attach. Always logs one yt_discovery line.
async function discoverChannel() {
  if (!YOUTUBE_API_KEY && !warnedNoKeyDiscovery) {
    warnedNoKeyDiscovery = true;
    console.error('YOUTUBE_API_KEY not set — multi-channel discovery cannot tell live from waiting room; liveness unknown, list order wins');
  }
  let candidates;
  let chosen;
  let reason;
  try {
    candidates = await walkChannels(YT_CHANNELS, {
      probe: (channelId) => probeCurrentLive(LiveChat, channelId),
      fetchState: fetchYtVideoState,
      apiKey: YOUTUBE_API_KEY,
      onWarn: (msg) => console.error(maskSecrets(msg, LOG_SECRETS)),
    });
    ({ chosen, reason } = chooseAttach(candidates));
  } catch (err) {
    candidates = YT_CHANNELS.map((channelId) => ({ channelId, videoId: null, liveness: 'unknown' }));
    chosen = { channelId: YT_CHANNELS[0], videoId: null };
    reason = `walk_failed: ${maskErr(err)}`;
  }
  console.log(maskSecrets(formatDiscoveryLog({
    candidates,
    chosen: chosen ? { channelId: chosen.channelId, videoId: chosen.videoId || null } : null,
    reason,
  }), LOG_SECRETS));
  return chosen;
}

async function run() {
  const isReconnect = hasRunBefore;
  hasRunBefore = true;
  // Reset here, not just in the 'end' handler below — a failed start() (e.g.
  // "Stream was not found") never fires 'end', so without this a stale id
  // from a PRIOR session would otherwise survive into a run() that never
  // actually attaches to anything live.
  videoIdTracker.reset();
  let channelId = YT_CHANNELS[0];
  if (YT_CHANNELS.length > 1) {
    const chosen = await discoverChannel();
    if (!chosen) {
      // Nobody has a live/waiting-room video: same cadence as the single-channel
      // "Live Stream was not found" path.
      scheduleReconnect(NOT_FOUND_BACKOFF_MS);
      return;
    }
    channelId = chosen.channelId;
  }
  currentChannelId = channelId;
  const liveChat = new LiveChat({ channelId });
  currentLiveChat = liveChat;
  let consecutiveErrors = 0;
  // Last N error messages that drove consecutiveErrors, surfaced on
  // yt_session_end below — audit round 2026-08-20 had to cross-reference
  // poller_heartbeat against Worker-side logs by hand to tell a quiet
  // end-of-broadcast from a genuine stall; this + classification puts that
  // evidence directly on the one log line that already marks the boundary.
  let errorHistory = [];
  const ERROR_HISTORY_MAX = 5;
  // armedAt is set from the 'start' event, not here — that's the moment this
  // session actually establishes, before any chat items can arrive (the
  // library's first poll tick fires `interval` ms later).
  let ephemeral = { armed: isReconnect, armedAt: null, recoveredCount: 0, ageCapMs: quietBackoff.takeRecoveryAgeCap() }; // one reconnect only
  let lastErrorMsg = null; // last error seen this session — routes the reconnect cadence

  liveChat.on('start', (liveId) => {
    sessionGeneration++; // new session — any in-flight probe from the PREVIOUS one is now stale
    videoIdTracker.onStart(liveId); // youtube-chat resolves this itself — never a search.list call
    // ADD 3 (round-3 audit): the resolved videoId was never logged anywhere,
    // which is why the burst-5 investigation couldn't identify which video
    // the poller had been stuck on for 4 hours — this has now blocked two
    // rounds of investigation. One line per session (not per cycle), so it
    // stays bounded.
    console.log(JSON.stringify({ ev: 'yt_session_start', videoId: liveId || null, channelId }));
    if (isReconnect) ephemeral = { ...ephemeral, armedAt: Date.now() };
    liveChatSessionActive = true;
    zeroStreak = 0; // clean slate for the new session
  });

  liveChat.on('chat', (item) => {
    consecutiveErrors = 0;
    cycleFetched++;
    lastChatAt = Date.now();
    // 'unknown' = an addChatItemAction whose item renderer we've never seen;
    // 'unknownAction' = a top-level action key we've never seen (see the
    // patch). Same capture sink for both — closes the gap for both classes.
    if (isIgnoredUnknown(item)) return;
    if (item.rendererType === 'unknown' || item.rendererType === 'unknownAction') {
      bumpCount(unknownRendererCounts, item.unknownType);
      if (shouldCaptureUnknown(item.unknownType, unknownRendererCounts[item.unknownType])) {
        try {
          // 'unknown' item.raw is the renderer's own payload (item[key]) — wrap
          // by key so the captured line matches the fixture convention used
          // elsewhere (test/fixtures/*.json), copy-pasteable. 'unknownAction'
          // item.raw is already the full action object (see the patch) —
          // written unwrapped so every sibling key (e.g. clickTrackingParams)
          // survives instead of being re-nested under a duplicate copy of the
          // chosen key.
          const captured = item.rendererType === 'unknownAction' ? item.raw : { [item.unknownType]: item.raw };
          appendCapture(CAPTURE_PATH, captured);
        } catch (err) {
          // Disk full / unwritable dir: telemetry is best-effort, must never
          // take the whole poller down over it.
          console.error(`capture write failed: ${maskErr(err)}`);
        }
      }
      if (item.rendererType === 'unknownAction' && item.unknownType === 'addBannerToLiveChatCommand') {
        try {
          handleRedirectBanner(item.raw);
        } catch (err) {
          console.error(`redirect banner handling failed: ${maskErr(err)}`);
        }
      }
      return;
    }
    // Live reaction bursts (heart/like fountain) — intermittent, rides
    // frameworkUpdates rather than an action (see the patch). Per-bucket
    // detail goes to a log-only capture file; the aggregated summary (one
    // {total, intensity, emoji} object, not the raw per-bucket array) goes
    // out through the normal ingest lane as its own status message type —
    // never a chat row, never through classifyYtItem/normalizeChatItem.
    // Both are skipped (no write, no post, no reactionsSeen bump) when every
    // bucket in this poll totaled zero.
    if (item.rendererType === 'emojiFountain') {
      const videoId = videoIdTracker.get();
      const line = reactionCaptureLine(item.raw, { ts: Date.now(), videoId });
      if (line) {
        try {
          appendCapture(REACTIONS_CAPTURE_PATH, line, CAPTURE_MAX_BYTES);
        } catch (err) {
          console.error(`reactions capture write failed: ${maskErr(err)}`);
        }
      }
      const agg = aggregateReactionBuckets(item.raw);
      if (agg && shouldPostReaction(item.raw.updateTimeUsec, agg.total, lastReaction)) {
        const payload = reactionPostPayload(agg, item.raw.updateTimeUsec, lastReaction);
        // lastReaction advances even on a null (empty-delta) payload, so the
        // same growth isn't re-evaluated on every subsequent poll of the
        // same window.
        lastReaction = { usec: item.raw.updateTimeUsec, total: agg.total, emoji: agg.emoji };
        if (payload) {
          reactionsSeen++; // counts posted bursts, not fountain entities seen
          post({ type: 'yt_reactions', emoji: payload.emoji, intensity: payload.intensity });
        }
      }
      return;
    }
    // Mod-action control messages — bypass classifyYtItem/normalizeChatItem
    // entirely (these aren't ChatItems); routed through the same post()/queue
    // path as chat so they share retry/backoff behavior, never fire-and-forget.
    if (item.rendererType === 'deletion') {
      post({ type: 'mod', action: 'delete', ytId: item.targetId });
      return;
    }
    if (item.rendererType === 'authorDeletion') {
      post({ type: 'mod', action: 'author_delete', authorId: item.authorChannelId });
      return;
    }
    // ROOMSTATE parity: slow/sub-only/emote-only toggles — gray info row, no
    // classification, same control-item path as the deletions above. Empty
    // text (a shape the renderer isn't expected to produce, but the
    // extraction can't rule out) is dropped rather than posting a blank row.
    if (item.rendererType === 'modeChange') {
      const text = typeof item.text === 'string' ? item.text.trim() : '';
      if (text) post({ type: 'mod', action: 'mode_change', text });
      return;
    }
    const result = classifyYtItem(item, ephemeral, seenYtIds);
    ephemeral = result.ephemeral;
    if (!result.send) return;
    const msg = normalizeChatItem(item);
    cycleGlobalEmojiRenders += takeGlobalEmojiRenderCount();
    if (!msg) return;
    quietBackoff.onMessage(); // a new message: the chat is not quiet, back to the 15 min threshold
    if (result.recovered) msg.recovered = true;
    post(msg);
  });

  liveChat.on('error', (err) => {
    lastErrorMsg = err?.message ?? String(err);
    console.error(`live chat error: ${maskSecrets(lastErrorMsg, LOG_SECRETS)}`);
    errorHistory.push(safeErrorText(maskSecrets(lastErrorMsg, LOG_SECRETS)));
    if (errorHistory.length > ERROR_HISTORY_MAX) errorHistory.shift();
    consecutiveErrors++;
    if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
      console.error(`${consecutiveErrors} consecutive errors — forcing reconnect`);
      liveChat.stop('too many consecutive errors');
    }
  });

  liveChat.on('end', (reason) => {
    // ADD 3: capture the videoId before onEnd() clears it, and log the
    // actual `reason` stop() was called with (library passes it straight
    // through as the 'end' payload) rather than re-deriving it from
    // lastErrorMsg, which wouldn't carry a forced-stop reason like "zombie
    // watchdog: sustained fetched=0" or "too many consecutive errors".
    const endedVideoId = videoIdTracker.get();
    // Quiet-chat backoff belongs to one unbroken run of zombie reconnects; any
    // other end (errors, channel switch, new videoId) starts from 15 min again.
    quietBackoff.onEnd(reason);
    videoIdTracker.onEnd(); // session's gone — stop spending quota on an ended stream's stats
    liveChatSessionActive = false; // idle until the next 'start' — zombie watchdog must not count offline silence
    // classification is a best-effort read of the same liveness signal the
    // zombie-watchdog threshold selection already trusts (see
    // WATCHDOG_LIVENESS_GATE above) — 'not_live' at close time means YouTube
    // itself confirms nothing's live (quiet end-of-broadcast, the expected
    // MAX_CONSECUTIVE_ERRORS death path); 'live' means the close happened
    // while YouTube still says the stream is up (a genuine stall worth
    // investigating); 'unknown'/'gate_off' means the signal wasn't available
    // this cycle — not a claim either way. Applies the identical
    // resolveLiveness guard (watchdog.mjs) the heartbeat interval uses for
    // this same lastLiveness variable (FIX 2) — a stale sample must only
    // ever read as 'unknown' here too, never a stale positive/negative.
    const effectiveLivenessAtEnd = currentLiveness();
    const classification = effectiveLivenessAtEnd === 'not_live' ? 'stream_ended'
      : effectiveLivenessAtEnd === 'live' ? 'stall'
      : 'unknown';
    console.log(JSON.stringify({
      ev: 'yt_session_end',
      videoId: endedVideoId,
      channelId,
      reason: reason || null,
      lastErrors: errorHistory.slice(),
      classification,
    }));
    console.error('live chat ended (stream offline, or forced reconnect after errors) — retrying');
    scheduleReconnect(isStreamNotFound(lastErrorMsg) ? NOT_FOUND_BACKOFF_MS : undefined);
  });

  const { started, timedOut, error: startError } = await startWithTimeout(liveChat);
  if (startError) {
    lastErrorMsg = startError?.message ?? String(startError);
    console.error(`failed to start: ${maskSecrets(lastErrorMsg, LOG_SECRETS)}`);
  } else if (timedOut) {
    lastErrorMsg = 'attach timed out';
    console.error(`failed to start: attach timed out after ${ATTACH_TIMEOUT_MS}ms`);
    if (currentLiveChat === liveChat) currentLiveChat = null;
  }

  if (started) {
    backoffMs = 2000; // reset backoff once we successfully attach
  } else {
    scheduleReconnect(isStreamNotFound(lastErrorMsg) ? NOT_FOUND_BACKOFF_MS : undefined);
  }
}

// REFINEMENT 3: check-then-act for the not_live watchdog path. Fire-and-
// forget from the heartbeat tick (never awaited there) — the probe can take
// up to DEFAULT_PROBE_TIMEOUT_MS (8s), and blocking the 15s heartbeat cycle
// on it would risk running into the next tick; the probe's own outcome is
// logged independently whenever it actually resolves. Uses a throwaway
// LiveChat instance (rediscovery.mjs) — it emits ONLY its own 'start'/
// 'error' events, never touches videoIdTracker or currentLiveChat directly,
// and so can never itself produce a yt_session_start/yt_session_end line;
// those remain bound exclusively to the real session's own handlers in
// run(), above.
async function runRediscoveryProbe(liveness) {
  const gate = rediscoveryGate.tryStart();
  if (!gate.allowed) {
    console.log(formatRediscoveryLog(liveness, { changed: false, outcome: `skipped_${gate.reason}` }));
    return;
  }
  try {
    const generationAtStart = sessionGeneration;
    const probe = await probeCurrentLive(LiveChat, currentChannelId);
    const probedVideoId = probe.videoId;
    // Every null probe names its reason (2026-10-12): timeout / error_event /
    // start_rejected / empty_live_id (+ detail when the library said why),
    // and a swallowed stop() throw rides along as cleanupError — a null is
    // still "no change", but never a silent one.
    const why = {
      ...(probedVideoId ? {} : { reason: probe.reason, ...(probe.detail ? { detail: probe.detail } : {}) }),
      ...(probe.cleanupError ? { cleanupError: probe.cleanupError } : {}),
    };
    // Re-read AFTER the await, not a pre-probe snapshot — see
    // resolveRediscoveryOutcome's comment in rediscovery.mjs for why: the
    // real session can swap (end + new start) during this up-to-8s wait, and
    // a stale comparison would tear down the NEW, healthy session instead of
    // the one the probe actually started against.
    const heldVideoId = videoIdTracker.get();
    const outcome = resolveRediscoveryOutcome({
      generationAtStart,
      currentGeneration: sessionGeneration,
      heldVideoId,
      probedVideoId,
    });
    if (outcome.action === 'discarded') {
      console.log(maskSecrets(formatRediscoveryLog(liveness, { changed: false, discarded: true, probedVideoId: probedVideoId || null, ...why }), LOG_SECRETS));
      return;
    }
    if (outcome.action === 'no_session') {
      console.log(maskSecrets(formatRediscoveryLog(liveness, { changed: false, outcome: 'skipped_no_session', probedVideoId: probedVideoId || null, ...why }), LOG_SECRETS));
      return;
    }
    const changed = outcome.action === 'changed';
    console.log(maskSecrets(formatRediscoveryLog(liveness, { changed, probedVideoId: probedVideoId || null, ...why }), LOG_SECRETS));
    if (changed) {
      currentLiveChat?.stop('liveness rediscovery: videoId changed, sustained fetched=0');
    } else if (YT_CHANNELS.length > 1) {
      await maybeSwitchChannel(generationAtStart, heldVideoId);
    }
  } finally {
    gate.release();
  }
}

// Multi-channel half of the not_live probe: the held video is not live, so
// look at the OTHER channels and switch if one outranks it (live beats
// upcoming beats ended). Same teardown as the videoId-changed path — stop()
// -> 'end' -> scheduleReconnect -> run() -> fresh discovery walk; no gap
// recovery against the old videoId. Never called while attached-and-live.
async function maybeSwitchChannel(generationAtStart, heldVideoId) {
  const heldChannelId = currentChannelId;
  const others = YT_CHANNELS.filter((c) => c !== heldChannelId);
  const [otherCandidates, heldState] = await Promise.all([
    walkChannels(others, {
      probe: (channelId) => probeCurrentLive(LiveChat, channelId),
      fetchState: fetchYtVideoState,
      apiKey: YOUTUBE_API_KEY,
      onWarn: (msg) => console.error(maskSecrets(msg, LOG_SECRETS)),
    }),
    fetchYtVideoState(heldVideoId, YOUTUBE_API_KEY).catch(() => null),
  ]);
  // The tick that fired this probe saw the held video as not_live, so an
  // unanswered lookup counts as 'upcoming' (not live), never 'live'.
  const heldPhase = heldState && heldState.liveness && heldState.liveness.phase;
  const current = {
    channelId: heldChannelId,
    videoId: heldVideoId,
    liveness: heldPhase && heldPhase !== 'unknown' && heldPhase !== 'live' ? heldPhase : 'upcoming',
  };
  const candidates = [current, ...otherCandidates];
  const decision = decideChannelSwitch({ current, candidates });
  console.log(maskSecrets(formatDiscoveryLog({
    candidates,
    chosen: decision.chosen ? { channelId: decision.chosen.channelId, videoId: decision.chosen.videoId } : null,
    reason: decision.action === 'switch' ? 'probe_switch' : decision.reason,
  }), LOG_SECRETS));
  // Session may have swapped during the awaits above — never stop a session
  // the probe wasn't measuring (same guard as resolveRediscoveryOutcome).
  if (decision.action === 'switch' && generationAtStart === sessionGeneration) {
    currentLiveChat?.stop('liveness probe: channel switch');
  }
}

// Watchdog + per-cycle counter reset, run from heartbeatTick's finally and
// from the tick-ceiling release (watchdogOnCeiling) when a hung tick never
// reached its own finally.
function runWatchdogAndReset(liveness, watchdogThresholdMin) {
  try {
    // watchdogTick (watchdog.mjs): forensics rec 4 + round-3 audit empty-200
    // zombie watchdog, threshold liveness-selected internally. Gated on
    // liveChatSessionActive — this heartbeat interval is deliberately NOT
    // live-gated (see comment above), so cycleFetched===0 is the normal,
    // permanent state whenever there's no stream at all; ungated, this would
    // force a "reconnect" on a fixed cadence all night, every night, with no
    // stream up. probe spacing on fire is guaranteed independently
    // by rediscoveryGate (defined above), not by this zeroStreak bookkeeping.
    const tick = watchdogTick({ liveChatSessionActive, zeroStreak, cycleFetched, liveness, gateEnabled: WATCHDOG_LIVENESS_GATE, quietFires: quietBackoff.fires });
    zeroStreak = tick.zeroStreak;
    if (tick.fired) {
      // REFINEMENT 1: not_live rediscovery is expected, near-zero-cost in the
      // common case, not a health problem — it gets its own event so it never
      // pollutes zombie_watchdog_reconnect, which stays reserved for
      // "something might actually be wrong".
      if (tick.event === 'yt_rediscovery') {
        // fire-and-forget: logs its own outcome, tears down currentLiveChat
        // itself only if the videoId genuinely changed. runRediscoveryProbe
        // is not expected to ever reject (probeCurrentLive never does),
        // but this must never surface as an unhandled rejection regardless.
        runRediscoveryProbe(liveness).catch((err) => console.error(`rediscovery probe failed: ${maskErr(err)}`));
      } else {
        console.log(JSON.stringify({ ev: 'zombie_watchdog_reconnect', zeroStreakMin: watchdogThresholdMin, liveness, quietFires: quietBackoff.fires }));
        // Replay the whole silent window on the reconnect (+1 min margin), then
        // count this fire; the count resets on the first new message.
        quietBackoff.onZombieFire(watchdogThresholdMin);
        currentLiveChat?.stop('zombie watchdog: sustained fetched=0');
      }
    }
  } finally {
    cycleFetched = 0;
    cyclePosted = 0;
    cycleFailed = 0;
    cycleDropped = 0;
    cycleEvicted = 0;
    cycleRttBuckets = freshRttBuckets();
    cycleRttMaxMs = 0;
    cycleRttCount = 0;
    cycleGlobalEmojiRenders = 0;
  }
}

// The one liveness read from the last videos.list sample (all four call sites
// pass these same four fields).
function currentLiveness() {
  return resolveLiveness({
    gateEnabled: WATCHDOG_LIVENESS_GATE,
    sampleState: lastLiveness.state,
    sampleAt: lastLiveness.at,
    now: Date.now(),
  });
}

// Ceiling release: the hung tick's finally has not run, so run the watchdog
// here from the last liveness sample (resolveLiveness fails open to 'unknown').
function watchdogOnCeiling() {
  const liveness = currentLiveness();
  const { min } = selectWatchdogThreshold({ gateEnabled: WATCHDOG_LIVENESS_GATE, liveness, quietFires: quietBackoff.fires });
  runWatchdogAndReset(liveness, min);
}

// Proves the poller container itself is alive, independent of whether a
// live chat session is currently attached — multichat's status chip uses this.
// Counts ride the same payload when a live session holds a current video id;
// fetchYtVideoState's counts field resolves to null (no fields added)
// whenever it doesn't, so a heartbeat during an offline stretch is
// byte-for-byte what it was before this feature existed. This interval is
// NOT live-gated — it runs on this same 15s cadence whether a stream is live
// or not, so silence in the poller_heartbeat log below always means the
// poller process itself died, never just "stream is offline".
async function heartbeatTick(ctx) {
  const videoId = videoIdTracker.get();
  // Fallback computed BEFORE the try: if anything below throws, the finally
  // still runs the watchdog and resets the per-cycle counters (a throw
  // propagates to guardTick afterwards; finally does not swallow it). The
  // try recomputes both from the fresh videos.list sample.
  let liveness = currentLiveness();
  let { min: watchdogThresholdMin } = selectWatchdogThreshold({ gateEnabled: WATCHDOG_LIVENESS_GATE, liveness, quietFires: quietBackoff.fires });
  try {
    // Change 1: single videos.list call feeds both the topbar counts (below,
    // unchanged output — see ADD 5 in the plan doc) and the watchdog's
    // liveness gate. Never add a second videos.list call here — that would spend a
    // second quota unit for data this call already carries.
    const videoState = await fetchYtVideoState(videoId, YOUTUBE_API_KEY);
    // Stale tick (guard released at the ceiling while this fetch hung): drop
    // before any state write or post — the newer tick owns the state now.
    if (ctx.dropIfStale('state')) return;
    const counts = videoState.counts;
    lastLiveness = videoState.liveness;
    // Classified here, not inside fetchYtVideoState, so its heartbeat payload
    // contract (counts: null = zero fields, never a special case) stays
    // untouched — zero ingest surface change vs. before this feature existed.
    // skip = feature not configured/not live; err = key+videoId present but
    // the call still came back with no usable counts (quota death, revoked
    // key, malformed response) — previously indistinguishable from "not live"
    // and silent.
    const countsOutcome = (!YOUTUBE_API_KEY || !videoId) ? 'skip' : (counts ? 'ok' : 'err');
    const lastMessageAgeSec = lastChatAt ? Math.round((Date.now() - lastChatAt) / 1000) : null;

    // resolveLiveness (watchdog.mjs, FIX 2/Change 2): a stale sample is never
    // trusted as a positive not_live read — it can only make the watchdog MORE
    // patient (route to 'unknown'), never hold it off. FIX 3: the kill switch
    // reports its own 'gate_off' value distinct from 'unknown', so heartbeat
    // consumers can tell "off on purpose" from "couldn't classify this cycle".
    liveness = currentLiveness();

    // selectWatchdogThreshold (watchdog.mjs, BLOCKING round-3 audit): liveness
    // SELECTS a threshold, it never suppresses. not_live gets the cheap
    // rediscovery cadence; live/unknown/gate_off all get the patient backstop
    // (gate_off uses the pre-audit legacy constant so the kill switch is a
    // true rollback).
    ({ min: watchdogThresholdMin } = selectWatchdogThreshold({ gateEnabled: WATCHDOG_LIVENESS_GATE, liveness, quietFires: quietBackoff.fires }));

    if (ctx.dropIfStale('post')) return;
    // `status` is the boolean `ok` from sendOnce; the log field keeps the name
    // `status` because saved log queries use it.
    const status = await post({
      type: 'heartbeat',
      unknownRenderers: { ...unknownRendererCounts },
      redirectsSeen,
      fetched: cycleFetched,
      lastMessageAgeSec,
      // ADD 4: additive only, no renames — makes the next audit answerable
      // from the heartbeat alone instead of a second YouTube API cross-check.
      liveness,
      watchdogThresholdMin,
      ...(counts || {}),
    }, ctx);
    // post() can also hang past the ceiling: a stale tick drops its log line too.
    if (ctx.dropIfStale('log')) return;
    console.log(JSON.stringify({
      ev: 'poller_heartbeat',
      fetched: cycleFetched,
      posted: cyclePosted,
      failed: cycleFailed,
      dropped: cycleDropped,
      build: BUILD_ID,
      status,
      counts: countsOutcome,
      liveness,
      watchdogThresholdMin,
      rtt_buckets: cycleRttBuckets,
      rtt_max_ms: Math.round(cycleRttMaxMs),
      rtt_count: cycleRttCount,
      globalEmojiRenders: cycleGlobalEmojiRenders,
      // Cumulative for the process lifetime (never reset per-cycle), same
      // convention as unknownRendererCounts — a burst is a rare, bursty event;
      // a running total is more useful here than a per-15s-cycle count.
      reactionsSeen,
      redirectsSeen,
      // LOG-ONLY: `evicted` is deliberately not in the heartbeat POST body above.
      // The wire shape is frozen (the Worker ignores unknown fields, but a
      // version-skew window is not worth one counter).
      evicted: cycleEvicted,
      // Top-10 summary of the cumulative unknownRendererCounts (the full map is
      // capped at 50 keys plus `_other` in bumpCount and stays on the heartbeat wire untouched). Log-only: a
      // Worker-side consumer for the wire field is a separate decision (J10).
      unknownRenderers: summarizeUnknownRenderers(unknownRendererCounts),
    }));
  } finally {
    // A stale tick (guard released at the ceiling) must not touch the newer
    // tick's counters or run a second watchdog on them.
    if (!ctx.dropIfStale('watchdog')) runWatchdogAndReset(liveness, watchdogThresholdMin);
  }
}

// guardTick (via makeGuardedTick) never rejects: a throw anywhere inside heartbeatTick (or anything
// it awaits) logs poller_heartbeat_tick_error with the reason and the next
// tick still fires. Unguarded, the rejection is an unhandled one and Node 20
// exits the process.
// makeGuardedTick (watchdog.mjs) also skips a tick that starts while the
// previous one is still running, with one poller_heartbeat_tick_skipped line.
const heartbeatRunner = makeGuardedTick(heartbeatTick, console.log, LOG_SECRETS, { onCeiling: watchdogOnCeiling });
setInterval(heartbeatRunner, HEARTBEAT_INTERVAL_MS);

// Bounded drain on shutdown: runs once (a second signal exits at once), stops
// chat fetching and the pending reconnect, flushes the retry queue for at most
// SHUTDOWN_DRAIN_MS (Docker's stop grace is 10 s), logs one line, exits 0. The
// hard timer exits 0 even if the drain itself wedges.
const SHUTDOWN_DRAIN_MS = 5_000;
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) process.exit(0);
  shuttingDown = true;
  setTimeout(() => process.exit(0), SHUTDOWN_DRAIN_MS + 500).unref();
  clearTimeout(reconnectTimer);
  try { currentLiveChat?.stop('shutdown'); } catch { /* exiting anyway */ }
  const { queued, remaining } = await drainForShutdown(retryQueue, sendOnce, { deadlineMs: SHUTDOWN_DRAIN_MS });
  console.log(JSON.stringify({ ev: 'poller_shutdown', signal, queued, remaining }));
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

console.log(JSON.stringify({ ev: 'poller_boot', build: BUILD_ID, node: process.version }));
runGuarded();
