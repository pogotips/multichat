// Phone TTS Android fixes in the real PWA script (vm page driver): no
// pause/resume keepalive on Android, and a per-line stall timer that skips a
// line whose end event never arrives.
import { describe, it, expect } from 'vitest';
import worker from '../src/worker.js';
import * as lib from '../src/lib.js';
import { TTS_STALL_BASE_MS, TTS_STALL_PER_CHAR_MS, TTS_STALL_MAX_MS, ttsStallMs } from '../src/lib.js';
import { driveClientScriptSession } from './helpers/vm-page-driver.mjs';

const env = { MULTICHAT_VIEW_SECRET: 'correct-secret' };
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36';

async function pwaScript() {
  const res = await worker.fetch(new Request('https://x/#t=correct-secret'), env, {});
  return (await res.text()).match(/<script>([\s\S]*?)<\/script>/)[1];
}

function fakeSynth() {
  const s = {
    spoken: [], cancels: 0, speaking: false,
    speak(u) { s.spoken.push(u); s.speaking = true; },
    cancel() { s.cancels++; s.speaking = false; },
    pause() {}, resume() {},
  };
  return s;
}
class FakeUtterance { constructor(text) { this.text = text; } }

async function setup(extra = {}) {
  const synth = fakeSynth();
  const s = driveClientScriptSession(await pwaScript(), {
    speechSynthesis: synth, SpeechSynthesisUtterance: FakeUtterance,
    extraGlobals: { __vite_ssr_import_0__: lib }, ...extra,
  });
  return { synth, s, texts: () => synth.spoken.map((u) => u.text) };
}

const goldRow = (id, text) => ({ id, platform: 'tw', user: 'Baller', login: 'baller', kind: 'cheer', amount: text + ' bits', text, twId: 'g' + id, ts: Date.now() });
const fire = (s, row) => s.fire(row);

describe('ttsStallMs', () => {
  it('empty or non-string text gives the base allowance', () => {
    expect(ttsStallMs('')).toBe(TTS_STALL_BASE_MS);
    expect(ttsStallMs(undefined)).toBe(TTS_STALL_BASE_MS);
    expect(ttsStallMs(42)).toBe(TTS_STALL_BASE_MS);
  });
  it('scales per character', () => {
    expect(ttsStallMs('x'.repeat(100))).toBe(TTS_STALL_BASE_MS + 100 * TTS_STALL_PER_CHAR_MS);
  });
  it('is capped', () => {
    expect(ttsStallMs('x'.repeat(100000))).toBe(TTS_STALL_MAX_MS);
  });
});

describe('keepalive on Android', () => {
  it('registers no 10s keepalive interval on an Android user agent', async () => {
    const { s } = await setup({ userAgent: ANDROID_UA });
    expect(s.runIntervals(10_000)).toBe(0);
  });
  it('still registers it on a default user agent', async () => {
    const { s } = await setup();
    expect(s.runIntervals(10_000)).toBeGreaterThan(0);
  });
});

describe('stall timer', () => {
  it('a line with no end event is skipped and the next line is spoken', async () => {
    const { synth, s, texts } = await setup();
    fire(s, goldRow(1, '111'));
    fire(s, goldRow(2, '222'));
    expect(texts().length).toBe(1);
    expect(s.runTimers()).toBeGreaterThan(0);
    expect(synth.cancels).toBe(1);
    expect(texts().length).toBe(2);
    expect(texts()[1]).toContain('222');
  });

  it('a stale stall timer after a normal end does not cancel or skip', async () => {
    const { synth, s, texts } = await setup();
    fire(s, goldRow(1, '111'));
    fire(s, goldRow(2, '222'));
    synth.spoken[0].onend();
    expect(texts().length).toBe(2);
    expect(synth.spoken[1].onend).toBeTypeOf('function');
    const cancelsBefore = synth.cancels;
    // Fire the first line's (stale, already cleared) stall timer directly.
    const stale = s.timerLog.find((t) => t.ms === ttsStallMs(synth.spoken[0].text));
    expect(stale).toBeDefined();
    stale.fn();
    expect(synth.cancels).toBe(cancelsBefore);
    expect(texts().length).toBe(2);
  });

  it('a late onend or onerror from the stalled line is ignored', async () => {
    const { synth, s, texts } = await setup();
    fire(s, goldRow(1, '111'));
    fire(s, goldRow(2, '222'));
    const first = synth.spoken[0];
    s.runTimers();
    expect(texts().length).toBe(2);
    expect(synth.cancels).toBe(1);
    first.onend();
    first.onerror();
    expect(texts().length).toBe(2);
    expect(synth.cancels).toBe(1);
  });

  it('onerror then onend on one utterance advances the queue exactly once', async () => {
    const { synth, s, texts } = await setup();
    fire(s, goldRow(1, '111'));
    fire(s, goldRow(2, '222'));
    fire(s, goldRow(3, '333'));
    const first = synth.spoken[0];
    first.onerror();
    first.onend();
    expect(texts().length).toBe(2);
    synth.spoken[1].onend();
    expect(texts().length).toBe(3);
  });
});
