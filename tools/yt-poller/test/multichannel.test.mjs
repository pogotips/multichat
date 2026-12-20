// Multi-channel discovery (YT_CHANNEL_ID as a comma-separated list): list
// parsing, four-way phase classification, channel ranking, the error-isolated
// discovery walk, the probe-path switch decision, and the poller.mjs wiring
// (source-pinned — poller.mjs is not import-safe in a test process). Channel
// and video ids are placeholders only (brand gate: no real ids in the repo).
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  parseChannelList, selectChannel, walkChannels, chooseAttach, decideChannelSwitch, formatDiscoveryLog,
  probeCurrentLive, LIVENESS_RANK, classifyProbeMiss,
} from '../rediscovery.mjs';
import { classifyPhase, fetchYtVideoState } from '../yt-counts.mjs';

const A = 'UCaaaaaaaaaaaaaaaaaaaaaa';
const B = 'UCbbbbbbbbbbbbbbbbbbbbbb';
const C = 'UCcccccccccccccccccccccc';

describe('parseChannelList', () => {
  it('single value keeps today\'s behavior (one-element list)', () => {
    expect(parseChannelList(A)).toEqual([A]);
  });
  it('trims, drops empties, dedupes, keeps list order', () => {
    expect(parseChannelList(` ${B} ,, ${A},${B}, `)).toEqual([B, A]);
  });
  it('empty / only commas / undefined yield an empty list (startup then exits)', () => {
    expect(parseChannelList('')).toEqual([]);
    expect(parseChannelList(' , ,')).toEqual([]);
    expect(parseChannelList(undefined)).toEqual([]);
  });
});

describe('classifyPhase', () => {
  it('live = actualStartTime present and actualEndTime absent', () => {
    expect(classifyPhase({ actualStartTime: 't0' })).toBe('live');
    expect(classifyPhase({ actualStartTime: 't0', scheduledStartTime: 't' })).toBe('live');
  });
  it('upcoming = scheduled, no actual start, no end', () => {
    expect(classifyPhase({ scheduledStartTime: 't' })).toBe('upcoming');
  });
  it('ended = actualEndTime present, even with an actualStartTime (never read as live)', () => {
    expect(classifyPhase({ actualStartTime: 't0', actualEndTime: 't1' })).toBe('ended');
    expect(classifyPhase({ scheduledStartTime: 't', actualEndTime: 't1' })).toBe('ended');
  });
  it('a details object naming neither start, schedule nor end, or no details at all, is unknown', () => {
    expect(classifyPhase({})).toBe('unknown');
    expect(classifyPhase(undefined)).toBe('unknown');
  });
});

describe('fetchYtVideoState phase', () => {
  const ok = (lsd) => async () => ({ ok: true, status: 200, json: async () => ({ items: [{ liveStreamingDetails: lsd }] }) });
  it.each([
    [{ actualStartTime: 't0' }, 'live', 'live'],
    [{ scheduledStartTime: 't' }, 'upcoming', 'not_live'],
    [{ actualStartTime: 't0', actualEndTime: 't1' }, 'ended', 'not_live'],
  ])('%j -> phase %s, state %s (state contract unchanged)', async (lsd, phase, state) => {
    const r = await fetchYtVideoState('v1', 'k', { fetchImpl: ok(lsd) });
    expect(r.liveness.phase).toBe(phase);
    expect(r.liveness.state).toBe(state);
  });
  it('no key / failed lookup is phase unknown', async () => {
    expect((await fetchYtVideoState('v1', '')).liveness.phase).toBe('unknown');
    const boom = async () => { throw new Error('net'); };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await fetchYtVideoState('v1', 'k', { fetchImpl: boom })).liveness.phase).toBe('unknown');
    vi.restoreAllMocks();
  });
});

describe('selectChannel', () => {
  const c = (channelId, videoId, liveness) => ({ channelId, videoId, liveness });
  it('ranks live > upcoming > unknown > ended', () => {
    expect(LIVENESS_RANK.live).toBeGreaterThan(LIVENESS_RANK.upcoming);
    expect(LIVENESS_RANK.upcoming).toBeGreaterThan(LIVENESS_RANK.unknown);
    expect(LIVENESS_RANK.unknown).toBeGreaterThan(LIVENESS_RANK.ended);
    expect(selectChannel([c(A, 'v1', 'ended'), c(B, 'v2', 'unknown'), c(C, 'v3', 'upcoming')]).channelId).toBe(C);
    expect(selectChannel([c(A, 'v1', 'upcoming'), c(B, 'v2', 'live')]).channelId).toBe(B);
  });
  it('ended loses to upcoming and to unknown', () => {
    expect(selectChannel([c(A, 'v1', 'ended'), c(B, 'v2', 'upcoming')]).channelId).toBe(B);
    expect(selectChannel([c(A, 'v1', 'ended'), c(B, 'v2', 'unknown')]).channelId).toBe(B);
  });
  it('list order breaks ties within a rank', () => {
    expect(selectChannel([c(A, 'v1', 'upcoming'), c(B, 'v2', 'upcoming')]).channelId).toBe(A);
    expect(selectChannel([c(B, 'v2', 'unknown'), c(A, 'v1', 'unknown')]).channelId).toBe(B);
  });
  it('null when no candidate has a video (empty and all-null)', () => {
    expect(selectChannel([])).toBeNull();
    expect(selectChannel([c(A, null, 'unknown'), c(B, null, 'live')])).toBeNull();
  });
  it('a candidate without a video never wins even if marked live', () => {
    expect(selectChannel([c(A, null, 'live'), c(B, 'v2', 'ended')]).channelId).toBe(B);
  });
  it('multiple_live: first live in list order wins and the flag is set', () => {
    const r = selectChannel([c(A, 'v1', 'live'), c(B, 'v2', 'live')]);
    expect(r.channelId).toBe(A);
    expect(r.multipleLive).toBe(true);
    expect(selectChannel([c(A, 'v1', 'live'), c(B, 'v2', 'upcoming')]).multipleLive).toBe(false);
  });
});

describe('walkChannels (error isolation, always the full list)', () => {
  it('a throwing probe degrades only that channel; others still resolve', async () => {
    const warn = vi.fn();
    const probe = async (id) => { if (id === A) throw new Error('boom'); return { videoId: `v-${id}` }; };
    const fetchState = async () => ({ liveness: { phase: 'live' } });
    const out = await walkChannels([A, B], { probe, fetchState, apiKey: 'k', onWarn: warn });
    expect(out).toEqual([
      { channelId: A, videoId: null, liveness: 'unknown', probe: 'threw', detail: 'boom' },
      { channelId: B, videoId: `v-${B}`, liveness: 'live' },
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
  it('a throwing liveness lookup leaves the hit as unknown, not dropped', async () => {
    const out = await walkChannels([A], {
      probe: async () => ({ videoId: 'v1' }),
      fetchState: async () => { throw new Error('quota'); },
      apiKey: 'k',
    });
    expect(out).toEqual([{ channelId: A, videoId: 'v1', liveness: 'unknown' }]);
  });
  it('no api key = every hit unknown and fetchState never called', async () => {
    const fetchState = vi.fn();
    const out = await walkChannels([A, B], { probe: async (id) => ({ videoId: `v-${id}` }), fetchState, apiKey: undefined });
    expect(fetchState).not.toHaveBeenCalled();
    expect(out.map((x) => x.liveness)).toEqual(['unknown', 'unknown']);
    expect(chooseAttach(out).chosen.channelId).toBe(A); // list order
  });
  it('a not-live probe result is videoId null / unknown with no probe fields', async () => {
    const out = await walkChannels([A, B], {
      probe: async (id) => (id === A
        ? { videoId: null, reason: 'error_event', detail: 'Live Stream was not found' }
        : { videoId: null, reason: 'empty_live_id' }),
      fetchState: vi.fn(), apiKey: 'k',
    });
    expect(out).toEqual([
      { channelId: A, videoId: null, liveness: 'unknown' },
      { channelId: B, videoId: null, liveness: 'unknown' },
    ]);
  });
  it('an error_event with no detail is a failed probe: carries probe, no detail key', async () => {
    const out = await walkChannels([A], { probe: async () => ({ videoId: null, reason: 'error_event' }), fetchState: vi.fn(), apiKey: 'k' });
    expect(out).toEqual([{ channelId: A, videoId: null, liveness: 'unknown', probe: 'error_event' }]);
    expect('detail' in out[0]).toBe(false);
  });
  it('a header-overflow probe result carries probe and detail', async () => {
    const out = await walkChannels([A], {
      probe: async () => ({ videoId: null, reason: 'error_event', detail: 'Parse Error: Header overflow' }),
      fetchState: vi.fn(), apiKey: 'k',
    });
    expect(out).toEqual([{ channelId: A, videoId: null, liveness: 'unknown', probe: 'error_event', detail: 'Parse Error: Header overflow' }]);
  });
  it('a throwing probe detail is sliced to 160 chars', async () => {
    const out = await walkChannels([A], { probe: async () => { throw new Error('x'.repeat(400)); }, fetchState: vi.fn(), apiKey: 'k' });
    expect(out[0].probe).toBe('threw');
    expect(out[0].detail).toHaveLength(160);
  });
  it('a reason-less miss is probe "unknown" and reports probe_failed, not none_live', async () => {
    const out = await walkChannels([A], { probe: async () => ({ videoId: null }), fetchState: vi.fn(), apiKey: 'k' });
    expect(out[0].probe).toBe('unknown');
    expect(chooseAttach(out)).toEqual({ chosen: null, reason: 'probe_failed' });
    expect(decideChannelSwitch({ current: out[0], candidates: out }))
      .toEqual({ action: 'stay', reason: 'probe_failed', chosen: null });
  });
  it('a returned (non-throw) probe detail is capped at 160 chars', async () => {
    const out = await walkChannels([A], {
      probe: async () => ({ videoId: null, reason: 'error_event', detail: 'x'.repeat(400) }),
      fetchState: vi.fn(), apiKey: 'k',
    });
    expect(out[0].probe).toBe('error_event');
    expect(out[0].detail).toHaveLength(160);
  });
  it('a non-string truthy detail does not throw and becomes a string of at most 160 chars', async () => {
    for (const detail of [12345, { message: 'y'.repeat(400), toString() { return this.message; } }]) {
      const out = await walkChannels([A], {
        probe: async () => ({ videoId: null, reason: 'error_event', detail }),
        fetchState: vi.fn(), apiKey: 'k',
      });
      expect(typeof out[0].detail).toBe('string');
      expect(out[0].detail.length).toBeLessThanOrEqual(160);
    }
  });
});

describe('classifyProbeMiss', () => {
  it.each([
    [null, 'not_live'],
    [undefined, 'not_live'],
    [{ videoId: null, reason: 'empty_live_id' }, 'not_live'],
    [{ videoId: null, reason: 'error_event', detail: 'Live Stream was not found' }, 'not_live'],
    [{ videoId: null, reason: 'start_rejected', detail: 'Live Stream was not found' }, 'not_live'],
    [{ videoId: null, reason: 'error_event', detail: 'abc123 is finished live' }, 'not_live'],
    [{ videoId: null, reason: 'error_event', detail: 'Parse Error: Header overflow' }, 'probe_failed'],
    [{ videoId: null, reason: 'timeout' }, 'probe_failed'],
    [{ videoId: null, reason: 'error_event' }, 'probe_failed'],
    [{ videoId: null, reason: 'error_event', detail: 'API Key was not found' }, 'probe_failed'],
    [{ videoId: null, reason: 'timeout', detail: 'Live Stream was not found' }, 'probe_failed'],
  ])('%j -> %s', (r, expected) => {
    expect(classifyProbeMiss(r)).toBe(expected);
  });
});

describe('chooseAttach', () => {
  it('none_live when nobody has a video', () => {
    expect(chooseAttach([{ channelId: A, videoId: null, liveness: 'unknown' }])).toEqual({ chosen: null, reason: 'none_live' });
  });
  it('probe_failed when nobody has a video and a candidate carries probe', () => {
    expect(chooseAttach([
      { channelId: A, videoId: null, liveness: 'unknown' },
      { channelId: B, videoId: null, liveness: 'unknown', probe: 'error_event', detail: 'Parse Error: Header overflow' },
    ])).toEqual({ chosen: null, reason: 'probe_failed' });
  });
  it('still picks the live channel when another channel failed', () => {
    const r = chooseAttach([
      { channelId: A, videoId: null, liveness: 'unknown', probe: 'timeout' },
      { channelId: B, videoId: 'v2', liveness: 'live' },
    ]);
    expect(r.reason).toBe('ranked');
    expect(r.chosen.channelId).toBe(B);
  });
  it('multiple_live reason when two are live', () => {
    const r = chooseAttach([{ channelId: A, videoId: 'v1', liveness: 'live' }, { channelId: B, videoId: 'v2', liveness: 'live' }]);
    expect(r.reason).toBe('multiple_live');
    expect(r.chosen.channelId).toBe(A);
  });
  it('ranked otherwise', () => {
    expect(chooseAttach([{ channelId: A, videoId: 'v1', liveness: 'upcoming' }]).reason).toBe('ranked');
  });
});

describe('decideChannelSwitch (attached to a not_live video)', () => {
  const cur = (liveness) => ({ channelId: A, videoId: 'vA', liveness });
  const other = (channelId, liveness, videoId = `v-${channelId}`) => ({ channelId, videoId, liveness });
  it('no chosen: probe_failed when a candidate carries probe, else none_live (stays either way)', () => {
    // a held candidate normally has a videoId; use one without to reach the no-chosen branch
    const current = { channelId: A, videoId: null, liveness: 'unknown' };
    const failed = { channelId: B, videoId: null, liveness: 'unknown', probe: 'threw', detail: 'boom' };
    expect(decideChannelSwitch({ current, candidates: [current, failed] }))
      .toEqual({ action: 'stay', reason: 'probe_failed', chosen: null });
    const clean = { channelId: B, videoId: null, liveness: 'unknown' };
    expect(decideChannelSwitch({ current, candidates: [current, clean] }))
      .toEqual({ action: 'stay', reason: 'none_live', chosen: null });
  });
  it('live elsewhere beats a held upcoming / ended video', () => {
    for (const held of ['upcoming', 'ended']) {
      const current = cur(held);
      const d = decideChannelSwitch({ current, candidates: [current, other(B, 'live')] });
      expect(d).toMatchObject({ action: 'switch', reason: 'higher_rank' });
      expect(d.chosen.channelId).toBe(B);
    }
  });
  it('upcoming elsewhere beats a held ended video, not a held upcoming one', () => {
    const ended = cur('ended');
    expect(decideChannelSwitch({ current: ended, candidates: [ended, other(B, 'upcoming')] }).action).toBe('switch');
    const up = cur('upcoming');
    expect(decideChannelSwitch({ current: up, candidates: [up, other(B, 'upcoming')] })).toMatchObject({ action: 'stay', reason: 'current_best' });
  });
  it('an equal-rank candidate ahead of the current one in list order never switches', () => {
    const current = cur('upcoming');
    const d = decideChannelSwitch({ current, candidates: [other(B, 'upcoming'), current] });
    expect(d).toMatchObject({ action: 'stay', reason: 'no_better' });
  });
  it('an unknown elsewhere never triggers a switch', () => {
    const ended = cur('ended');
    expect(decideChannelSwitch({ current: ended, candidates: [ended, other(B, 'unknown')] })).toMatchObject({ action: 'stay', reason: 'no_better' });
  });
  it('two live at once never switches and reports multiple_live', () => {
    const current = cur('upcoming');
    const d = decideChannelSwitch({ current, candidates: [current, other(B, 'live'), other(C, 'live')] });
    expect(d).toMatchObject({ action: 'stay', reason: 'multiple_live' });
  });
  it('nothing else has a video: stay on the current one', () => {
    const current = cur('ended');
    expect(decideChannelSwitch({ current, candidates: [current, other(B, 'unknown', null)] })).toMatchObject({ action: 'stay', reason: 'current_best' });
  });
});

// Handoff scenario end to end with a fake LiveChat: A's stream ends (its
// /live page now errors), B is live — the probe walk must pick B.
class FakeLiveChat extends EventEmitter {
  static byChannel = {};
  constructor({ channelId }) { super(); this.channelId = channelId; }
  async start() {
    const liveId = FakeLiveChat.byChannel[this.channelId];
    queueMicrotask(() => (liveId ? this.emit('start', liveId) : this.emit('error', new Error('Live Stream was not found'))));
    return true;
  }
  stop() {}
}

describe('probe switch path (fake LiveChat + fake videos.list)', () => {
  const states = { vB: { actualStartTime: 't0' }, vA: { actualStartTime: 't0', actualEndTime: 't1' } };
  const fetchState = (videoId, apiKey) => fetchYtVideoState(videoId, apiKey, {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ items: [{ liveStreamingDetails: states[videoId] }] }) }),
  });
  const probe = (channelId) => probeCurrentLive(FakeLiveChat, channelId, { timeoutMs: 200 });

  it('A ended, B live -> switch to B and the yt_discovery line lists both candidates', async () => {
    FakeLiveChat.byChannel = { [A]: null, [B]: 'vB' };
    const others = await walkChannels([B], { probe, fetchState, apiKey: 'k' });
    const current = { channelId: A, videoId: 'vA', liveness: 'ended' };
    const candidates = [current, ...others];
    const d = decideChannelSwitch({ current, candidates });
    expect(d.action).toBe('switch');
    const line = JSON.parse(formatDiscoveryLog({ candidates, chosen: { channelId: d.chosen.channelId, videoId: d.chosen.videoId }, reason: 'probe_switch' }));
    expect(line.ev).toBe('yt_discovery');
    expect(line.candidates.map((x) => x.channelId)).toEqual([A, B]);
    expect(line.chosen).toEqual({ channelId: B, videoId: 'vB' });
  });
  it('A ended, B offline -> stay', async () => {
    FakeLiveChat.byChannel = { [A]: null, [B]: null };
    const others = await walkChannels([B], { probe, fetchState, apiKey: 'k' });
    const current = { channelId: A, videoId: 'vA', liveness: 'ended' };
    expect(decideChannelSwitch({ current, candidates: [current, ...others] }).action).toBe('stay');
  });
});

describe('poller.mjs wiring (source text; poller.mjs is not import-safe)', () => {
  const src = readFileSync(new URL('../poller.mjs', import.meta.url), 'utf8');
  it('parses YT_CHANNEL_ID through parseChannelList and gates startup on the parsed list', () => {
    expect(src).toContain('const YT_CHANNELS = parseChannelList(YT_CHANNEL_ID);');
    expect(src).toContain('if (YT_CHANNELS.length === 0 ||');
  });
  it('run() walks only when there is more than one channel, and attaches to the chosen channel', () => {
    const fn = src.slice(src.indexOf('async function run()'), src.indexOf('async function run()') + 1500);
    expect(fn).toContain('if (YT_CHANNELS.length > 1) {');
    expect(fn).toContain('await discoverChannel()');
    expect(fn).toContain('new LiveChat({ channelId })');
  });
  it('the walk fallback lands on list order with unknown liveness, never an empty candidate list', () => {
    const fn = src.slice(src.indexOf('async function discoverChannel'), src.indexOf('async function run()'));
    expect(fn).toContain("candidates = YT_CHANNELS.map((channelId) => ({ channelId, videoId: null, liveness: 'unknown' }));");
    expect(fn).toContain('chosen = { channelId: YT_CHANNELS[0], videoId: null };');
    expect(fn).toContain('reason = `walk_failed:');
  });
  it('session start/end carry channelId', () => {
    expect(src).toContain("ev: 'yt_session_start', videoId: liveId || null, channelId");
    expect(src).toMatch(/ev: 'yt_session_end',\n\s+videoId: endedVideoId,\n\s+channelId,/);
  });
  it('probe switch uses its own stop reason, only after the not-changed branch, guarded by generation', () => {
    expect(src).toContain("currentLiveChat?.stop('liveness probe: channel switch');");
    expect(src).toContain('} else if (YT_CHANNELS.length > 1) {\n      await maybeSwitchChannel(generationAtStart, heldVideoId);');
    expect(src).toContain("decision.action === 'switch' && generationAtStart === sessionGeneration");
  });
  it('the videoId-changed teardown string is untouched', () => {
    expect(src).toContain("currentLiveChat?.stop('liveness rediscovery: videoId changed, sustained fetched=0');");
  });
});
