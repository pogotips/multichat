// Phone tap re-read in the real PWA script (vm page driver): tapping an
// English row re-reads it aloud (no label, and nothing while the request is in flight), a second tap on a
// shown translation reads the translation, muted stays silent, a re-read is not
// an emission, and the speaker button stops it without changing the mode.
// Plus pure tests for tapSpeechBlocked and translationUtterance.
import { describe, it, expect } from 'vitest';
import worker from '../src/worker.js';
import * as lib from '../src/lib.js';
import { driveClientScriptSession } from './helpers/vm-page-driver.mjs';

const env = { MULTICHAT_VIEW_SECRET: 'correct-secret' };
const flush = () => new Promise((r) => setImmediate(r));

async function pwaScript() {
  const res = await worker.fetch(new Request('https://x/#t=correct-secret'), env, {});
  return (await res.text()).match(/<script>([\s\S]*?)<\/script>/)[1];
}

function fakeSynth() {
  const s = {
    spoken: [],
    cancels: 0,
    speaking: false,
    speak(u) { s.spoken.push(u); s.speaking = true; },
    cancel() { s.cancels++; s.speaking = false; },
    pause() {},
    resume() {},
  };
  return s;
}
class FakeUtterance { constructor(text) { this.text = text; } }

function scriptedFetch(replies) {
  const calls = [];
  const gates = [];
  const impl = (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (reply === 'hang') return new Promise((resolve) => gates.push(resolve));
    return Promise.resolve({ ok: true, json: () => Promise.resolve(reply) });
  };
  return { impl, calls, gates };
}

const chatRow = (over = {}) => ({ id: 1, platform: 'tw', user: 'Alice', login: 'alice', text: 'hello there', twId: 'tw1', ts: Date.now(), ...over });
const goldRow = (over = {}) => ({ id: 1, platform: 'tw', user: 'Baller', login: 'baller', kind: 'cheer', amount: '500 bits', text: 'yo', twId: 'g1', ts: Date.now(), ...over });

// Fires `msg`, returns helpers. `replies` scripts /translate answers.
async function setup(msg, replies, localStorage = {}) {
  const synth = fakeSynth();
  const f = scriptedFetch(replies);
  const s = driveClientScriptSession(await pwaScript(), {
    fetch: f.impl, localStorage, speechSynthesis: synth, SpeechSynthesisUtterance: FakeUtterance,
    extraGlobals: { __vite_ssr_import_0__: lib },
  });
  s.fire(msg);
  const row = s.feed.children[0];
  const target = { parentNode: row, tagName: 'SPAN', className: '', closest: (sel) => (sel === '.msg' ? row : null) };
  const feedClick = s.getElementById('feed')._listeners.click;
  return {
    s, synth, f, row,
    tap: async () => { feedClick({ target }); await flush(); },
    texts: () => synth.spoken.map((u) => u.text).filter((t) => t !== ''),
    endLine: () => synth.spoken[synth.spoken.length - 1].onend(),
    childTexts: () => row.children.map((c) => c.textContent ?? c.text ?? ''),
    speaker: s.getElementById('speakToggle'),
  };
}

describe('tap re-read: English row', () => {
  it('tap -> one fetch -> speaks the row once, no label child', async () => {
    const t = await setup(chatRow(), [{ ok: true, same: true }]);
    await t.tap();
    expect(t.f.calls).toHaveLength(1);
    expect(t.texts()).toEqual(['Alice, hello there']);
    expect(t.row.children.some((c) => c.className === 'xlate')).toBe(false);
    expect(t.childTexts().some((x) => x.includes('already English') || x.includes('translating'))).toBe(false);
  });

  it('nothing is shown while the request is in flight, nor after an English verdict', async () => {
    const t = await setup(chatRow(), ['hang']);
    await t.tap();
    expect(t.f.calls).toHaveLength(1);
    expect(t.row.children.some((c) => c.className === 'xlate')).toBe(false);
    expect(t.childTexts().some((x) => x.includes('translating'))).toBe(false);
    expect(t.texts()).toEqual([]);
    t.f.gates[0]({ ok: true, json: () => Promise.resolve({ ok: true, same: true }) });
    await flush();
    expect(t.row.children.some((c) => c.className === 'xlate')).toBe(false);
    expect(t.texts()).toEqual(['Alice, hello there']);
  });

  it('re-tap after the line ended speaks again with no extra fetch; re-tap while speaking does not stack', async () => {
    const t = await setup(chatRow(), [{ ok: true, same: true }]);
    await t.tap();
    await t.tap(); // still speaking: blocked
    expect(t.texts()).toEqual(['Alice, hello there']);
    t.endLine();
    await t.tap();
    expect(t.texts()).toEqual(['Alice, hello there', 'Alice, hello there']);
    expect(t.f.calls).toHaveLength(1);
  });

  it('muted: one fetch, zero speech, no label', async () => {
    const t = await setup(chatRow(), [{ ok: true, same: true }], { 'multichat-tts-muted': '1' });
    await t.tap();
    await t.tap();
    expect(t.f.calls).toHaveLength(1);
    expect(t.synth.spoken).toHaveLength(0);
    expect(t.row.children.some((c) => c.className === 'xlate')).toBe(false);
  });

  it('gold row: re-reads the alert line (not the body)', async () => {
    const t = await setup(goldRow(), [{ ok: true, same: true }]);
    expect(t.texts()).toHaveLength(1);
    const alert = t.texts()[0];
    t.endLine();
    await t.tap();
    expect(t.f.calls).toHaveLength(1);
    expect(t.texts()).toHaveLength(2);
    expect(t.texts()[1]).toBe(alert);
    expect(t.texts()[1]).not.toContain('yo');
  });

  it('Read-Out-Loud row: re-reads the readout line', async () => {
    const msg = { id: 1, platform: 'tw', user: 'Viewer', login: 'viewer', text: 'read this', readAloud: true, twId: 'r1', ts: Date.now() };
    const t = await setup(msg, [{ ok: true, same: true }]);
    expect(t.texts()).toEqual([lib.readoutUtterance(msg)]);
    t.endLine();
    await t.tap();
    expect(t.texts()).toEqual([lib.readoutUtterance(msg), lib.readoutUtterance(msg)]);
  });

  it('emote-only gold row: no fetch, alert line spoken', async () => {
    const msg = goldRow({ text: 'KEKW', emotes: [{ id: '1', start: 0, end: 3 }] });
    const t = await setup(msg, [{ ok: true, same: true }]);
    const alert = t.texts()[0];
    t.endLine();
    await t.tap();
    expect(t.f.calls).toHaveLength(0);
    expect(t.texts()).toEqual([alert, alert]);
  });

  it('old chat row from a bot name is still re-read, in default gold mode', async () => {
    const t = await setup(chatRow({ user: 'Nightbot', login: 'nightbot', text: 'follow us', ts: Date.now() - 60_000 }), [{ ok: true, same: true }]);
    expect(t.texts()).toEqual([]);
    await t.tap();
    expect(t.texts()).toEqual(['Nightbot, follow us']);
  });

  it('a deleted message is not spoken on tap', async () => {
    const t = await setup(chatRow(), [{ ok: true, same: true }]);
    t.s.fireEvent('mark', { action: 'delete', platform: 'tw', targetId: 'tw1' });
    await t.tap();
    expect(t.synth.spoken).toHaveLength(0);
  });

  it('does not move the emission ledger', async () => {
    const t = await setup(chatRow(), [{ ok: true, same: true }]);
    const before = t.s.getStored('multichat-spoken');
    await t.tap();
    expect(t.texts()).toHaveLength(1);
    t.endLine();
    await t.tap();
    expect(t.texts()).toHaveLength(2);
    expect(t.s.getStored('multichat-spoken')).toBe(before);
  });
});

describe('tap re-read: translated row', () => {
  it('first tap shows the translation silently; second tap speaks it with no extra fetch', async () => {
    const t = await setup(chatRow({ text: 'hola amigo' }), [{ ok: true, text: 'hello friend' }]);
    await t.tap();
    expect(t.synth.spoken).toHaveLength(0);
    expect(t.row.children[t.row.children.length - 1].textContent).toContain('hello friend');
    await t.tap();
    expect(t.texts()).toEqual(['Alice, hello friend']);
    expect(t.f.calls).toHaveLength(1);
    expect(t.row.children[t.row.children.length - 1].textContent).toContain('hello friend');
  });

  it('muted: translation still shows, never spoken', async () => {
    const t = await setup(chatRow({ text: 'hola amigo' }), [{ ok: true, text: 'hello friend' }], { 'multichat-tts-muted': '1' });
    await t.tap();
    await t.tap();
    expect(t.synth.spoken).toHaveLength(0);
    expect(t.row.children[t.row.children.length - 1].textContent).toContain('hello friend');
  });
});

describe('tap re-read: speaker button', () => {
  it('stops a tap re-read without leaving All mode', async () => {
    const t = await setup(chatRow(), [{ ok: true, same: true }], { 'multichat-tts-mode': 'all' });
    t.endLine(); // the live All-mode line
    await t.tap();
    expect(t.texts()).toHaveLength(2);
    const cancels = t.synth.cancels;
    t.speaker._listeners.click();
    expect(t.synth.cancels).toBeGreaterThan(cancels);
    expect(t.s.getStored('multichat-tts-mode')).toBe('all');
  });

  it('regression: stopping a normal chat line in All mode still flips to gold', async () => {
    const t = await setup(chatRow(), [{ ok: true, same: true }], { 'multichat-tts-mode': 'all' });
    expect(t.texts()).toEqual(['Alice, hello there']);
    t.speaker._listeners.click();
    expect(t.s.getStored('multichat-tts-mode')).toBe('gold');
  });
});

describe('tapSpeechBlocked', () => {
  const cap = 5;
  it('blocks the same key as the current line', () => expect(lib.tapSpeechBlocked([], { tapKey: 'o1' }, 'o1', cap)).toBe(true));
  it('blocks the same key already queued', () => expect(lib.tapSpeechBlocked([{ tapKey: 'o1', gold: true }], null, 'o1', cap)).toBe(true));
  it('allows a different key', () => expect(lib.tapSpeechBlocked([{ tapKey: 'o2', gold: true }], { tapKey: 'o3' }, 'o1', cap)).toBe(false));
  it('allows when gold items < cap', () => expect(lib.tapSpeechBlocked(new Array(4).fill({ gold: true }), null, 'o1', cap)).toBe(false));
  it('blocks when gold items >= cap', () => expect(lib.tapSpeechBlocked(new Array(5).fill({ gold: true }), null, 'o1', cap)).toBe(true));
  it('chat items do not count toward the cap', () => expect(lib.tapSpeechBlocked(new Array(8).fill({ gold: false }), null, 'o1', cap)).toBe(false));
});

describe('translationUtterance', () => {
  const msg = { user: 'Alice', login: 'alice' };
  it('prefixes the sender name', () => expect(lib.translationUtterance(msg, 'hello friend')).toBe('Alice, hello friend'));
  it('strips URLs', () => expect(lib.translationUtterance(msg, 'see https://example.com/x now')).toBe('Alice, see now'));
  it('caps the body at TTS_CHAT_TEXT_MAX', () => {
    const out = lib.translationUtterance(msg, 'ab'.repeat(250));
    expect(out).toBe('Alice, ' + 'ab'.repeat(250).slice(0, lib.TTS_CHAT_TEXT_MAX));
    expect(lib.TTS_CHAT_TEXT_MAX).toBe(200);
  });
  it.each([[''], ['   '], [undefined], [null]])('%j -> empty', (v) => expect(lib.translationUtterance(msg, v)).toBe(''));
  it('bleeps curses the same way as bleepSpokenText', () => {
    const extra = lib.parseExtraCurses ? lib.parseExtraCurses('frobnitz') : undefined;
    const out = lib.translationUtterance(msg, 'what a frobnitz', extra);
    expect(out).toBe('Alice, ' + lib.bleepSpokenText('what a frobnitz', extra));
  });
});
