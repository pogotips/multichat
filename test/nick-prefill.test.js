// Nickname field prefill (PWA name sheet): pure nickPrefill, then the real PWA
// script driven through the vm page driver (the sheet is opened by invoking the
// feed click listener with a hand-made target, since the fake DOM has no closest()).
import { describe, it, expect } from 'vitest';
import worker from '../src/worker.js';
import * as lib from '../src/lib.js';
import { driveClientScriptSession } from './helpers/vm-page-driver.mjs';

const { nickPrefill, NICK_MAX_LEN } = lib;
const env = { MULTICHAT_VIEW_SECRET: 'correct-secret' };

describe('nickPrefill', () => {
  it('strips a leading @ and surrounding whitespace', () => {
    expect(nickPrefill('@Some Name')).toBe('Some Name');
    expect(nickPrefill('@@x')).toBe('x');
    expect(nickPrefill('  Alice  ')).toBe('Alice');
    expect(nickPrefill('@ Alice')).toBe('Alice');
  });
  it('returns an empty string for null, undefined and blank input', () => {
    expect(nickPrefill(null)).toBe('');
    expect(nickPrefill(undefined)).toBe('');
    expect(nickPrefill('')).toBe('');
    expect(nickPrefill('   ')).toBe('');
    expect(nickPrefill('@')).toBe('');
  });
  it('cuts at NICK_MAX_LEN code points, not UTF-16 units', () => {
    expect(nickPrefill('a'.repeat(NICK_MAX_LEN + 10))).toBe('a'.repeat(NICK_MAX_LEN));
    const astral = '😀'.repeat(NICK_MAX_LEN + 5);
    const out = nickPrefill(astral);
    expect(Array.from(out)).toHaveLength(NICK_MAX_LEN);
    expect(out).toBe('😀'.repeat(NICK_MAX_LEN));
    // astral char straddling the cut stays whole
    const mixed = 'a'.repeat(NICK_MAX_LEN - 1) + '😀' + 'zzz';
    expect(Array.from(nickPrefill(mixed))).toHaveLength(NICK_MAX_LEN);
    expect(nickPrefill(mixed).endsWith('😀')).toBe(true);
  });
  it('trims a trailing space left by the cut', () => {
    const s = 'a'.repeat(NICK_MAX_LEN - 1) + ' tail';
    expect(nickPrefill(s)).toBe('a'.repeat(NICK_MAX_LEN - 1));
  });
});

async function setup() {
  const res = await worker.fetch(new Request('https://x/#t=correct-secret'), env, {});
  const html = await res.text();
  const fetches = [];
  const s = driveClientScriptSession(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    fetch: (url, init) => { fetches.push({ url, init }); return Promise.resolve({ ok: true }); },
    extraGlobals: { __vite_ssr_import_0__: lib },
  });
  return { s, fetches, input: s.getElementById('nickInput'), form: s.getElementById('sheetNick') };
}
const msg = (over = {}) => ({ id: 1, platform: 'tw', user: 'Some Name', login: 'somename', text: 'hi', ts: Date.now(), ...over });

// Taps the name on the first feed row, the way a finger would.
function openFor(s) {
  const row = s.feed.children[0];
  const target = { closest: (sel) => (sel === 'span.user' ? { closest: () => row } : null) };
  s.feed._listeners.click({ target });
}
const submit = (form) => form._listeners.submit({ preventDefault() {} });
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('name sheet nickname field in the real PWA script', () => {
  it('no nickname: the field holds the platform name, dimmed', async () => {
    const { s, input } = await setup();
    s.fire(msg({ user: '@Some Name' }));
    openFor(s);
    expect(input.value).toBe('Some Name');
    expect(input.classList.contains('prefill')).toBe(true);
  });

  it('a saved nickname fills the field undimmed', async () => {
    const { s, input } = await setup();
    s.fire(msg({ nick: 'Buddy' }));
    openFor(s);
    expect(input.value).toBe('Buddy');
    expect(input.classList.contains('prefill')).toBe(false);
  });

  it('typing removes the dimming', async () => {
    const { s, input } = await setup();
    s.fire(msg());
    openFor(s);
    input.value = 'Some Name!';
    input._listeners.input();
    expect(input.classList.contains('prefill')).toBe(false);
  });

  it('an untouched Save sends nothing when no nickname exists', async () => {
    const { s, fetches, form, input } = await setup();
    s.fire(msg());
    openFor(s);
    submit(form);
    await flush();
    expect(fetches).toEqual([]);
    expect(input.value).toBe('Some Name');
    expect(input.classList.contains('prefill')).toBe(true);
  });

  it.each([
    ['a name that starts with @', '@Some Name'],
    ['a name longer than the nickname cap', 'A Very Long YouTube Display Name Indeed'],
  ])('an untouched Save sends nothing for %s', async (_label, user) => {
    const { s, fetches, form } = await setup();
    s.fire(msg({ user }));
    openFor(s);
    submit(form);
    await flush();
    expect(fetches).toEqual([]);
  });

  it("typing the real name over an existing nickname POSTs nick ''", async () => {
    const { s, fetches, form, input } = await setup();
    s.fire(msg({ nick: 'Buddy' }));
    openFor(s);
    input.value = 'Some Name';
    submit(form);
    await flush();
    expect(fetches).toHaveLength(1);
    expect(fetches[0].url).toContain('/nick?t=');
    expect(JSON.parse(fetches[0].init.body)).toEqual({ key: 'tw:somename', nick: '' });
    // cleared: the own-name default comes back
    expect(input.value).toBe('Some Name');
    expect(input.classList.contains('prefill')).toBe(true);
  });

  it('a real new nickname is sent as typed', async () => {
    const { s, fetches, form, input } = await setup();
    s.fire(msg());
    openFor(s);
    input.value = 'Buddy';
    submit(form);
    await flush();
    expect(fetches).toHaveLength(1);
    expect(JSON.parse(fetches[0].init.body)).toEqual({ key: 'tw:somename', nick: 'Buddy' });
  });

  it('the Mark as bot button turns the fold on and folds that chatter', async () => {
    const { s } = await setup();
    s.fire(msg());
    openFor(s);
    const btn = s.getElementById('sheetFold');
    expect(btn.textContent).toBe('🤖 Mark as bot');
    btn.click();
    expect(s.getStored('multichat-bot-fold')).toBe('on');
    expect(JSON.parse(s.getStored('multichat-bot-fold-users'))).toEqual(['tw:somename']);
    expect(s.feed.children[0].classList.contains('botfold')).toBe(true);
    expect(btn.textContent).toBe('🤖 Not a bot');
  });

  it('the Mark as bot button is hidden for a listed bot', async () => {
    const { s } = await setup();
    s.fire(msg({ user: 'Nightbot', login: 'nightbot' }));
    openFor(s);
    expect(s.getElementById('sheetFold').classList.contains('hidden')).toBe(true);
  });
});

describe('overlay page carries none of the PWA-only features', () => {
  it('has no fold, banner, mark button or prefill code', async () => {
    const res = await worker.fetch(new Request('https://x/overlay?t=x'), env, {});
    const h = await res.text();
    for (const w of ['botfold', 'botToggle', 'feedAlarm', 'sheetFold', 'nickPrefill']) expect(h).not.toContain(w);
  });
});
