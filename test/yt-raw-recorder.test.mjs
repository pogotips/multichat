// Pure parts of tools/yt-raw-recorder.mjs only — the fetch/fs loop is
// exercised by the manual smoke run documented in docs/ARCHITECTURE.md.
import { describe, it, expect } from 'vitest';
import {
  parseTarget, liveUrlFor, parseLivePage, extractInitialData, nextContinuation,
  nonChatActionTypes, formatResponseLine, formatPageLine, backoffMs,
  formatHeartbeat, createByteBudget, BACKOFF_MAX_MS,
} from '../tools/yt-raw-recorder.mjs';

const CHANNEL = `UC${'a'.repeat(22)}`;

function livePage(extra = '') {
  return `<link rel="canonical" href="https://www.youtube.com/watch?v=abcDEF12345">
    'INNERTUBE_API_KEY': 'key-1' "clientVersion":"2.20260101.00.00" "continuation":"tok-first" "continuation":"tok-second" ${extra}`;
}

describe('parseTarget / liveUrlFor', () => {
  it('detects channel ids, handles with or without @, and rejects junk', () => {
    expect(parseTarget(CHANNEL)).toEqual({ channelId: CHANNEL });
    expect(parseTarget('@example')).toEqual({ handle: 'example' });
    expect(parseTarget('example')).toEqual({ handle: 'example' });
    expect(parseTarget('')).toBeNull();
    expect(parseTarget('bad/handle?x')).toBeNull();
  });
  it('builds the live url per target kind', () => {
    expect(liveUrlFor({ channelId: CHANNEL })).toBe(`https://www.youtube.com/channel/${CHANNEL}/live`);
    expect(liveUrlFor({ handle: 'example' })).toBe('https://www.youtube.com/@example/live');
    expect(liveUrlFor({ videoId: 'abcDEF12345' })).toBe('https://www.youtube.com/watch?v=abcDEF12345');
  });
});

describe('parseLivePage', () => {
  it('extracts id, key, version and the FIRST continuation (poller-library parity)', () => {
    expect(parseLivePage(livePage())).toEqual({
      ok: true, videoId: 'abcDEF12345', apiKey: 'key-1', clientVersion: '2.20260101.00.00', continuation: 'tok-first',
    });
  });
  it('reports why a page is not a live chat', () => {
    expect(parseLivePage('<html>interstitial</html>')).toEqual({ ok: false, reason: 'not_found' });
    expect(parseLivePage(livePage().replace('abcDEF12345', '../../etc/x'))).toEqual({ ok: false, reason: 'not_found' });
    expect(parseLivePage(livePage(`"isReplay":true`))).toMatchObject({ ok: false, reason: 'replay', videoId: 'abcDEF12345' });
    const noKey = livePage().replace(/'INNERTUBE_API_KEY': 'key-1'/, '');
    expect(parseLivePage(noKey)).toMatchObject({ ok: false, reason: 'no_api_key' });
    const noCont = livePage().replace(/"continuation":"[^"]+"/g, '');
    expect(parseLivePage(noCont)).toMatchObject({ ok: false, reason: 'no_continuation' });
  });
});

describe('extractInitialData', () => {
  it('parses the object even when strings contain braces, quotes and ;</script>', () => {
    const data = { a: '}{";</script>', b: { c: [1, 2] } };
    const html = `<script>var ytInitialData = ${JSON.stringify(data)};</script><script>x={}</script>`;
    expect(extractInitialData(html)).toEqual(data);
    const html2 = `<script>window["ytInitialData"] = ${JSON.stringify(data)};</script>`;
    expect(extractInitialData(html2)).toEqual(data);
  });
  it('returns null when absent, truncated or unparsable', () => {
    expect(extractInitialData('<html></html>')).toBeNull();
    expect(extractInitialData('var ytInitialData = {"a":')).toBeNull();
    expect(extractInitialData('var ytInitialData = {not json};')).toBeNull();
  });
});

describe('nextContinuation', () => {
  const wrap = (c) => ({ continuationContents: { liveChatContinuation: { continuations: [c] } } });
  it('reads invalidation and timed tokens, null when the stream is over', () => {
    expect(nextContinuation(wrap({ invalidationContinuationData: { continuation: 'i' } }))).toBe('i');
    expect(nextContinuation(wrap({ timedContinuationData: { continuation: 't' } }))).toBe('t');
    expect(nextContinuation(wrap({}))).toBeNull();
    expect(nextContinuation({})).toBeNull();
    expect(nextContinuation(null)).toBeNull();
  });
});

describe('nonChatActionTypes', () => {
  const resp = (actions, frameworkUpdates) => ({ continuationContents: { liveChatContinuation: { actions } }, frameworkUpdates });
  it('excludes chat rows and clickTrackingParams, names everything else', () => {
    expect(nonChatActionTypes(resp([
      { addChatItemAction: {}, clickTrackingParams: 'x' },
      { markChatItemAsDeletedAction: {} },
      { markChatItemAsDeletedAction: {} },
    ]))).toEqual(['markChatItemAsDeletedAction']);
  });
  it('expands a banner command to its content renderer', () => {
    const banner = { addBannerToLiveChatCommand: { bannerRenderer: { liveChatBannerRenderer: { contents: { liveChatBannerRedirectRenderer: {} } } } } };
    expect(nonChatActionTypes(resp([banner])).sort())
      .toEqual(['addBannerToLiveChatCommand', 'banner:liveChatBannerRedirectRenderer']);
  });
  it('names frameworkUpdates payload keys and survives malformed input', () => {
    const fw = { entityBatchUpdate: { mutations: [{ payload: { emojiFountainDataEntity: {} } }, {}] } };
    expect(nonChatActionTypes(resp([], fw))).toEqual(['framework:emojiFountainDataEntity']);
    expect(nonChatActionTypes(resp(undefined))).toEqual([]);
    expect(nonChatActionTypes(resp([null, 5]))).toEqual([]);
    expect(nonChatActionTypes(undefined)).toEqual([]);
  });
});

describe('line formatting', () => {
  it('response line is {receivedAt, raw} with raw untouched, newline-terminated', () => {
    const raw = { x: [1, { y: 'z' }], unicode: '\u{1F600}' };
    const line = formatResponseLine(Date.UTC(2026, 9, 6, 12, 0, 0), raw);
    expect(line.endsWith('\n')).toBe(true);
    expect(line.indexOf('\n')).toBe(line.length - 1);
    expect(JSON.parse(line)).toEqual({ receivedAt: '2026-10-06T12:00:00.000Z', raw });
  });
  it('page line stores parsed ytInitialData, falling back to raw html', () => {
    const ok = JSON.parse(formatPageLine(0, { source: 'live_chat', videoId: 'v', html: 'var ytInitialData = {"k":1};' }));
    expect(ok.page).toEqual({ source: 'live_chat', videoId: 'v', ytInitialData: { k: 1 } });
    const fallback = JSON.parse(formatPageLine(0, { source: 'live', videoId: 'v', html: '<html>nope</html>' }));
    expect(fallback.page).toEqual({ source: 'live', videoId: 'v', html: '<html>nope</html>' });
  });
});

describe('backoffMs', () => {
  it('doubles from 1s and caps at 60s', () => {
    expect([1, 2, 3, 4].map(backoffMs)).toEqual([1000, 2000, 4000, 8000]);
    expect(backoffMs(7)).toBe(BACKOFF_MAX_MS);
    expect(backoffMs(500)).toBe(BACKOFF_MAX_MS);
  });
});

describe('formatHeartbeat', () => {
  it('prints id, counts and sorted action types; dashes when none', () => {
    expect(formatHeartbeat({ videoId: 'v1', responses: 3, bytes: 99, actionTypes: new Set(['b', 'a']) }))
      .toBe('[yt-raw] v1 responses=3 bytes=99 nonChatActionTypes=a,b');
    expect(formatHeartbeat({ videoId: null, responses: 0, bytes: 0, actionTypes: new Set() }))
      .toBe('[yt-raw] waiting-for-live responses=0 bytes=0 nonChatActionTypes=-');
  });
});

describe('createByteBudget', () => {
  it('refuses a write that would pass the cap, allows one landing exactly on it', () => {
    const b = createByteBudget(90, 100);
    expect(b.wouldExceed(10)).toBe(false);
    expect(b.wouldExceed(11)).toBe(true);
    b.add(10);
    expect(b.bytes).toBe(100);
    expect(b.wouldExceed(1)).toBe(true);
  });
  it('starts from the existing file size so reconnects share one cap', () => {
    expect(createByteBudget(100, 100).wouldExceed(1)).toBe(true);
  });
});
