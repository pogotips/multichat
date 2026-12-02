// Live-redirect banners (redirect.mjs). Fixtures: redirect-out.json and
// redirect-in.json are both real captured shapes, scrubbed (example values
// only, no real channels). Outgoing = watchEndpoint button, incoming =
// urlEndpoint button (help link); both carry the same bannerType.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  classifyRedirectBanner, createBannerIdSet, sendRedirectGuarded, BANNER_ID_CACHE_SIZE, NAME_MAX_LEN,
} from '../redirect.mjs';
import { isRetryable, drainBatch, enqueueRetry } from '../retry-queue.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
// _provenance is a human note; strip it so the object is exactly the captured action.
const fixture = (name) => {
  const { _provenance, ...action } = JSON.parse(fs.readFileSync(path.join(DIR, 'fixtures', name), 'utf8'));
  return action;
};
const SESSION = 'exampleSessionVid';

// Rebuilds a fixture's redirect renderer with overrides, so each case changes
// one thing from the in/out baseline.
function withRedirect(base, mutate) {
  const action = structuredClone(base);
  mutate(action.addBannerToLiveChatCommand.bannerRenderer.liveChatBannerRenderer);
  return action;
}

describe('classifyRedirectBanner', () => {
  it('real incoming shape (CROSS_CHANNEL_REDIRECT + urlEndpoint, no watchEndpoint) = in, name from the bold run', () => {
    expect(classifyRedirectBanner(fixture('redirect-in.json'), SESSION)).toEqual({
      bannerId: 'ChwKGkRXhhbXBsZUluY29taW5nQWN0aW9uSWQ', dir: 'in', name: '@ExampleIncomingHandle', reason: null,
    });
  });

  it('watchEndpoint to a different video = out, name from the bold run', () => {
    expect(classifyRedirectBanner(fixture('redirect-out.json'), SESSION)).toEqual({
      bannerId: 'ChwKGkV4YW1wbGVPdXRnb2luZ0FjdGlvbklk', dir: 'out', name: '@ExampleHandle', reason: null,
    });
  });

  it('classifies by the button endpoint, not the sentence', () => {
    // Same words as an "incoming" banner but with a watchEndpoint = out.
    const action = withRedirect(fixture('redirect-in.json'), (b) => {
      b.contents.liveChatBannerRedirectRenderer.inlineActionButton.buttonRenderer.command = {
        watchEndpoint: { videoId: 'exampleOtherVid' },
      };
    });
    expect(classifyRedirectBanner(action, SESSION).dir).toBe('out');
  });

  it('falls back to runs[0] for in and runs[1] for out when no run is bold', () => {
    const inAction = withRedirect(fixture('redirect-in.json'), (b) => {
      b.contents.liveChatBannerRedirectRenderer.bannerMessage.runs = [{ text: 'Plain Name' }, { text: ' joined' }];
    });
    expect(classifyRedirectBanner(inAction, SESSION).name).toBe('Plain Name');
    const outAction = withRedirect(fixture('redirect-out.json'), (b) => {
      b.contents.liveChatBannerRedirectRenderer.bannerMessage.runs = [{ text: 'Redirecting to ' }, { text: 'Plain Target' }];
    });
    expect(classifyRedirectBanner(outAction, SESSION).name).toBe('Plain Target');
  });

  it.each([
    ['watchEndpoint to the session video', (b) => {
      b.contents.liveChatBannerRedirectRenderer.inlineActionButton.buttonRenderer.command = { watchEndpoint: { videoId: SESSION } };
    }, 'same_video'],
    ['watchEndpoint without a videoId', (b) => {
      b.contents.liveChatBannerRedirectRenderer.inlineActionButton.buttonRenderer.command = { watchEndpoint: {} };
    }, 'bad_watch_endpoint'],
    ['empty name', (b) => {
      b.contents.liveChatBannerRedirectRenderer.bannerMessage.runs = [{ text: '   ', bold: true }];
    }, 'empty_name'],
    ['missing actionId', (b) => { delete b.actionId; }, 'no_banner_id'],
    ['actionId failing the id pattern', (b) => { b.actionId = 'has space<script>'; }, 'no_banner_id'],
  ])('unclassified (capture only): %s', (_label, mutate, reason) => {
    const res = classifyRedirectBanner(withRedirect(fixture('redirect-in.json'), mutate), SESSION);
    expect(res.dir).toBeNull();
    expect(res.name).toBeNull();
    expect(res.reason).toBe(reason);
  });

  it('the real outgoing fixture carries the same CROSS_CHANNEL_REDIRECT bannerType as the incoming one', () => {
    for (const name of ['redirect-out.json', 'redirect-in.json']) {
      expect(fixture(name).addBannerToLiveChatCommand.bannerRenderer.liveChatBannerRenderer.bannerType)
        .toBe('LIVE_CHAT_BANNER_TYPE_CROSS_CHANNEL_REDIRECT');
    }
  });

  it.each([
    ['in-shaped button with a different bannerType', (b) => { b.bannerType = 'LIVE_CHAT_BANNER_TYPE_SOMETHING_ELSE'; }],
    ['in-shaped button with no bannerType', (b) => { delete b.bannerType; }],
  ])('unclassified, never in: %s', (_label, mutate) => {
    const res = classifyRedirectBanner(withRedirect(fixture('redirect-in.json'), mutate), SESSION);
    expect(res).toMatchObject({ dir: null, name: null, reason: 'unknown_banner_type' });
    expect(res.detail.endpointKeys).toContain('urlEndpoint');
  });

  it('out-shaped button with a different bannerType is unclassified too', () => {
    const action = withRedirect(fixture('redirect-out.json'), (b) => { b.bannerType = 'LIVE_CHAT_BANNER_TYPE_SOMETHING_ELSE'; });
    expect(classifyRedirectBanner(action, SESSION)).toMatchObject({ dir: null, reason: 'unknown_banner_type' });
  });

  it('a non-watch, non-url button (neither endpoint) is unclassified, not in', () => {
    const action = withRedirect(fixture('redirect-in.json'), (b) => {
      b.contents.liveChatBannerRedirectRenderer.inlineActionButton.buttonRenderer.command = { someOtherEndpoint: {} };
    });
    expect(classifyRedirectBanner(action, SESSION)).toMatchObject({ dir: null, reason: 'ambiguous_endpoint' });
  });

  it('a button with no command at all is unclassified, not in', () => {
    const action = withRedirect(fixture('redirect-in.json'), (b) => {
      delete b.contents.liveChatBannerRedirectRenderer.inlineActionButton.buttonRenderer.command;
    });
    expect(classifyRedirectBanner(action, SESSION)).toMatchObject({ dir: null, reason: 'ambiguous_endpoint' });
  });

  it('both watchEndpoint and urlEndpoint is unclassified', () => {
    const action = withRedirect(fixture('redirect-in.json'), (b) => {
      b.contents.liveChatBannerRedirectRenderer.inlineActionButton.buttonRenderer.command.watchEndpoint = { videoId: 'exampleOtherVid' };
    });
    expect(classifyRedirectBanner(action, SESSION)).toMatchObject({ dir: null, reason: 'ambiguous_endpoint' });
  });

  it('unclassified detail carries bannerType and endpoint key names only, no text or ids', () => {
    const action = withRedirect(fixture('redirect-in.json'), (b) => { b.bannerType = 'X_TYPE'; });
    const res = classifyRedirectBanner(action, SESSION);
    expect(res.detail).toEqual({ bannerType: 'X_TYPE', endpointKeys: expect.any(Array) });
    expect(JSON.stringify(res.detail)).not.toMatch(/ExampleIncomingHandle|exampleOtherVid|support\.google/);
  });

  it('a watchEndpoint with no session videoId to compare against is unclassified', () => {
    const res = classifyRedirectBanner(fixture('redirect-out.json'), null);
    expect(res).toMatchObject({ dir: null, reason: 'no_session_video' });
  });

  it('no session videoId is fine for in (no comparison needed)', () => {
    expect(classifyRedirectBanner(fixture('redirect-in.json'), null).dir).toBe('in');
  });

  it('returns null for a banner that is not a redirect, and for non-banner actions', () => {
    const pinned = { addBannerToLiveChatCommand: { bannerRenderer: { liveChatBannerRenderer: {
      actionId: 'ChwKGkNMRXhhbXBsZVBpbm5lZA', contents: { liveChatTextMessageRenderer: { id: 'x' } },
    } } } };
    expect(classifyRedirectBanner(pinned, SESSION)).toBeNull();
    expect(classifyRedirectBanner({ clickTrackingParams: 'x', removeBannerForLiveChatCommand: { targetActionId: 'a' } }, SESSION)).toBeNull();
    expect(classifyRedirectBanner(null, SESSION)).toBeNull();
    expect(classifyRedirectBanner({}, SESSION)).toBeNull();
  });

  it('caps a hostile name length and passes markup through as inert text for the Worker to sanitize', () => {
    const hostile = '<img src=x onerror=alert(1)>' + 'A'.repeat(500);
    const action = withRedirect(fixture('redirect-in.json'), (b) => {
      b.contents.liveChatBannerRedirectRenderer.bannerMessage.runs = [{ text: hostile, bold: true }];
    });
    const { name } = classifyRedirectBanner(action, SESSION);
    expect(name.length).toBe(NAME_MAX_LEN);
    expect(name.startsWith('<img src=x onerror=alert(1)>')).toBe(true);
  });
});

describe('real captured shape through the real patched parser', () => {
  // Feeds the scrubbed real banner through youtube-chat's actual patched
  // parseChatData (the same code the poller runs), so the item the poller's
  // unknownAction branch receives is produced, not hand-built.
  const require = createRequire(import.meta.url);
  const { parseChatData } = require('youtube-chat/dist/parser');
  const response = (actions) => ({ continuationContents: { liveChatContinuation: { actions, continuations: [{}] } } });

  it('surfaces as unknownAction/addBannerToLiveChatCommand and classifies out with the handle as name', () => {
    const [items] = parseChatData(response([fixture('redirect-out.json')]));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ rendererType: 'unknownAction', unknownType: 'addBannerToLiveChatCommand' });
    expect(classifyRedirectBanner(items[0].raw, SESSION)).toMatchObject({ dir: 'out', name: '@ExampleHandle', reason: null });
  });

  it('real shape: bannerType and extra run/button fields do not matter; the button endpoint decides', () => {
    const b = fixture('redirect-out.json').addBannerToLiveChatCommand.bannerRenderer.liveChatBannerRenderer;
    expect(b.bannerType).toBe('LIVE_CHAT_BANNER_TYPE_CROSS_CHANNEL_REDIRECT');
    expect(b.contents.liveChatBannerRedirectRenderer.inlineActionButton.buttonRenderer.command.watchEndpoint.videoId).toBe('exampleOtherVid');
  });
});

describe('createBannerIdSet (sticky banner re-served after a reconnect)', () => {
  it('reports first sight once per id', () => {
    const ids = createBannerIdSet();
    expect(ids.firstSight('a')).toBe(true);
    expect(ids.firstSight('a')).toBe(false);
    expect(ids.firstSight('b')).toBe(true);
  });

  it('is bounded: the oldest id is evicted past the cap', () => {
    const ids = createBannerIdSet();
    for (let i = 0; i < BANNER_ID_CACHE_SIZE + 1; i++) ids.firstSight(`id-${i}`);
    expect(ids.size()).toBe(BANNER_ID_CACHE_SIZE);
    expect(ids.firstSight('id-0')).toBe(true); // evicted, so new again
    expect(ids.firstSight(`id-${BANNER_ID_CACHE_SIZE}`)).toBe(false); // newest still held
  });

  it('a banner re-served on reconnect yields exactly one post', () => {
    const ids = createBannerIdSet();
    const posts = [];
    const handle = (raw) => {
      const c = classifyRedirectBanner(raw, SESSION);
      if (!c) return;
      if (c.bannerId && !ids.firstSight(c.bannerId)) return;
      if (c.dir) posts.push({ type: 'yt_redirect', dir: c.dir, name: c.name, bannerId: c.bannerId });
    };
    handle(fixture('redirect-in.json')); // first session
    handle(fixture('redirect-in.json')); // reconnect re-serves the sticky banner
    handle(fixture('redirect-in.json'));
    expect(posts).toHaveLength(1);
  });
});

describe('sendRedirectGuarded (head-of-line guard)', () => {
  const msg = { type: 'yt_redirect', dir: 'in', name: 'Example Channel', bannerId: 'abc' };
  const opts = () => ({ sleep: vi.fn(async () => {}), log: vi.fn(), retryDelayMs: 0 });

  it('success on the first try', async () => {
    const o = opts();
    const sendFn = vi.fn(async () => ({ ok: true, status: 200 }));
    expect(await sendRedirectGuarded(msg, sendFn, o)).toEqual({ sent: true, tries: 1 });
    expect(o.log).not.toHaveBeenCalled();
  });

  it('a 4xx drops on the first answer, logs yt_redirect_post_dropped with the status', async () => {
    const o = opts();
    const sendFn = vi.fn(async () => ({ ok: false, status: 400 }));
    expect(await sendRedirectGuarded(msg, sendFn, o)).toEqual({ sent: false, tries: 1 });
    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(o.log.mock.calls[0][0])).toEqual({ ev: 'yt_redirect_post_dropped', status: 400, tries: 1, bannerId: 'abc' });
  });

  it('a 5xx gets at most 3 tries then drops with a log', async () => {
    const o = opts();
    const sendFn = vi.fn(async () => ({ ok: false, status: 503 }));
    expect(await sendRedirectGuarded(msg, sendFn, o)).toEqual({ sent: false, tries: 3 });
    expect(sendFn).toHaveBeenCalledTimes(3);
    expect(o.sleep).toHaveBeenCalledTimes(2); // no sleep after the final try
    expect(JSON.parse(o.log.mock.calls[0][0])).toMatchObject({ ev: 'yt_redirect_post_dropped', status: 503, tries: 3 });
  });

  it('a network error (status null, or a throw) gets at most 3 tries then drops', async () => {
    const o = opts();
    expect(await sendRedirectGuarded(msg, vi.fn(async () => ({ ok: false, status: null })), o)).toEqual({ sent: false, tries: 3 });
    const o2 = opts();
    const thrower = vi.fn(async () => { throw new Error('boom'); });
    expect(await sendRedirectGuarded(msg, thrower, o2)).toEqual({ sent: false, tries: 3 });
    expect(JSON.parse(o2.log.mock.calls[0][0]).status).toBeNull();
  });

  it('recovers when a later try succeeds', async () => {
    const o = opts();
    const sendFn = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 502 })
      .mockResolvedValueOnce({ ok: true, status: 200 });
    expect(await sendRedirectGuarded(msg, sendFn, o)).toEqual({ sent: true, tries: 2 });
    expect(o.log).not.toHaveBeenCalled();
  });

  it('a 400 on yt_redirect leaves a following chat item deliverable', async () => {
    // Worker rejects yt_redirect (old build: 400 "missing user") but accepts chat.
    const delivered = [];
    const sendResult = async (m) => (m.type === 'yt_redirect' ? { ok: false, status: 400 } : (delivered.push(m), { ok: true, status: 200 }));
    const queue = [];
    const o = opts();
    // Same ordering the poller produces: redirect first, chat right behind it.
    const redirectDone = sendRedirectGuarded(msg, sendResult, o);
    expect(isRetryable(msg)).toBe(false);
    enqueueRetry(queue, { user: 'Alice', text: 'hi' });
    const batch = await drainBatch(queue, async (m) => (await sendResult(m)).ok);
    await redirectDone;
    expect(batch).toEqual({ attempted: 1, sent: 1, dropped: 0 }); // `dropped` field landed on main 2026-10-12 (payload rejections)
    expect(queue).toEqual([]);
    expect(delivered).toEqual([{ user: 'Alice', text: 'hi' }]);
  });
});

describe('poller.mjs wiring (source-text guard — poller.mjs is not import-safe)', () => {
  const src = fs.readFileSync(path.join(DIR, '..', 'poller.mjs'), 'utf8');

  it('yt_redirect never goes through post()/the shared retry queue', () => {
    expect(src).not.toMatch(/post\(\s*\{\s*type:\s*'yt_redirect'/);
    expect(src).toMatch(/sendRedirectGuarded\(msg, sendOnceResult\)/);
  });

  it('redirect handling runs after the generic capture, in its own try/catch, for addBannerToLiveChatCommand only', () => {
    const captureAt = src.indexOf('appendCapture(CAPTURE_PATH, captured)');
    const handleAt = src.indexOf('handleRedirectBanner(item.raw)');
    expect(captureAt).toBeGreaterThan(0);
    expect(handleAt).toBeGreaterThan(captureAt);
    expect(src).toMatch(/item\.unknownType === 'addBannerToLiveChatCommand'/);
  });

  it('heartbeat carries redirectsSeen (and not bannersSeen)', () => {
    expect(src).toMatch(/ev: 'poller_heartbeat'[\s\S]*?redirectsSeen,/);
    expect(src).toMatch(/type: 'heartbeat',[\s\S]*?redirectsSeen,/);
    expect(src).not.toMatch(/bannersSeen/);
  });
});
