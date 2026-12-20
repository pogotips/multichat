// Chip dot goes grey when the channel is known offline: server flags
// (twLiveFlag / ytLiveFlag), buildStatusPayload().live, and the PWA's
// setChipLiveness priority order. See docs/ARCHITECTURE.md.
import { describe, it, expect, vi, afterEach } from 'vitest';
import worker, { twLiveFlag, ytLiveFlag } from '../src/worker.js';
import { makeHub, req } from './helpers/makeHub.js';
import { driveClientScriptSession } from './helpers/vm-page-driver.mjs';

const now = 10_000_000;

describe('twLiveFlag', () => {
  it('never polled -> null', () => expect(twLiveFlag(null, 0, 30_000, now)).toBeNull());
  it('stale poll -> null', () => expect(twLiveFlag(5, now - 31_000, 30_000, now)).toBeNull());
  it('fresh poll with 0 viewers -> true (still live)', () => expect(twLiveFlag(0, now - 1000, 30_000, now)).toBe(true));
  it('fresh poll with null -> false', () => expect(twLiveFlag(null, now - 1000, 30_000, now)).toBe(false));
});

describe('ytLiveFlag', () => {
  const fresh = now - 5000;
  it('no liveness ever -> null', () => expect(ytLiveFlag(0, 0, 0, now)).toBeNull());
  it('stale liveness report -> null', () => expect(ytLiveFlag(now - 31_000, now - 31_000, 0, now)).toBeNull());
  it('fresh live -> true', () => expect(ytLiveFlag(now, now, 0, now)).toBe(true));
  it('live 59s ago, fresh non-live reports -> true', () => expect(ytLiveFlag(fresh, now - 59_000, 0, now)).toBe(true));
  it('live 61s ago -> false', () => expect(ytLiveFlag(fresh, now - 61_000, 0, now)).toBe(false));
  it('chat 119s ago under unknown -> true', () => expect(ytLiveFlag(fresh, 0, now - 119_000, now)).toBe(true));
  it('chat 121s ago -> false', () => expect(ytLiveFlag(fresh, 0, now - 121_000, now)).toBe(false));
});

describe('ChatHub status live block', () => {
  const beat = (hub, liveness) => hub.handleIngestYt(req(liveness === undefined ? { type: 'heartbeat' } : { type: 'heartbeat', liveness }));

  it.each([
    ['live', true],
    ['not_live', false],
    ['unknown', false],
    [undefined, null],
  ])('heartbeat liveness %s -> live.yt %s', async (liveness, want) => {
    const { hub } = makeHub();
    await beat(hub, liveness);
    expect(hub.buildStatusPayload().live.yt).toBe(want);
  });

  it('live.tw is null with no viewer poll yet', () => {
    const { hub } = makeHub();
    expect(hub.buildStatusPayload().live.tw).toBeNull();
  });

  it('a YouTube chat message flips yt to true under unknown', async () => {
    const { hub } = makeHub();
    await beat(hub, 'unknown');
    expect(hub.buildStatusPayload().live.yt).toBe(false);
    hub.pushMessage('yt', { user: 'Alice', text: 'hi' });
    expect(hub.buildStatusPayload().live.yt).toBe(true);
  });

  it('broadcasts status when a heartbeat flips the flag, not when it does not', async () => {
    const { hub } = makeHub();
    const spy = vi.spyOn(hub, 'broadcastEvent');
    await beat(hub, 'live'); // null -> true
    expect(spy).toHaveBeenCalledWith('status', expect.any(Object));
    spy.mockClear();
    await beat(hub, 'live'); // true -> true
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('PWA chip dot', () => {
  afterEach(() => vi.useRealTimers());
  const env = { MULTICHAT_VIEW_SECRET: 'x', MULTICHAT_OVERLAY_SECRET: 'y' };
  async function boot() {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const html = await (await worker.fetch(new Request('https://example.com/#t=x'), env, {})).text();
    return driveClientScriptSession(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
  }
  // age 1s = live range, 75s = warn, 500s = stale (CHIP_WARN_MS / CHIP_STALE_MS bracket these)
  async function classes(status) {
    const s = await boot();
    s.fireEvent('status', { counts: {}, ringFloor: null, ...status });
    const c = s.getElementById('chip-tw').classList;
    return ['live', 'warn', 'stale'].filter((k) => c.contains(k));
  }

  it('fresh + live:false -> no class (grey)', async () => expect(await classes({ tw: 1000, yt: 1000, live: { tw: false, yt: false } })).toEqual([]));
  it('fresh + live:true -> live', async () => expect(await classes({ tw: 1000, yt: 1000, live: { tw: true } })).toEqual(['live']));
  it('fresh + live:null -> live', async () => expect(await classes({ tw: 1000, yt: 1000, live: { tw: null } })).toEqual(['live']));
  it('fresh + no live key -> live', async () => expect(await classes({ tw: 1000, yt: 1000 })).toEqual(['live']));
  it('warn age + live:false -> warn', async () => expect(await classes({ tw: 75_000, yt: 1000, live: { tw: false } })).toEqual(['warn']));
  it('stale age + live:false -> stale', async () => expect(await classes({ tw: 500_000, yt: 1000, live: { tw: false } })).toEqual(['stale']));
  it('age null + live:false -> no class', async () => expect(await classes({ tw: null, yt: 1000, live: { tw: false } })).toEqual([]));
  it('yt chip is driven by live.yt', async () => {
    const s = await boot();
    s.fireEvent('status', { tw: 1000, yt: 1000, counts: {}, ringFloor: null, live: { tw: true, yt: false } });
    expect(s.getElementById('chip-yt').classList.contains('live')).toBe(false);
    expect(s.getElementById('chip-tw').classList.contains('live')).toBe(true);
  });
});
