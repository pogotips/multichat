// Streamer-set chatter nicknames: lib helpers, spoken names, POST /nick, the
// ChatHub handleNickSet path and the page wiring.
import { describe, it, expect, vi } from 'vitest';
import worker, { formatUtterance, roleClass } from '../src/worker.js';
import {
  NICK_MAX_LEN, NICK_MAX_ENTRIES, NICK_STORAGE_KEY, isNickKey, cleanNick, relabelRow, buildRow,
  createMessageStore, formatChatUtterance, readoutUtterance, formatOverlayChatUtterance,
  NICK_NAMES_STORAGE_KEY, atHandle, mentionNicks,
} from '../src/lib.js';
import { createFakeDocument, serializeNode } from './helpers/fake-doc.js';
import { makeHub, makeStorage } from './helpers/makeHub.js';

const VIEW = 'view-secret-test';
const OVERLAY = 'ov-secret-test';

describe('cleanNick', () => {
  it('non-string -> null', () => {
    for (const v of [undefined, null, 5, {}, ['a']]) expect(cleanNick(v)).toBeNull();
  });
  it('trims and collapses whitespace', () => {
    expect(cleanNick('  Big \t  Bird\n ')).toBe('Big Bird');
  });
  it('a tab between words becomes a space, a zero-width char vanishes', () => {
    expect(cleanNick('Big\tBird')).toBe('Big Bird');
    expect(cleanNick('a\u200Bb')).toBe('ab');
    expect(cleanNick('a\uFEFFb')).toBe('ab');
  });
  it('strips control, zero-width and bidi chars', () => {
    expect(cleanNick('a\u0000b​c‮d e')).toBe('abcde');
  });
  it('caps at 25 code points without splitting a surrogate pair', () => {
    const out = cleanNick('😀'.repeat(40));
    expect([...out]).toHaveLength(NICK_MAX_LEN);
    expect(out).toBe('😀'.repeat(NICK_MAX_LEN));
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
  it('whitespace-only -> empty string', () => {
    expect(cleanNick(' \t ​ ')).toBe('');
  });
});

describe('isNickKey', () => {
  it('accepts tw and yt keys', () => {
    expect(isNickKey('tw:some_login1')).toBe(true);
    expect(isNickKey('yt:UCabc-_123')).toBe(true);
  });
  it('rejects malformed keys', () => {
    for (const k of ['tw:SomeLogin', 'some_login', 'tw:', 'yt:', '__proto__', 'tw:a b', undefined, null, 5, {}]) {
      expect(isNickKey(k)).toBe(false);
    }
  });
});

const rowOf = (msg) => buildRow(msg, { myName: '', roleClass, doc: createFakeDocument(), mention: true });
const userOf = (row) => row.children.find((c) => c.className && c.className.split(' ').includes('user'));

describe('buildRow with nick', () => {
  it('shows the nick, keeps the real name on dataset.real', () => {
    const u = userOf(rowOf({ platform: 'tw', user: 'Real', login: 'real', text: 'hi', nick: 'Nick' }));
    expect(u.textContent).toBe('Nick:');
    expect(u.dataset.real).toBe('Real');
  });
  it('row without nick is unchanged (no dataset.real)', () => {
    const u = userOf(rowOf({ platform: 'tw', user: 'Real', login: 'real', text: 'hi' }));
    expect(u.textContent).toBe('Real:');
    expect(u.dataset.real).toBeUndefined();
  });
  it('verified row with nick keeps the tick', () => {
    const u = userOf(rowOf({ platform: 'yt', user: 'Real', authorId: 'UC1', text: 'hi', verified: true, nick: 'Nick' }));
    expect(serializeNode(u).children).toEqual([
      { text: 'Nick' },
      { tag: 'span', className: 'verified' },
      { text: ':' },
    ]);
  });
});

// Minimal DOM stubs: the fake doc has no querySelector/childNodes/nodeType 3.
const textNode = (v) => ({ nodeType: 3, nodeValue: v });
function stubRow(kids) {
  const u = { dataset: {}, firstChild: kids[0], childNodes: kids };
  return { u, row: { querySelector: (sel) => (sel === 'span.user' ? u : null) } };
}

describe('relabelRow', () => {
  it('plain row: relabel, then clear restores the real name', () => {
    const t = textNode('Real:');
    const { u, row } = stubRow([t]);
    relabelRow(row, 'Nick');
    expect(t.nodeValue).toBe('Nick:');
    expect(u.dataset.real).toBe('Real');
    relabelRow(row, 'Other');
    expect(t.nodeValue).toBe('Other:');
    relabelRow(row, '');
    expect(t.nodeValue).toBe('Real:');
  });
  it('verified-shape row: name text node only, tick and colon untouched', () => {
    const t = textNode('Real');
    const tick = { nodeType: 1 };
    const colon = textNode(':');
    const { row } = stubRow([t, tick, colon]);
    relabelRow(row, 'Nick');
    expect(t.nodeValue).toBe('Nick');
    expect(colon.nodeValue).toBe(':');
    relabelRow(row, '');
    expect(t.nodeValue).toBe('Real');
  });
  it('row with no span.user is a no-op', () => {
    expect(() => relabelRow({ querySelector: () => null }, 'Nick')).not.toThrow();
    expect(() => relabelRow({}, 'Nick')).not.toThrow();
  });
});

describe('spoken nickname', () => {
  const msg = { user: 'Real', login: 'real', text: 'hello', nick: 'Nick' };
  it('chat, readout and overlay utterances use the nick', () => {
    expect(formatChatUtterance(msg)).toBe('Nick, hello');
    expect(readoutUtterance(msg)).toBe('Nick, hello');
    expect(formatOverlayChatUtterance(msg)).toBe('Nick says hello');
  });
  it('without a nick the real name is spoken', () => {
    expect(formatChatUtterance({ ...msg, nick: undefined })).toBe('Real, hello');
  });
  it('worker formatUtterance (announce rows) uses the nick', () => {
    const u = formatUtterance({ kind: 'sub', user: 'Real', nick: 'Nick' });
    expect(u.startsWith('Nick')).toBe(true);
    expect(u).not.toContain('Real');
  });
  it('a curse-word nick is spoken as someone everywhere', () => {
    const bad = { ...msg, nick: 'FuckFace' };
    expect(formatChatUtterance(bad)).toBe('someone, hello');
    expect(readoutUtterance(bad)).toBe('someone, hello');
    expect(formatOverlayChatUtterance(bad)).toBe('someone says hello');
    expect(formatUtterance({ kind: 'sub', user: 'Real', nick: 'FuckFace' }).startsWith('someone')).toBe(true);
  });
});

describe('createMessageStore.applyNick', () => {
  it('sets and deletes nick only for the matching key', () => {
    const s = createMessageStore(10);
    const a = { platform: 'tw', login: 'a', user: 'A', text: '1' };
    const b = { platform: 'tw', login: 'b', user: 'B', text: '2' };
    const a2 = { platform: 'tw', login: 'a', user: 'A', text: '3' };
    [a, b, a2].forEach((m) => s.push(m));
    s.applyNick('tw:a', 'Alpha');
    expect(a.nick).toBe('Alpha');
    expect(a2.nick).toBe('Alpha');
    expect(b.nick).toBeUndefined();
    s.applyNick('tw:a', '');
    expect(a).not.toHaveProperty('nick');
    expect(a2).not.toHaveProperty('nick');
  });
});

describe('POST /nick route', () => {
  function setup() {
    const calls = [];
    const env = {
      MULTICHAT_VIEW_SECRET: VIEW,
      MULTICHAT_OVERLAY_SECRET: OVERLAY,
      HUB: { getByName: () => ({ fetch: async (url, init) => { calls.push({ url, init }); return Response.json({ ok: true }); } }) },
    };
    const post = (token, body) => worker.fetch(new Request('https://example.com/nick' + (token === null ? '' : '?t=' + encodeURIComponent(token)), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    }), env, {});
    return { calls, post };
  }
  const good = JSON.stringify({ key: 'tw:real', nick: 'Nick' });
  it('401 with no token and with the overlay secret, DO untouched', async () => {
    const { calls, post } = setup();
    expect((await post(null, good)).status).toBe(401);
    expect((await post(OVERLAY, good)).status).toBe(401);
    expect(calls).toHaveLength(0);
  });
  it('view secret forwards the body to the DO at /nick-set', async () => {
    const { calls, post } = setup();
    expect((await post(VIEW, good)).status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0].url).pathname).toBe('/nick-set');
    expect(calls[0].init.body).toBe(good);
  });
  it('413 over 512 bytes', async () => {
    const { calls, post } = setup();
    expect((await post(VIEW, JSON.stringify({ key: 'tw:real', nick: 'x'.repeat(600) }))).status).toBe(413);
    expect(calls).toHaveLength(0);
  });
});

describe('ChatHub handleNickSet', () => {
  const set = (hub, body) => hub.handleNickSet({ json: async () => body });
  const msg = { user: 'Real', login: 'real', text: 'hi' };
  const lastNick = (hub) => hub.ring[hub.ring.length - 1].nick;

  it('stores under NICK_STORAGE_KEY and stamps later messages', async () => {
    const { hub } = makeHub();
    const res = await set(hub, { key: 'tw:real', nick: ' Nick ' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, key: 'tw:real', nick: 'Nick' });
    expect(await hub.ctx.storage.get(NICK_STORAGE_KEY)).toEqual({ 'tw:real': 'Nick' });
    hub.pushMessage('tw', msg);
    expect(lastNick(hub)).toBe('Nick');
  });
  it('updates existing ring entries in place, clearing removes nick and map entry', async () => {
    const { hub } = makeHub();
    hub.pushMessage('tw', msg);
    hub.pushMessage('tw', { user: 'Other', login: 'other', text: 'yo' });
    const entry = hub.ring[0];
    await set(hub, { key: 'tw:real', nick: 'Nick' });
    expect(hub.ring[0]).toBe(entry);
    expect(entry.nick).toBe('Nick');
    expect(hub.ring[1].nick).toBeUndefined();
    await set(hub, { key: 'tw:real', nick: '  ' });
    expect(entry).not.toHaveProperty('nick');
    expect(await hub.ctx.storage.get(NICK_STORAGE_KEY)).toEqual({});
  });
  it('400 on a bad key or a non-string nick', async () => {
    const { hub } = makeHub();
    expect((await set(hub, { key: 'tw:Bad', nick: 'x' })).status).toBe(400);
    expect((await set(hub, { key: '__proto__', nick: 'x' })).status).toBe(400);
    expect((await set(hub, { key: 'tw:real', nick: 5 })).status).toBe(400);
    expect((await set(hub, null)).status).toBe(400);
    expect(await hub.ctx.storage.get(NICK_STORAGE_KEY)).toBeUndefined();
  });
  it('the 501st distinct key is 409 full; updating an existing key at the cap works', async () => {
    const seed = {};
    for (let i = 0; i < NICK_MAX_ENTRIES; i++) seed['tw:u' + i] = 'n' + i;
    const { hub } = makeHub({ storage: makeStorage({ [NICK_STORAGE_KEY]: seed }) });
    await hub.ctx.pendingBlockConcurrencyWhile;
    const full = await set(hub, { key: 'tw:extra', nick: 'x' });
    expect(full.status).toBe(409);
    expect((await full.json()).reason).toBe('full');
    expect((await set(hub, { key: 'tw:u0', nick: 'renamed' })).status).toBe(200);
    expect(hub.nicks['tw:u0']).toBe('renamed');
    expect((await set(hub, { key: 'tw:u1', nick: '' })).status).toBe(200);
    expect((await set(hub, { key: 'tw:extra', nick: 'x' })).status).toBe(200);
  });
  it('broadcasts a nick event', async () => {
    const { hub } = makeHub();
    const spy = vi.spyOn(hub, 'broadcastEvent');
    await set(hub, { key: 'tw:real', nick: 'Nick' });
    expect(spy).toHaveBeenCalledWith('nick', { key: 'tw:real', nick: 'Nick' });
  });
  it('a fresh hub over the same storage stamps the stored nick', async () => {
    const storage = makeStorage();
    const { hub } = makeHub({ storage });
    await set(hub, { key: 'yt:UC1', nick: 'Nick' });
    const { hub: hub2 } = makeHub({ storage });
    await hub2.ctx.pendingBlockConcurrencyWhile;
    hub2.pushMessage('yt', { user: 'Real', authorId: 'UC1', text: 'hi' });
    expect(lastNick(hub2)).toBe('Nick');
  });
});

describe('ChatHub handleNickSet: storage failure', () => {
  const set = (hub, body) => hub.handleNickSet({ json: async () => body });
  const failing = async () => {
    const storage = makeStorage();
    const { hub } = makeHub({ storage });
    hub.broadcastEvent = vi.fn();
    return { storage, hub };
  };
  it('500 storage, maps unchanged, nothing broadcast or stamped', async () => {
    const { storage, hub } = await failing();
    storage.put = async () => { throw new Error('storage down'); };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const res = await set(hub, { key: 'tw:real', nick: 'Nick' });
      expect(res.status).toBe(500);
      expect((await res.json()).reason).toBe('storage');
      expect(log.mock.calls.some((c) => String(c[0]).includes('nick_put_failed'))).toBe(true);
    } finally { log.mockRestore(); }
    expect('tw:real' in hub.nicks).toBe(false);
    expect(Object.getPrototypeOf(hub.nicks)).toBeNull();
    expect(Object.getPrototypeOf(hub.nickNames)).toBeNull();
    expect(hub.broadcastEvent).not.toHaveBeenCalled();
    hub.pushMessage('tw', { user: 'Real', login: 'real', text: 'hi' });
    expect(hub.ring[hub.ring.length - 1].nick).toBeUndefined();
  });
  it('a failed update keeps the old nickname', async () => {
    const { storage, hub } = await failing();
    await set(hub, { key: 'tw:real', nick: 'Old' });
    hub.broadcastEvent.mockClear();
    const realPut = storage.put;
    storage.put = async () => { throw new Error('storage down'); };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const res = await set(hub, { key: 'tw:real', nick: 'New' });
      expect(res.status).toBe(500);
    } finally { log.mockRestore(); }
    expect(hub.nicks['tw:real']).toBe('Old');
    expect(hub.broadcastEvent).not.toHaveBeenCalled();
    storage.put = realPut;
    hub.pushMessage('tw', { user: 'Real', login: 'real', text: 'hi' });
    expect(hub.ring[hub.ring.length - 1].nick).toBe('Old');
  });
});

describe('nicknames in @mentions', () => {
  const set = (hub, body) => hub.handleNickSet({ json: async () => body });
  const last = (hub) => hub.ring[hub.ring.length - 1];

  it('atHandle: no leading @, no trailing punctuation, lowercased', () => {
    expect(atHandle('@Some_Name-x9k')).toBe('some_name-x9k');
    expect(atHandle('bob_')).toBe('bob');
    expect(atHandle('')).toBe('');
  });
  it('mentionNicks: only word-start @tokens that the lookup knows', () => {
    const lookup = (h) => ({ real: 'Nick' })[h];
    expect(mentionNicks('hi @Real, and @Other a@real.com', lookup)).toEqual({ real: 'Nick' });
    expect(mentionNicks('no mention here', lookup)).toBeNull();
    expect(mentionNicks('@constructor @toString', lookup)).toBeNull();
  });
  it('row text shows @nickname, keeps punctuation, ignores inherited keys', () => {
    const html = (text, ats) => JSON.stringify(serializeNode(rowOf({ platform: 'tw', user: 'A', login: 'a', text, ats })));
    expect(html('yo @Real, hi', { real: 'Nick' })).toContain('yo @Nick, hi');
    expect(html('yo @Real hi')).toContain('yo @Real hi');
    expect(html('@constructor hi', {})).toContain('@constructor hi');
  });
  it('speech uses the nickname for a mention', () => {
    const msg = { user: 'A', login: 'a', text: 'hello @Real', ats: { real: 'Nick' } };
    expect(formatChatUtterance(msg)).toBe('A, hello Nick');
    expect(readoutUtterance(msg)).toBe('A, hello Nick');
    expect(formatOverlayChatUtterance(msg)).toBe('A says hello Nick');
  });
  it('Twitch: login and a differing display name both resolve; clearing unstamps the ring', async () => {
    const { hub } = makeHub();
    hub.pushMessage('tw', { user: 'リアル', login: 'real', text: 'hi' });
    hub.pushMessage('tw', { user: 'Other', login: 'other', text: 'yo @real and @リアル!' });
    const mention = last(hub);
    expect(mention.ats).toBeUndefined();
    await set(hub, { key: 'tw:real', nick: 'Nick' });
    expect(mention.ats).toEqual({ real: 'Nick', 'リアル': 'Nick' });
    await set(hub, { key: 'tw:real', nick: '' });
    expect(mention).not.toHaveProperty('ats');
    expect(await hub.ctx.storage.get(NICK_NAMES_STORAGE_KEY)).toEqual({});
  });
  it('YouTube: the handle is learned from the chatter and survives a hub restart', async () => {
    const storage = makeStorage();
    const { hub } = makeHub({ storage });
    await set(hub, { key: 'yt:UC1', nick: 'Nick' });
    hub.pushMessage('yt', { user: 'Other', authorId: 'UC2', text: '@RealYT hi' });
    expect(last(hub).ats).toBeUndefined(); // name not seen yet
    hub.pushMessage('yt', { user: '@RealYT', authorId: 'UC1', text: 'hi' });
    expect(await storage.get(NICK_NAMES_STORAGE_KEY)).toEqual({ 'yt:UC1': 'realyt' });
    const { hub: hub2 } = makeHub({ storage });
    await hub2.ctx.pendingBlockConcurrencyWhile;
    hub2.pushMessage('yt', { user: 'Other', authorId: 'UC2', text: '@RealYT hi' });
    expect(last(hub2).ats).toEqual({ realyt: 'Nick' });
    hub2.pushMessage('tw', { user: 'Tw', login: 'tw', text: '@RealYT hi' });
    expect(last(hub2).ats).toBeUndefined(); // same platform only
  });
});

describe('learned mention name: failed storage write', () => {
  it('is logged and retried on the next message from a nicknamed chatter', async () => {
    const storage = makeStorage();
    const { hub } = makeHub({ storage });
    await hub.handleNickSet({ json: async () => ({ key: 'yt:UC1', nick: 'Nick' }) });
    const realPut = storage.put;
    storage.put = async () => { throw new Error('storage down'); };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    hub.pushMessage('yt', { user: '@RealYT', authorId: 'UC1', text: 'hi' });
    await new Promise((r) => setTimeout(r, 0));
    expect(log.mock.calls.some((c) => String(c[0]).includes('nick_names_put_failed'))).toBe(true);
    log.mockRestore();
    expect(await storage.get(NICK_NAMES_STORAGE_KEY)).toEqual({});
    storage.put = realPut;
    hub.pushMessage('yt', { user: '@RealYT', authorId: 'UC1', text: 'again' });
    await new Promise((r) => setTimeout(r, 0));
    expect(await storage.get(NICK_NAMES_STORAGE_KEY)).toEqual({ 'yt:UC1': 'realyt' });
    expect(hub.nickNamesDirty).toBe(false);
  });
});

describe('page wiring', () => {
  const html = async (url) => {
    const res = await worker.fetch(new Request(url), { MULTICHAT_VIEW_SECRET: 'x' }, {});
    expect(res.status).toBe(200);
    return res.text();
  };
  it('PWA has the nickname form, relabel, listener and long-press', async () => {
    const h = await html('https://example.com/#t=x');
    for (const s of ['id="sheetNick"', 'id="nickInput"', 'function relabelRow(', "addEventListener('nick'", "feed.addEventListener('pointerdown'"]) {
      expect(h).toContain(s);
    }
    const rule = h.match(/#feed \.user \{[^}]*\}/);
    expect(rule && rule[0]).toContain('user-select: none');
  });
  it('overlay relabels but has no sheet', async () => {
    const h = await html('https://example.com/overlay?t=x');
    expect(h).toContain('function relabelRow(');
    expect(h).toContain("addEventListener('nick'");
    expect(h).not.toContain('sheetNick');
  });
});
