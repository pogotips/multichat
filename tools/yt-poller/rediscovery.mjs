// Round-3 audit REFINEMENT 3: check-then-act for the zombie watchdog's
// not_live path. The old design self-reset via a full teardown on every
// fire ('end' -> a fresh run() -> zeroStreak restart); check-then-act
// removes that teardown in the common case (held videoId unchanged), so
// this module supplies its own cadence gate rather than relying on the
// caller's zeroStreak bookkeeping to keep probes correctly spaced. Kept
// separate from poller.mjs (which isn't import-safe in a test process — see
// zombie-watchdog.test.mjs's no-export rationale) so both pieces are
// unit-testable in isolation, same split as normalize.mjs/recovery.mjs/
// yt-counts.mjs.

export const DEFAULT_PROBE_TIMEOUT_MS = 8_000;

// Resolves the channel's CURRENTLY live videoId without touching the real
// chat session or its continuation. `LiveChatCtor` is injectable for tests
// (any EventEmitter-like class shaped like `youtube-chat`'s LiveChat);
// production callers pass the real one. Uses ONLY the package's declared
// public API — the constructor, start(), the 'start'/'error' events,
// stop() — never a deep import of its internal fetchLivePage (requests.js
// is not re-exported from the package's index.js, so calling it directly
// would be an unsupported dependency on an undeclared internal, fragile
// against a version bump with no semver signal).
//
// Costs exactly one fetchLivePage call, zero chat polling: the library's
// start() creates its polling setInterval before emitting 'start' (default
// interval 1000ms), and this resolves synchronously inside that same
// 'start'/'error' handler — well inside the window before any first poll
// tick could fire.
//
// Resolves to { videoId, reason, cleanupError }. `videoId` is the liveId
// string on success, or null on: nothing currently live (an 'error' event —
// "Live Stream was not found" is the normal shape here), a timeout, or a
// start() rejection (defensive — the current library's start() always
// resolves and never rejects, catching internally, but this must never
// surface as an unhandled rejection in the caller's tick even if that
// changes). null is never a positive signal — callers must treat it the
// same as "no answer, no change". Every null path names why (2026-10-12):
// `reason` is one of 'error_event' | 'timeout' | 'start_rejected' |
// 'empty_live_id', plus a `detail` string (error message, capped) when the
// library gave one; on success `reason` is null. `cleanupError` is set when
// probe.stop() itself threw during teardown (swallowed, never fatal) so the
// caller can log it instead of it vanishing.
const PROBE_DETAIL_MAX = 160;
function probeDetail(err) {
  const m = err && typeof err.message === 'string' ? err.message : (typeof err === 'string' ? err : '');
  return m ? m.slice(0, PROBE_DETAIL_MAX) : null;
}
export function probeCurrentLive(LiveChatCtor, channelId, { timeoutMs = DEFAULT_PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const probe = new LiveChatCtor({ channelId });
    let settled = false;
    // Declared before finish(): a fake constructor's start() can fire a
    // listener (and so finish) synchronously, before the assignment below.
    let startPromise;
    const finish = (videoId, reason, detail) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      probe.removeAllListeners?.();
      // An unlistened 'error' emit throws; a late one must not crash us.
      probe.on?.('error', () => {});
      let cleanupError = null;
      try {
        probe.stop('liveness probe: done');
      } catch (err) {
        // already stopped, or never successfully started — cleanup must
        // never itself throw out of this resolver; the reason still rides
        // the result so the caller can log it.
        cleanupError = probeDetail(err) || 'stop_threw';
      }
      // stop() is a no-op until the library's page fetch resolves (its poll
      // interval does not exist yet), so on a timeout the probe would start
      // polling later with nobody holding it. Stop again once start settles.
      Promise.resolve(startPromise).then(
        () => { try { probe.stop('liveness probe: done'); } catch {} },
        () => {},
      );
      const out = { videoId, reason, cleanupError };
      if (detail) out.detail = detail;
      resolve(out);
    };
    const timer = setTimeout(() => finish(null, 'timeout', null), timeoutMs);
    probe.on('start', (liveId) => (liveId ? finish(liveId, null, null) : finish(null, 'empty_live_id', null)));
    probe.on('error', (err) => finish(null, 'error_event', probeDetail(err)));
    startPromise = Promise.resolve().then(() => probe.start());
    startPromise.catch((err) => finish(null, 'start_rejected', probeDetail(err)));
  });
}

export const ATTACH_TIMEOUT_MS = 30_000;

// Neutralise a LiveChat whose start() we stopped waiting for. stop() is a no-op
// until the library's page fetch resolves, so a late resolve would start a 1 s
// poll loop nobody holds. Drop our listeners, keep a no-op 'error' listener (an
// unlistened 'error' emit throws), and stop it once start() settles.
export function abandonLiveChat(chat, startPromise) {
  chat.removeAllListeners?.();
  chat.on?.('error', () => {});
  Promise.resolve(startPromise).then(
    () => { try { chat.stop('abandoned: start outlived its timeout'); } catch {} },
    () => {},
  );
}

// start() with a deadline. Resolves { started, timedOut, error } and never rejects.
export async function startWithTimeout(chat, timeoutMs = ATTACH_TIMEOUT_MS) {
  const startPromise = Promise.resolve().then(() => chat.start());
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
  });
  try {
    const result = await Promise.race([startPromise, timeout]);
    if (result === TIMED_OUT) {
      abandonLiveChat(chat, startPromise);
      return { started: false, timedOut: true, error: null };
    }
    return { started: Boolean(result), timedOut: false, error: null };
  } catch (error) {
    return { started: false, timedOut: false, error };
  } finally {
    clearTimeout(timer);
  }
}
const TIMED_OUT = Symbol('attach timed out');

// LOW-2 fix (Fable review): pure decision step for runRediscoveryProbe's
// check-then-act in poller.mjs. probeCurrentLive above can take up to 8s;
// if the real session ends and a NEW one starts during that await, a
// comparison against a pre-await videoId snapshot would be comparing
// against the WRONG session — and calling stop() on `changed` would tear
// down the fresh, healthy session instead of the stale one the probe
// actually started against. `generationAtStart`/`currentGeneration` are
// poller.mjs's sessionGeneration counter (bumped on every 'start'); a
// mismatch means the session swapped mid-probe and the whole comparison
// must be discarded, never acted on. `heldVideoId` is re-read AFTER the
// probe await (not the pre-await snapshot) so it's the freshest id
// available for whichever session is still current when generation matches.
export function resolveRediscoveryOutcome({ generationAtStart, currentGeneration, heldVideoId, probedVideoId }) {
  if (generationAtStart !== currentGeneration) {
    return { action: 'discarded' };
  }
  if (!heldVideoId) {
    return { action: 'no_session' };
  }
  // null probedVideoId (probe failed/timed out/nothing currently live) is
  // never a positive signal — treated identically to "unchanged".
  const changed = Boolean(probedVideoId) && probedVideoId !== heldVideoId;
  return { action: changed ? 'changed' : 'unchanged' };
}

// Cadence + single-flight gate. `minIntervalMs` is REDISCOVERY_GATE_MS (watchdog.mjs);
// `now` is injectable for tests. tryStart() returns either
// { allowed: false, reason: 'in_flight' | 'too_soon' } or
// { allowed: true, release }. The caller MUST call release() once the probe
// settles (success or failure) — until it does, every tryStart() reads
// in_flight, guarding against a hung fetchLivePage stacking overlapping
// probes.
export function createRediscoveryGate({ minIntervalMs, now = () => Date.now() }) {
  // -Infinity, not 0: "never probed" must never collide with a real
  // timestamp. A real `now()` starting at 0 (a fake clock in a test, or —
  // impossibly, but this must hold regardless — a process that started at
  // the Unix epoch) would otherwise read the very first tryStart() as
  // "too_soon" relative to a probe that never actually happened.
  let lastProbeAt = -Infinity;
  let inFlight = false;
  return {
    tryStart() {
      if (inFlight) return { allowed: false, reason: 'in_flight' };
      const t = now();
      if (t - lastProbeAt < minIntervalMs) return { allowed: false, reason: 'too_soon' };
      inFlight = true;
      lastProbeAt = t;
      return {
        allowed: true,
        release: () => {
          inFlight = false;
        },
      };
    },
  };
}

// One yt_rediscovery log line. `liveness` is the value resolveLiveness
// returned for the tick that fired the probe (never a literal), so a line
// can't claim a reading the watchdog didn't actually have.
export function formatRediscoveryLog(liveness, fields) {
  return JSON.stringify({ ev: 'yt_rediscovery', liveness, ...fields });
}

// ---------------------------------------------------------------------------
// Multi-channel discovery (YT_CHANNEL_ID as a comma-separated list).
// Everything below is pure or takes its I/O as injected functions, so the
// ranking, the walk's error isolation and the probe-switch decision are all
// unit-testable without booting poller.mjs.

// "UCa, UCb,,UCa" -> ['UCa','UCb']: trim, drop empties, dedupe, list order
// kept. A single value yields a one-element list (today's behavior).
export function parseChannelList(raw) {
  const seen = new Set();
  const out = [];
  for (const part of String(raw ?? '').split(',')) {
    const id = part.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

// live > upcoming > unknown > ended. Unknown outranks ended because an
// unanswered lookup is not evidence the stream is over.
export const LIVENESS_RANK = { live: 3, upcoming: 2, unknown: 1, ended: 0 };
const rankOf = (liveness) => (liveness in LIVENESS_RANK ? LIVENESS_RANK[liveness] : LIVENESS_RANK.unknown);

// candidates: [{ channelId, videoId|null, liveness }] in list order.
// Returns the best candidate that has a video (first in list order within a
// rank), or null when none do. `multipleLive` is true when 2+ candidates are
// live — the caller logs it and (on the probe path) refuses to switch.
export function selectChannel(candidates) {
  let best = null;
  let liveCount = 0;
  for (const c of candidates || []) {
    if (!c || !c.videoId) continue;
    if (c.liveness === 'live') liveCount++;
    if (!best || rankOf(c.liveness) > rankOf(best.liveness)) best = c;
  }
  if (!best) return null;
  return { channelId: best.channelId, videoId: best.videoId, liveness: best.liveness, multipleLive: liveCount > 1 };
}

// Walk every channel: one fetchLivePage (via `probe`) each, then one liveness
// lookup per hit (via `fetchState`). Errors are isolated per channel — a
// throwing probe or lookup degrades that one candidate (videoId null /
// liveness 'unknown'), never the walk. Candidates always cover the whole
// list, in list order. `onWarn(msg)` receives already-describable text; the
// caller masks secrets.
//
// A miss that is not a known "channel is simply not live" shape carries
// `probe` (the reason) and `detail`, so a failed fetch (2026-12-02
// HPE_HEADER_OVERFLOW outage) is visible in the log instead of looking like
// "nobody is live". A reason-less miss is reported as `probe: 'unknown'`;
// `detail` is capped at 160 chars on both paths. Behaviour is unchanged; this
// only adds fields.
export const NOT_LIVE_DETAIL_PATTERNS = [
  // youtube-chat dist/parser.js getOptionsFromLivePage: no canonical watch link.
  /^Live Stream was not found$/,
  // youtube-chat dist/parser.js getOptionsFromLivePage: `${liveId} is finished live`.
  /^\S+ is finished live$/,
];

// Classify a probe result that has no videoId. Unknown counts as failed.
export function classifyProbeMiss(r) {
  if (r === null || r === undefined) return 'not_live';
  if (r.reason === 'empty_live_id') return 'not_live';
  if ((r.reason === 'error_event' || r.reason === 'start_rejected') && typeof r.detail === 'string') {
    if (NOT_LIVE_DETAIL_PATTERNS.some((re) => re.test(r.detail))) return 'not_live';
  }
  return 'probe_failed';
}

export async function walkChannels(channelIds, { probe, fetchState, apiKey, onWarn = () => {} }) {
  return Promise.all(channelIds.map(async (channelId) => {
    let videoId = null;
    let miss = null;
    try {
      const r = await probe(channelId);
      videoId = (r && r.videoId) || null;
      if (!videoId && classifyProbeMiss(r) === 'probe_failed') {
        miss = { probe: r.reason || 'unknown' };
        if (r.detail) miss.detail = String(r.detail).slice(0, 160);
      }
    } catch (err) {
      const msg = err?.message ?? String(err);
      onWarn(`discovery probe failed for ${channelId}: ${msg}`);
      miss = { probe: 'threw', detail: String(msg).slice(0, 160) };
    }
    if (!videoId) return { channelId, videoId: null, liveness: 'unknown', ...(miss || {}) };
    let liveness = 'unknown';
    if (apiKey) {
      try {
        const s = await fetchState(videoId, apiKey);
        const phase = s && s.liveness && s.liveness.phase;
        if (phase in LIVENESS_RANK) liveness = phase;
      } catch (err) {
        onWarn(`discovery liveness failed for ${channelId}: ${err?.message ?? String(err)}`);
      }
    }
    return { channelId, videoId, liveness };
  }));
}

const anyProbeFailed = (candidates) => (candidates || []).some((c) => c && c.probe);

// Initial-attach decision for run(): the chosen candidate, or null with a
// reason. 'none_live' = the walk ran and nobody has a video; 'probe_failed' =
// nobody has a video and at least one probe failed (so "none" is not proven).
export function chooseAttach(candidates) {
  const chosen = selectChannel(candidates);
  if (!chosen) return { chosen: null, reason: anyProbeFailed(candidates) ? 'probe_failed' : 'none_live' };
  return { chosen, reason: chosen.multipleLive ? 'multiple_live' : 'ranked' };
}

// Probe-path decision (attached to a not_live video). `current` is
// { channelId, videoId, liveness } for the held channel, `candidates` covers
// the whole list including it. Switch only when the best candidate sits on a
// DIFFERENT channel, is live/upcoming, and strictly outranks the current
// one. Two live at once never switches (the operator's call, not ours).
export function decideChannelSwitch({ current, candidates }) {
  const chosen = selectChannel(candidates);
  if (!chosen) return { action: 'stay', reason: anyProbeFailed(candidates) ? 'probe_failed' : 'none_live', chosen: null };
  if (chosen.multipleLive) return { action: 'stay', reason: 'multiple_live', chosen };
  if (chosen.channelId === current.channelId) return { action: 'stay', reason: 'current_best', chosen };
  if (chosen.liveness !== 'live' && chosen.liveness !== 'upcoming') return { action: 'stay', reason: 'no_better', chosen };
  if (rankOf(chosen.liveness) <= rankOf(current.liveness)) return { action: 'stay', reason: 'no_better', chosen };
  return { action: 'switch', reason: 'higher_rank', chosen };
}

export function formatDiscoveryLog(fields) {
  return JSON.stringify({ ev: 'yt_discovery', ...fields });
}
