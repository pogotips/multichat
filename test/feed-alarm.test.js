// Feed-down banner (PWA only): the pure feedAlarmText, then the real PWA script
// driven through the vm page driver. Silent by design: no vibrate, no speech.
import { describe, it, expect } from 'vitest';
import worker from '../src/worker.js';
import * as lib from '../src/lib.js';
import { driveClientScriptSession } from './helpers/vm-page-driver.mjs';

const { feedAlarmText } = lib;
const STALE = 90_000;
const env = { MULTICHAT_VIEW_SECRET: 'correct-secret' };

describe('feedAlarmText', () => {
  it("returns '' for a missing status and for null ages (never seen is not an alarm)", () => {
    expect(feedAlarmText(null, STALE)).toBe('');
    expect(feedAlarmText(undefined, STALE)).toBe('');
    expect(feedAlarmText({}, STALE)).toBe('');
    expect(feedAlarmText({ tw: null, yt: null }, STALE)).toBe('');
  });
  it('is silent just below the threshold and speaks exactly at it', () => {
    expect(feedAlarmText({ tw: 89_999, yt: 89_999 }, STALE)).toBe('');
    expect(feedAlarmText({ tw: null, yt: 90_000 }, STALE)).toBe('⚠ YouTube chat feed down · 1m');
    expect(feedAlarmText({ tw: 90_000, yt: null }, STALE)).toBe('⚠ Twitch chat feed down · 1m');
  });
  it('names Twitch only, YouTube only, or both (with the longer age)', () => {
    expect(feedAlarmText({ tw: 200_000, yt: 1000 }, STALE)).toBe('⚠ Twitch chat feed down · 3m');
    expect(feedAlarmText({ tw: 1000, yt: 125_000 }, STALE)).toBe('⚠ YouTube chat feed down · 2m');
    expect(feedAlarmText({ tw: 100_000, yt: 400_000 }, STALE)).toBe('⚠ Twitch + YouTube chat feeds down · 6m');
  });
  it('shows seconds under a minute (small threshold) and minutes from 60s up', () => {
    expect(feedAlarmText({ tw: 45_500 }, 30_000)).toBe('⚠ Twitch chat feed down · 45s');
    expect(feedAlarmText({ tw: 60_000 }, 30_000)).toBe('⚠ Twitch chat feed down · 1m');
  });
  it('ignores non-finite and non-number values', () => {
    expect(feedAlarmText({ tw: Infinity, yt: NaN }, STALE)).toBe('');
    expect(feedAlarmText({ tw: '999999', yt: undefined }, STALE)).toBe('');
    expect(feedAlarmText({ tw: NaN, yt: 100_000 }, STALE)).toBe('⚠ YouTube chat feed down · 1m');
  });
});

async function setup() {
  const res = await worker.fetch(new Request('https://x/#t=correct-secret'), env, {});
  const html = await res.text();
  const spoken = [];
  const buzzes = [];
  const synth = { speaking: false, speak(u) { spoken.push(u.text); }, cancel() {}, pause() {}, resume() {} };
  class Utter { constructor(t) { this.text = t; } }
  const s = driveClientScriptSession(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    speechSynthesis: synth, SpeechSynthesisUtterance: Utter,
    vibrate: (p) => { buzzes.push(p); return true; },
    extraGlobals: { __vite_ssr_import_0__: lib },
  });
  return { s, spoken, buzzes, alarm: s.getElementById('feedAlarm'), banner: s.getElementById('banner') };
}
const status = (over) => ({ tw: 1000, yt: 1000, ringFloor: null, ...over });

describe('feed-down banner in the real PWA script', () => {
  it('shows with the expected text when a feed is stale, and clears on a fresh status', async () => {
    const { s, alarm } = await setup();
    s.fireEvent('status', status({ yt: 120_000 }));
    expect(alarm.classList.contains('show')).toBe(true);
    expect(alarm.textContent).toBe('⚠ YouTube chat feed down · 2m');
    s.fireEvent('status', status({ yt: 2000 }));
    expect(alarm.classList.contains('show')).toBe(false);
    expect(alarm.textContent).toBe('');
  });

  it('stays hidden below the threshold', async () => {
    const { s, alarm } = await setup();
    s.fireEvent('status', status({ tw: 89_999, yt: null }));
    expect(alarm.classList.contains('show')).toBe(false);
  });

  it('is hidden while the disconnect banner shows, and returns only with a new status frame', async () => {
    const { s, alarm, banner } = await setup();
    s.fireEvent('status', status({ tw: 100_000 }));
    expect(alarm.classList.contains('show')).toBe(true);
    expect(s.fireError()).toBe(true); // real onerror -> scheduleReconnect -> showBanner
    expect(banner.classList.contains('show')).toBe(true);
    expect(alarm.classList.contains('show')).toBe(false);
    expect(alarm.textContent).toBe('');
    // A late status frame while the banner is up must not re-show the alarm.
    s.fireEvent('status', status({ tw: 100_000 }));
    expect(alarm.classList.contains('show')).toBe(false);
    // Banner gone (stream reopened), but no status yet: still hidden.
    banner.classList.remove('show');
    expect(alarm.classList.contains('show')).toBe(false);
    s.fireEvent('status', status({ tw: 100_000 }));
    expect(alarm.classList.contains('show')).toBe(true);
    expect(alarm.textContent).toBe('⚠ Twitch chat feed down · 1m');
  });

  it('never vibrates or speaks', async () => {
    const { s, spoken, buzzes } = await setup();
    s.fireEvent('status', status({ tw: 100_000, yt: 300_000 }));
    s.fireEvent('status', status());
    expect(buzzes).toEqual([]);
    expect(spoken).toEqual([]);
  });
});
