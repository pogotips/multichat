// Overlay self-reload on a new server version (audit F20). Unit tests for the
// pure gate plus driven-script tests through the real overlay <script>.
import { describe, it, expect } from 'vitest';
import worker, { overlayReloadDue } from '../src/worker.js';
import { driveClientScriptSession } from './helpers/vm-page-driver.mjs';

const base = { clientVersion: '1', serverVersion: '2', lastReloadAt: 0, now: 1_000_000, minGapMs: 60000, busy: false };

describe('overlayReloadDue', () => {
  it('mismatch, idle, no recent reload -> true', () => {
    expect(overlayReloadDue(base)).toBe(true);
  });
  it('equal versions -> false', () => {
    expect(overlayReloadDue({ ...base, serverVersion: '1' })).toBe(false);
  });
  it.each([undefined, null, ''])('missing server version %s -> false', (v) => {
    expect(overlayReloadDue({ ...base, serverVersion: v })).toBe(false);
  });
  it('busy -> false', () => {
    expect(overlayReloadDue({ ...base, busy: true })).toBe(false);
  });
  it('last reload inside the min gap -> false', () => {
    expect(overlayReloadDue({ ...base, lastReloadAt: base.now - 1000 })).toBe(false);
  });
  it('last reload older than the min gap -> true', () => {
    expect(overlayReloadDue({ ...base, lastReloadAt: base.now - 61000 })).toBe(true);
  });
});

const env = { MULTICHAT_VIEW_SECRET: 'x', MULTICHAT_OVERLAY_SECRET: 'y' };

async function overlayScript() {
  const res = await worker.fetch(new Request('https://x/overlay?t=y'), env, {});
  const m = (await res.text()).match(/<script>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('no <script> in overlay response');
  return m[1];
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function drive(script, { versionResponse, localStorage } = {}) {
  let reloads = 0;
  const session = driveClientScriptSession(script, {
    location: { reload: () => { reloads++; } },
    localStorage,
    fetch: (url) => {
      if (String(url).startsWith('/api/version')) return Promise.resolve(versionResponse);
      return Promise.reject(new Error('unexpected fetch ' + url));
    },
  });
  return { session, reloads: () => reloads };
}

const okJson = (releaseVersion) => ({ ok: true, json: () => Promise.resolve({ releaseVersion }) });

describe('overlay version check (driven script)', () => {
  it('SSE open with a different server version reloads once, ledger saved first', async () => {
    const script = await overlayScript();
    const { session, reloads } = drive(script, { versionResponse: okJson('not-this-build') });
    expect(session.getStored('multichat-ov-spoken')).toBeNull();
    session.fireOpen();
    await flush();
    expect(reloads()).toBe(1);
    expect(session.getStored('multichat-ov-spoken')).not.toBeNull();
    expect(session.getStored('multichat-ov-reload-at')).not.toBeNull();
  });

  it('same version does not reload', async () => {
    const script = await overlayScript();
    const current = script.match(/const BUILD_VERSION = ("[^"]*")/)[1];
    const { session, reloads } = drive(script, { versionResponse: okJson(JSON.parse(current)) });
    session.fireOpen();
    await flush();
    expect(reloads()).toBe(0);
  });

  it('non-ok /api/version is a silent no-op', async () => {
    const script = await overlayScript();
    const { session, reloads } = drive(script, { versionResponse: { ok: false, status: 429, json: () => Promise.reject(new Error('no body')) } });
    session.fireOpen();
    await flush();
    expect(reloads()).toBe(0);
  });

  it('a fresh reload timestamp in localStorage blocks a second reload', async () => {
    const script = await overlayScript();
    const { session, reloads } = drive(script, {
      versionResponse: okJson('not-this-build'),
      localStorage: { 'multichat-ov-reload-at': String(Date.now()) },
    });
    session.fireOpen();
    await flush();
    expect(reloads()).toBe(0);
  });
});
