// YouTube live-redirect ("raid") banners. The Data API has no redirect event;
// it arrives in the innertube get_live_chat stream as an
// addBannerToLiveChatCommand action wrapping
// liveChatBannerRenderer > contents.liveChatBannerRedirectRenderer. The
// patched youtube-chat parser already surfaces that action as an
// `unknownAction` item (patches/youtube-chat+2.2.0.patch), so detection lives
// here, on item.raw, with the parser untouched. Incoming and outgoing
// redirects share the one renderer and the one bannerType; direction comes
// from the button endpoint (real captures: outgoing = watchEndpoint, incoming
// = urlEndpoint help link), never from the banner sentence.
//
// Everything in this module is pure (no network, no fs, no timers except the
// injected sleep) so it is unit-testable; poller.mjs owns the wiring.

// Same shape the Worker's sanitizer enforces (sanitizeYtRedirect in
// src/worker.js) — kept in sync by hand, the poller and Worker share no code.
export const BANNER_ID_RE = /^[A-Za-z0-9_\-+=/.]{1,128}$/;
export const NAME_MAX_LEN = 100;
export const BANNER_ID_CACHE_SIZE = 50;
// Both real incoming and all 11 real outgoing captures carry this bannerType.
export const REDIRECT_BANNER_TYPE = 'LIVE_CHAT_BANNER_TYPE_CROSS_CHANNEL_REDIRECT';
export const REDIRECT_MAX_TRIES = 3;
export const REDIRECT_RETRY_DELAY_MS = 2_000;

// Returns null when the action is not a redirect banner. Otherwise
//   { bannerId, dir, name, reason, detail? }
// dir is 'in' | 'out' | null; null means unclassified (capture only, never
// posted) and reason says why. bannerId is null when the banner has no usable
// actionId (also unclassified — nothing to dedupe on). detail ({ bannerType,
// endpointKeys }, key names only, never text) rides on shape-based
// unclassified results so the poller can log what it did not recognize.
//
//   bannerType must be CROSS_CHANNEL_REDIRECT, and the button must carry
//   exactly one of watchEndpoint / urlEndpoint, else unclassified:
//   urlEndpoint only                                              = 'in'
//   watchEndpoint with a videoId differing from the session's     = 'out'
//   anything else (other bannerType, both or neither endpoint, same
//   video, malformed endpoint, no session videoId to compare
//   against, empty name, bad id)                                  = unclassified
//
// name = the first bold run of bannerMessage.runs; fallback runs[0] for 'in',
// runs[1] for 'out'. Empty name = unclassified.
export function classifyRedirectBanner(action, sessionVideoId) {
  const banner = action && action.addBannerToLiveChatCommand
    && action.addBannerToLiveChatCommand.bannerRenderer
    && action.addBannerToLiveChatCommand.bannerRenderer.liveChatBannerRenderer;
  const redirect = banner && banner.contents && banner.contents.liveChatBannerRedirectRenderer;
  if (!redirect) return null;

  const bannerId = typeof banner.actionId === 'string' && BANNER_ID_RE.test(banner.actionId)
    ? banner.actionId
    : null;
  const unclassified = (reason, detail) => ({ bannerId, dir: null, name: null, reason, ...(detail && { detail }) });
  if (!bannerId) return unclassified('no_banner_id');

  const button = redirect.inlineActionButton && redirect.inlineActionButton.buttonRenderer;
  const holders = button ? [button.command, button.navigationEndpoint] : [];
  const watch = holders.map((h) => h && h.watchEndpoint).find(Boolean);
  const hasUrl = holders.some((h) => h && h.urlEndpoint);
  const endpointKeys = [...new Set(holders.flatMap((h) => (h && typeof h === 'object' ? Object.keys(h) : [])))]
    .slice(0, 8).map((k) => k.slice(0, 40));
  const detail = {
    bannerType: typeof banner.bannerType === 'string' ? banner.bannerType.slice(0, 64) : null,
    endpointKeys,
  };
  if (banner.bannerType !== REDIRECT_BANNER_TYPE) return unclassified('unknown_banner_type', detail);
  if (!watch === !hasUrl) return unclassified('ambiguous_endpoint', detail);

  let dir;
  if (hasUrl) {
    dir = 'in';
  } else if (typeof watch.videoId !== 'string' || !watch.videoId) {
    return unclassified('bad_watch_endpoint');
  } else if (!sessionVideoId) {
    return unclassified('no_session_video');
  } else if (watch.videoId === sessionVideoId) {
    return unclassified('same_video');
  } else {
    dir = 'out';
  }

  const runs = redirect.bannerMessage && Array.isArray(redirect.bannerMessage.runs)
    ? redirect.bannerMessage.runs
    : [];
  const runText = (run) => (run && typeof run.text === 'string' ? run.text.trim() : '');
  const bold = runs.find((r) => r && r.bold === true && runText(r));
  const name = (bold ? runText(bold) : runText(runs[dir === 'in' ? 0 : 1])).slice(0, NAME_MAX_LEN);
  if (!name) return unclassified('empty_name');
  return { bannerId, dir, name, reason: null };
}

// Bounded first-sight set, FIFO-evicted. Owned by the poller for the process
// lifetime, so a sticky banner re-served after a reconnect is seen once. Never
// shared with classifyYtItem's chat-id cache: that path mutates reconnect
// recovery state and a banner must not evict chat ids.
export function createBannerIdSet(max = BANNER_ID_CACHE_SIZE) {
  const ids = new Set();
  return {
    firstSight(id) {
      if (ids.has(id)) return false;
      ids.add(id);
      if (ids.size > max) ids.delete(ids.values().next().value);
      return true;
    },
    size: () => ids.size,
  };
}

// Head-of-line guard: a yt_redirect post must never be able to block chat, so
// it travels OUTSIDE the shared retry queue (retry-queue.mjs) and never
// awaited by the chat handler. sendFn returns { ok, status } (status null on a
// network error/timeout). 4xx = drop on the first answer; 5xx/network = up to
// maxTries attempts, then drop. Every drop logs yt_redirect_post_dropped.
// Resolves { sent, tries }; never rejects.
export async function sendRedirectGuarded(msg, sendFn, {
  maxTries = REDIRECT_MAX_TRIES,
  retryDelayMs = REDIRECT_RETRY_DELAY_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = (line) => console.error(line),
} = {}) {
  let tries = 0;
  let status = null;
  while (tries < maxTries) {
    tries++;
    let result;
    try {
      result = await sendFn(msg);
    } catch {
      result = { ok: false, status: null };
    }
    if (result && result.ok) return { sent: true, tries };
    status = result && Number.isFinite(result.status) ? result.status : null;
    if (status !== null && status >= 400 && status < 500) break;
    if (tries < maxTries) await sleep(retryDelayMs);
  }
  log(JSON.stringify({ ev: 'yt_redirect_post_dropped', status, tries, bannerId: msg.bannerId }));
  return { sent: false, tries };
}
