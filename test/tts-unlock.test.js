// iOS speech unlock in the real PWA script (vm page driver). The page holds all
// speech until the first tap on the page: that tap runs one speak() call inside
// the gesture (a held line, or a silent volume-0 warm-up) so iOS makes sound.
import { describe, it, expect, afterEach, vi } from 'vitest';
import worker from '../src/worker.js';
import * as lib from '../src/lib.js';
import { TTS_MODE_KEY, TTS_MUTE_KEY } from '../src/lib.js';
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

// Boots LOCKED unless the caller passes speechLocked: false.
async function setup(extra = {}) {
  const synth = fakeSynth();
  const s = driveClientScriptSession(await pwaScript(), {
    speechSynthesis: synth, SpeechSynthesisUtterance: FakeUtterance,
    extraGlobals: { __vite_ssr_import_0__: lib }, speechLocked: true, ...extra,
  });
  return {
    synth, s,
    texts: () => synth.spoken.map((u) => u.text),
    hint: () => s.getElementById('tts-unlock'),
  };
}

// The spoken line names the sender, so tests tell lines apart by user name.
const goldRow = (id, user = 'Baller', over = {}) => ({ id, platform: 'tw', user, login: user.toLowerCase(), kind: 'cheer', amount: '500 bits', text: 'yo', twId: 'g' + id, ts: Date.now(), ...over });

afterEach(() => { vi.useRealTimers(); });

describe('speech unlock', () => {
  it('booted locked: a gold alert is not spoken and the hint is visible', async () => {
    const { synth, s, hint } = await setup();
    s.fire(goldRow(1));
    expect(synth.spoken).toHaveLength(0);
    expect(hint().style.display).toBe('block');
  });

  it('a document click hides the hint and speaks the held gold line inside the click dispatch', async () => {
    const { synth, s, texts, hint } = await setup();
    s.fire(goldRow(1, 'Heldy'));
    expect(synth.spoken).toHaveLength(0);
    s.clickDocument(null); // synchronous: nothing awaited before the assertions
    expect(hint().style.display).toBe('none');
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain('Heldy');
  });

  it('a click with an empty queue makes one silent warm-up; a later gold alert speaks with no further click', async () => {
    const { synth, s, texts } = await setup();
    s.clickDocument(null);
    expect(synth.spoken).toHaveLength(1);
    expect(synth.spoken[0].text).toBe('');
    expect(synth.spoken[0].volume).toBe(0);
    synth.spoken[0].onend();
    s.fire(goldRow(1, 'Afterwarm'));
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toContain('Afterwarm');
  });

  it('a warm-up that never ends is cancelled after 1500 ms and a line queued meanwhile is spoken', async () => {
    const { synth, s, texts } = await setup();
    s.clickDocument(null);
    s.fire(goldRow(1, 'Queuedmeanwhile'));
    expect(texts()).toHaveLength(1); // still behind the warm-up
    expect(s.timerLog.some((t) => t.ms === 1500)).toBe(true);
    expect(synth.cancels).toBe(0);
    s.runTimers();
    expect(synth.cancels).toBe(1);
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toContain('Queuedmeanwhile');
  });

  it('a click on the hint button speaks "speech on"', async () => {
    const { s, texts, hint } = await setup();
    s.clickDocument(hint());
    expect(texts()).toEqual(['speech on']);
  });

  it('booted locked, first tap on the mode button: gold -> all exactly one step, announced, not forced back to gold', async () => {
    const { s, texts, synth } = await setup();
    const speaker = s.getElementById('speakToggle');
    s.clickDocument(speaker); // capture phase: unlock first ...
    speaker.click(); // ... then the button's own handler, same tap
    expect(s.getStored(TTS_MODE_KEY)).toBe('all');
    expect(texts()).toContain('read all chat on');
    expect(texts()[texts().length - 1]).toBe('read all chat on');
    expect(synth.spoken.filter((u) => u.text === 'read all chat on')).toHaveLength(1);
  });

  it('booted locked with a held gold line, first tap on the mode button: line is spoken, mode moves one step, not stopped or forced to gold', async () => {
    const { s, texts, synth } = await setup();
    s.fire(goldRow(1, 'Heldy'));
    const speaker = s.getElementById('speakToggle');
    s.clickDocument(speaker);
    speaker.click();
    expect(s.getStored(TTS_MODE_KEY)).toBe('all');
    expect(texts()[0]).toContain('Heldy');
    expect(synth.cancels).toBe(0);
  });

  it('a held gold item older than 120 s is dropped at unlock; a fresh one is kept', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));
    const { s, texts } = await setup();
    s.fire(goldRow(1, 'Stalesy'));
    vi.setSystemTime(new Date('2026-12-18T12:02:01Z'));
    s.fire(goldRow(2, 'Freshy'));
    s.clickDocument(null);
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain('Freshy');
  });

  it('muted: hint hidden while locked; a click unlocks and only the volume-0 warm-up is spoken', async () => {
    const { synth, s, hint } = await setup({ localStorage: { [TTS_MUTE_KEY]: '1' } });
    expect(hint().style.display).toBe('none');
    s.fire(goldRow(1, 'Mutedy'));
    s.clickDocument(null);
    expect(synth.spoken).toHaveLength(1);
    expect(synth.spoken[0].text).toBe('');
    expect(synth.spoken[0].volume).toBe(0);
  });

  it('Android user agent: unlock with an empty queue makes no warm-up utterance', async () => {
    const { synth, s, hint } = await setup({ userAgent: ANDROID_UA });
    s.clickDocument(null);
    expect(synth.spoken).toHaveLength(0);
    expect(hint().style.display).toBe('none');
  });

  it('the default driver boot is unlocked and leaves the fake synth untouched', async () => {
    const { synth, s, texts } = await setup({ speechLocked: false });
    expect(synth.spoken).toHaveLength(0);
    s.fire(goldRow(1, 'Notap'));
    expect(texts()[0]).toContain('Notap');
  });
});
