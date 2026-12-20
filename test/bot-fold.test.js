// Bot-row fold (PWA only): pure helpers in src/lib.js, plus the real PWA script
// driven through the vm page driver. The overlay page must not carry any of it.
import { describe, it, expect } from 'vitest';
import worker from '../src/worker.js';
import * as lib from '../src/lib.js';
import { driveClientScriptSession } from './helpers/vm-page-driver.mjs';

const { isListedBotName, botFoldReason, parseBotFoldUsers, toggleBotFoldUser, botFoldLabel } = lib;
const env = { MULTICHAT_VIEW_SECRET: 'correct-secret' };

describe('isListedBotName', () => {
  it('matches listed names exactly, with @ and verified ticks tolerated', () => {
    expect(isListedBotName('Nightbot')).toBe(true);
    expect(isListedBotName('StreamElements')).toBe(true);
    expect(isListedBotName('@Streamlabs')).toBe(true);
    expect(isListedBotName('Nightbot ✓')).toBe(true);
    expect(isListedBotName('  moobot  ')).toBe(true);
  });
  it('does not use the "ends in bot" rule', () => {
    expect(isListedBotName('Abbot')).toBe(false);
    expect(isListedBotName('robot')).toBe(false);
    expect(isListedBotName('Talbot')).toBe(false);
    expect(isListedBotName('')).toBe(false);
    expect(isListedBotName(null)).toBe(false);
    expect(isListedBotName(undefined)).toBe(false);
  });
});

describe('botFoldReason', () => {
  it("is 'listed' by login and by display name", () => {
    expect(botFoldReason({ platform: 'tw', user: 'Whoever', login: 'nightbot' }, [])).toBe('listed');
    expect(botFoldReason({ platform: 'yt', user: 'StreamElements', authorId: 'UCabc' }, [])).toBe('listed');
  });
  it("is 'user' for a marked chatter via foldedKeys", () => {
    const msg = { platform: 'tw', user: 'Alice', login: 'alice' };
    expect(botFoldReason(msg, ['tw:alice'])).toBe('user');
    expect(botFoldReason(msg, ['tw:bob'])).toBe(null);
  });
  it('is null for sys, gold, read-aloud, unlisted and non-array keys', () => {
    expect(botFoldReason({ sys: 'raid', user: 'Nightbot', login: 'nightbot' }, [])).toBe(null);
    expect(botFoldReason({ kind: 'cheer', user: 'Nightbot', login: 'nightbot' }, [])).toBe(null);
    expect(botFoldReason({ readAloud: true, user: 'Nightbot', login: 'nightbot' }, [])).toBe(null);
    expect(botFoldReason({ platform: 'tw', user: 'Alice', login: 'alice' }, [])).toBe(null);
    expect(botFoldReason({ platform: 'tw', user: 'Alice', login: 'alice' }, 'tw:alice')).toBe(null);
    expect(botFoldReason({ platform: 'tw', user: 'Alice', login: 'alice' }, null)).toBe(null);
    expect(botFoldReason(null, [])).toBe(null);
  });
});

describe('parseBotFoldUsers', () => {
  it('returns [] for null, non-JSON and non-array input', () => {
    expect(parseBotFoldUsers(null)).toEqual([]);
    expect(parseBotFoldUsers('not json')).toEqual([]);
    expect(parseBotFoldUsers('{"a":1}')).toEqual([]);
    expect(parseBotFoldUsers('"tw:alice"')).toEqual([]);
  });
  it('drops bad shapes and duplicates, keeps order', () => {
    const raw = JSON.stringify(['tw:alice', 5, null, 'alice', 'xx:bob', 'tw:', 'tw:alice', 'yt:UCabc', 'tw:bad key']);
    expect(parseBotFoldUsers(raw)).toEqual(['tw:alice', 'yt:UCabc']);
  });
  it('caps at BOT_FOLD_USERS_MAX', () => {
    const many = Array.from({ length: lib.BOT_FOLD_USERS_MAX + 20 }, (_, i) => 'tw:user' + i);
    const out = parseBotFoldUsers(JSON.stringify(many));
    expect(out).toHaveLength(lib.BOT_FOLD_USERS_MAX);
    expect(out[0]).toBe('tw:user0');
  });
});

describe('toggleBotFoldUser', () => {
  it('adds at the front, removes when present', () => {
    expect(toggleBotFoldUser(['tw:a'], 'tw:b')).toEqual(['tw:b', 'tw:a']);
    expect(toggleBotFoldUser(['tw:b', 'tw:a'], 'tw:b')).toEqual(['tw:a']);
    expect(toggleBotFoldUser([], 'tw:a')).toEqual(['tw:a']);
  });
  it('caps the list, dropping the oldest', () => {
    const full = Array.from({ length: lib.BOT_FOLD_USERS_MAX }, (_, i) => 'tw:user' + i);
    const out = toggleBotFoldUser(full, 'tw:fresh');
    expect(out).toHaveLength(lib.BOT_FOLD_USERS_MAX);
    expect(out[0]).toBe('tw:fresh');
    expect(out).not.toContain('tw:user' + (lib.BOT_FOLD_USERS_MAX - 1));
  });
});

describe('botFoldLabel', () => {
  it('shows one, two, or two plus a remainder of names, then the count', () => {
    expect(botFoldLabel(['Nightbot'], 1)).toBe('🤖 Nightbot · 1');
    expect(botFoldLabel(['StreamElements', 'Nightbot'], 2)).toBe('🤖 StreamElements, Nightbot · 2');
    expect(botFoldLabel(['A', 'B', 'C', 'D'], 9)).toBe('🤖 A, B +2 · 9');
  });
});

// ── page-driven ─────────────────────────────────────────────────────────────
async function setup(localStorage = {}) {
  const res = await worker.fetch(new Request('https://x/#t=correct-secret'), env, {});
  const html = await res.text();
  const spoken = [];
  const synth = { speaking: false, speak(u) { spoken.push(u.text); }, cancel() {}, pause() {}, resume() {} };
  class Utter { constructor(t) { this.text = t; } }
  const buzzes = [];
  const s = driveClientScriptSession(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    localStorage, speechSynthesis: synth, SpeechSynthesisUtterance: Utter,
    vibrate: (p) => { buzzes.push(p); return true; },
    extraGlobals: { __vite_ssr_import_0__: lib },
  });
  return { s, spoken, buzzes, feed: s.feed, botToggle: s.getElementById('botToggle') };
}

let nextId = 1;
const row = (user, over = {}) => ({ id: nextId++, platform: 'tw', user, login: user.toLowerCase(), text: 'msg ' + nextId, ts: Date.now(), ...over });
const ON = { 'multichat-bot-fold': 'on' };
const isFoldEl = (el) => el.classList.contains('botfold');
const foldHead = (fold) => fold.children[0];
const foldBody = (fold) => fold.children[1];
const logins = (parent) => parent.children.map((r) => r.dataset.login);

describe('bot fold in the real PWA script', () => {
  it('default off: a nightbot row is a plain direct child of the feed', async () => {
    const { s, feed } = await setup();
    s.fire(row('Nightbot'));
    expect(feed.children).toHaveLength(1);
    expect(isFoldEl(feed.children[0])).toBe(false);
    expect(feed.children[0].dataset.login).toBe('nightbot');
  });

  it('on: two adjacent bot rows become ONE fold, newest first, labelled', async () => {
    const { s, feed } = await setup(ON);
    s.fire(row('Nightbot'));
    s.fire(row('StreamElements'));
    expect(feed.children).toHaveLength(1);
    const fold = feed.children[0];
    expect(isFoldEl(fold)).toBe(true);
    expect(foldHead(fold).classList.contains('botfold-head')).toBe(true);
    expect(foldHead(fold).textContent).toBe(botFoldLabel(['StreamElements', 'Nightbot'], 2));
    expect(logins(foldBody(fold))).toEqual(['streamelements', 'nightbot']);
  });

  it('a human row between bot rows gives fold / row / fold', async () => {
    const { s, feed } = await setup(ON);
    s.fire(row('Nightbot'));
    s.fire(row('Alice'));
    s.fire(row('Moobot'));
    expect(feed.children).toHaveLength(3);
    expect(isFoldEl(feed.children[0])).toBe(true);
    expect(isFoldEl(feed.children[1])).toBe(false);
    expect(feed.children[1].dataset.login).toBe('alice');
    expect(isFoldEl(feed.children[2])).toBe(true);
    expect(foldHead(feed.children[0]).textContent).toBe(botFoldLabel(['Moobot'], 1));
  });

  it('a gold row from a listed bot stays unfolded', async () => {
    const { s, feed } = await setup(ON);
    s.fire(row('Nightbot', { kind: 'cheer', amount: '100 bits' }));
    expect(feed.children).toHaveLength(1);
    expect(isFoldEl(feed.children[0])).toBe(false);
  });

  it('tapping the head toggles open', async () => {
    const { s, feed } = await setup(ON);
    s.fire(row('Nightbot'));
    const fold = feed.children[0];
    expect(fold.classList.contains('open')).toBe(false);
    foldHead(fold).click();
    expect(fold.classList.contains('open')).toBe(true);
    foldHead(fold).click();
    expect(fold.classList.contains('open')).toBe(false);
  });

  it('keeps 20 rows in the body while the count keeps counting', async () => {
    const { s, feed } = await setup(ON);
    for (let i = 0; i < 25; i++) s.fire(row('Nightbot'));
    expect(feed.children).toHaveLength(1);
    const fold = feed.children[0];
    expect(foldBody(fold).children).toHaveLength(lib.BOT_FOLD_BODY_MAX);
    expect(foldHead(fold).textContent).toBe(botFoldLabel(['Nightbot'], 25));
  });

  it('the switch turns folding off and back on, keeping row order and persisting', async () => {
    const { s, feed, botToggle } = await setup(ON);
    s.fire(row('Nightbot'));
    s.fire(row('Moobot'));
    s.fire(row('Alice'));
    s.fire(row('Fossabot'));
    // fold / alice / fold(2)
    expect(feed.children).toHaveLength(3);
    const order = ['fossabot', 'alice', 'moobot', 'nightbot'];
    // The switch always shows the robot; 'on' draws the no-entry sign over it (CSS).
    expect(botToggle.textContent).toBe('🤖');
    expect(botToggle.classList.contains('on')).toBe(true);
    botToggle.click();
    expect(botToggle.textContent).toBe('🤖');
    expect(botToggle.classList.contains('on')).toBe(false);
    expect(s.getStored('multichat-bot-fold')).toBe('off');
    expect(feed.children.some(isFoldEl)).toBe(false);
    expect(logins(feed)).toEqual(order);
    botToggle.click();
    expect(s.getStored('multichat-bot-fold')).toBe('on');
    expect(botToggle.classList.contains('on')).toBe(true);
    expect(feed.children).toHaveLength(3);
    expect(isFoldEl(feed.children[0])).toBe(true);
    expect(isFoldEl(feed.children[2])).toBe(true);
    expect(foldBody(feed.children[2]).children.map((r) => r.dataset.login)).toEqual(['moobot', 'nightbot']);
  });

  it('a key in the marked list folds that chatter', async () => {
    const { s, feed } = await setup({ ...ON, 'multichat-bot-fold-users': JSON.stringify(['tw:alice']) });
    s.fire(row('Alice'));
    s.fire(row('Bob'));
    expect(feed.children).toHaveLength(2);
    expect(isFoldEl(feed.children[1])).toBe(true);
    expect(isFoldEl(feed.children[0])).toBe(false);
  });

  it('a marked chatter is not folded while the switch is off', async () => {
    const { s, feed } = await setup({ 'multichat-bot-fold-users': JSON.stringify(['tw:alice']) });
    s.fire(row('Alice'));
    expect(isFoldEl(feed.children[0])).toBe(false);
  });

  it('folded rows leave the "N new" pill alone while paused; plain rows count', async () => {
    const { s, feed } = await setup(ON);
    const pill = s.getElementById('resume');
    feed.scrollTop = 500;
    feed._listeners.scroll(); // paused: the viewer is reading history
    s.fire(row('Nightbot'));
    s.fire(row('Nightbot'));
    expect(pill.classList.contains('show')).toBe(false);
    s.fire(row('Alice'));
    expect(pill.classList.contains('show')).toBe(true);
    expect(pill.textContent).toBe('1 new ↑');
  });

  it("TTS 'all' mode: a marked chatter is silent while the fold is on, spoken when it is off", async () => {
    const mode = { 'multichat-tts-mode': 'all', 'multichat-bot-fold-users': JSON.stringify(['tw:alice']) };
    const on = await setup({ ...mode, ...ON });
    on.s.fire(row('Alice', { text: 'hello there' }));
    on.s.fire(row('Bob', { text: 'hello there' }));
    expect(on.spoken.filter((t) => t !== '')).toEqual(['Bob, hello there']);
    const off = await setup(mode);
    off.s.fire(row('Alice', { text: 'hello there' }));
    expect(off.spoken.filter((t) => t !== '')).toEqual(['Alice, hello there']);
  });
});

describe('overlay page carries none of the PWA-only features', () => {
  it('has no fold, banner, mark button or prefill code', async () => {
    const res = await worker.fetch(new Request('https://x/overlay?t=x'), env, {});
    const h = await res.text();
    for (const w of ['botfold', 'botToggle', 'feedAlarm', 'sheetFold', 'nickPrefill']) expect(h).not.toContain(w);
  });
});
