// YouTube live-redirect rows. Poller side: tools/yt-poller/redirect.mjs.
// Names are examples only. Payload shapes here are the poller's own yt_redirect
// POST, not YouTube's banner payload. That banner shape is verified against
// real captures in both directions (outgoing 2026-10-06, incoming 2026-10-20);
// see the scrubbed poller fixtures redirect-out.json and redirect-in.json.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { sanitizeYtRedirect, emitCategory, isEmittable } from '../src/worker.js';
import { buildRow } from '../src/lib.js';
import { roleClass } from '../src/worker.js';
import { createFakeDocument } from './helpers/fake-doc.js';
import { makeHub, req } from './helpers/makeHub.js';

const post = (hub, body, opts) => hub.handleIngestYt(req({ type: 'yt_redirect', ...body }, opts));

describe('sanitizeYtRedirect', () => {
  const ok = { dir: 'in', name: 'Example Channel', bannerId: 'ChwKGkNMRXhhbXBsZQ' };

  it('accepts a well-formed in/out payload', () => {
    expect(sanitizeYtRedirect(ok)).toEqual(ok);
    expect(sanitizeYtRedirect({ ...ok, dir: 'out' }).dir).toBe('out');
  });

  it.each([
    ['dir other than in/out', { ...ok, dir: 'sideways' }],
    ['missing dir', { name: ok.name, bannerId: ok.bannerId }],
    ['non-string name', { ...ok, name: 42 }],
    ['empty name', { ...ok, name: '' }],
    ['name that is only control characters', { ...ok, name: '\u0000\u0007‮' }],
    ['missing bannerId', { dir: 'in', name: 'x' }],
    ['bannerId with a space', { ...ok, bannerId: 'has space' }],
    ['bannerId with markup', { ...ok, bannerId: '<b>x</b>' }],
    ['bannerId over 128 chars', { ...ok, bannerId: 'a'.repeat(129) }],
    ['non-object body', null],
  ])('rejects %s', (_label, body) => {
    expect(sanitizeYtRedirect(body)).toBeNull();
  });

  it('bannerId pattern is anchored (a valid id with a trailing bad char is rejected)', () => {
    expect(sanitizeYtRedirect({ ...ok, bannerId: 'goodid\n<x>' })).toBeNull();
  });

  it('strips control/bidi chars, collapses whitespace, and caps the name', () => {
    expect(sanitizeYtRedirect({ ...ok, name: 'Ex\u0000am‮p\nle \t Channel' }).name).toBe('Ex am p le Channel');
    const long = sanitizeYtRedirect({ ...ok, name: 'A'.repeat(500) }).name;
    expect([...long].length).toBe(100);
  });
});

describe('handleIngestYt: type "yt_redirect"', () => {
  const body = { dir: 'in', name: 'Example Channel', bannerId: 'banner-1' };

  it('dir in pushes one raid-styled row (sys raid, yt platform, text names the channel)', async () => {
    const { hub } = makeHub();
    const res = await post(hub, body);
    expect(res.status).toBe(200);
    expect(hub.ring).toHaveLength(1);
    expect(hub.ring[0]).toMatchObject({
      platform: 'yt', sys: 'raid', user: 'Example Channel', text: 'Example Channel redirected their viewers here',
    });
  });

  it('dir out pushes one gray silent row (sys redirectout, not raid)', async () => {
    const { hub } = makeHub();
    await post(hub, { ...body, dir: 'out', bannerId: 'banner-2' });
    expect(hub.ring[0]).toMatchObject({ platform: 'yt', sys: 'redirectout', text: 'Redirecting viewers to Example Channel' });
    expect(emitCategory(hub.ring[0])).toBe('silent');
  });

  it('drops a repeated bannerId: second POST acks 200 but adds no row', async () => {
    const { hub } = makeHub();
    await post(hub, body);
    const res = await post(hub, body);
    expect(res.status).toBe(200);
    expect(hub.ring).toHaveLength(1);
  });

  it('the repeat guard is bounded to the last 20 ids (oldest evicted, a re-served evicted id posts again)', async () => {
    const { hub } = makeHub();
    for (let i = 0; i < 21; i++) await post(hub, { ...body, bannerId: `b-${i}` });
    expect(hub.recentRedirectIds.size).toBe(20);
    expect(hub.ring).toHaveLength(21);
    await post(hub, { ...body, bannerId: 'b-0' });
    expect(hub.ring).toHaveLength(22);
    await post(hub, { ...body, bannerId: 'b-20' }); // newest still held
    expect(hub.ring).toHaveLength(22);
  });

  it('a malformed POST is rejected 400 and never touches the ring or the repeat set', async () => {
    const { hub } = makeHub();
    const res = await post(hub, { dir: 'in', name: 'x', bannerId: 'bad id' });
    expect(res.status).toBe(400);
    expect(hub.ring).toHaveLength(0);
    expect(hub.recentRedirectIds.size).toBe(0);
  });

  it('rejects a non-poller caller (raidq cron secret) with 403, same scoping as mod/yt_reactions', async () => {
    const { hub } = makeHub();
    const res = await post(hub, body, { caller: 'raidq' });
    expect(res.status).toBe(403);
    expect(hub.ring).toHaveLength(0);
  });
});

describe('dir in: buzzes, never spoken (every sys:"raid" consumer, YouTube row with no viewer count)', () => {
  const inRow = { id: 10, platform: 'yt', sys: 'raid', user: 'Example Channel', text: 'Example Channel redirected their viewers here', ts: 1_000_000_000_000 };
  const gate = { floor: 0, spokenIds: new Map(), now: 1_000_000_000_000 };

  it('is category raid and passes the shared emission gate (buzz)', () => {
    expect(emitCategory(inRow)).toBe('raid');
    expect(isEmittable(inRow, gate)).toBe(true);
  });

  it('is never spoken: the PWA speaks only categories financial and readout', () => {
    expect(emitCategory(inRow)).not.toBe('financial');
    expect(emitCategory(inRow)).not.toBe('readout');
    // fireEmission's speak gate in the PWA page script (2026-10-12 TTS modes:
    // gold alerts always speak, Read-Out-Loud redeems speak, nothing else here)
    const src = fs.readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
    expect(src).toContain("const cat = emitCategory(msg);");
    expect(src).toContain("if (cat === 'financial' && window.speechSynthesis) maybeSpeak(msg);");
    expect(src).toContain("else if (cat === 'readout' && window.speechSynthesis && !isTtsBotName(msg.login) && !isTtsBotName(msg.user)) maybeSpeakReadout(msg);");
    expect(src).toContain("if (msg.sys === 'raid') fireEmission(msg, [80, 40, 80]);");
  });

  it('is never spoken by the overlay: shouldSpeak returns false for any sys row under every tts setting', () => {
    const src = fs.readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
    const start = src.indexOf('function isFinancial(msg)');
    const end = src.indexOf('function utteranceFor');
    const fnSrc = src.slice(start, end);
    for (const tts of ['off', 'financial', 'all']) {
      const shouldSpeak = new Function('CONFIG', `${fnSrc}; return shouldSpeak;`)({ tts });
      expect(shouldSpeak(inRow)).toBe(false);
    }
  });

  it('dir out never buzzes: emission gate rejects it', () => {
    expect(isEmittable({ ...inRow, sys: 'redirectout' }, gate)).toBe(false);
  });

  it('renders as the raid banner with no Twitch-only fields needed', () => {
    const row = buildRow(inRow, { myName: '', roleClass, doc: createFakeDocument(), mention: true });
    expect(row.className).toBe('msg raid');
    expect(row.textContent).toBe('🎉 Example Channel redirected their viewers here');
  });

  it('out renders as a gray info row', () => {
    const row = buildRow({ id: 11, platform: 'yt', sys: 'redirectout', text: 'Redirecting viewers to Example Channel' }, { myName: '', roleClass, doc: createFakeDocument(), mention: true });
    expect(row.className).toBe('msg info');
  });

  it('a hostile name renders inert: text only, never markup (textContent sink)', async () => {
    const { hub } = makeHub();
    const hostile = '<img src=x onerror=alert(1)><script>boom()</script>';
    await post(hub, { dir: 'in', name: hostile, bannerId: 'hostile-1' });
    const row = buildRow(hub.ring[0], { myName: '', roleClass, doc: createFakeDocument(), mention: true });
    expect(row.children).toHaveLength(1); // one text span, no element children created from the name
    expect(row.children[0].children.every((c) => c.nodeType === 'text')).toBe(true);
    expect(row.textContent).toContain(hostile);
  });
});
