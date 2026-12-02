// In-flight request coalescing for the Twitch token getters (audit F13).
// On a cold DO, startHeartbeat fires the viewer poll and EventSub reconcile
// together; both reach getTwitchAppToken, and the follower poll plus the scope
// check both reach getTwitchUserToken. Twitch rotates the user refresh token
// on use, so two concurrent refreshes would replay one token.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { makeHub, makeStorage } from './helpers/makeHub.js';

const TOKEN_URL = 'https://id.twitch.tv/oauth2/token';

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// Stub fetch so the token endpoint resolves only when the test releases it.
function stubTokenEndpoint(makeResponse) {
  const gate = deferred();
  const calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    calls.push({ url: String(url), body: String(init && init.body) });
    await gate.promise;
    return makeResponse(calls.length);
  }));
  return { calls, release: () => gate.resolve() };
}

const okJson = (obj) => ({ ok: true, status: 200, json: async () => obj });
const failed = () => ({ ok: false, status: 400, json: async () => ({}) });

const appEnv = { TWITCH_CLIENT_ID: 'cid', TWITCH_CLIENT_SECRET: 'csecret' };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('getTwitchAppToken coalescing', () => {
  it('two concurrent cold calls share one token request', async () => {
    const { hub } = makeHub({ envOverrides: appEnv });
    const ep = stubTokenEndpoint(() => okJson({ access_token: 'app-tok', expires_in: 3600 }));
    const p1 = hub.getTwitchAppToken();
    const p2 = hub.getTwitchAppToken();
    await Promise.resolve();
    ep.release();
    const [a, b] = await Promise.all([p1, p2]);
    expect(a).toBe('app-tok');
    expect(b).toBe('app-tok');
    expect(ep.calls.filter((c) => c.url === TOKEN_URL)).toHaveLength(1);
  });

  it('clears the in-flight field once settled, so an expired cache refetches', async () => {
    const { hub } = makeHub({ envOverrides: appEnv });
    const ep = stubTokenEndpoint((n) => okJson({ access_token: `app-tok-${n}`, expires_in: 3600 }));
    const p1 = hub.getTwitchAppToken();
    ep.release();
    expect(await p1).toBe('app-tok-1');
    hub.twTokenExp = 0;
    expect(await hub.getTwitchAppToken()).toBe('app-tok-2');
    expect(ep.calls).toHaveLength(2);
  });

  it('a failed request returns null to both callers and clears the field', async () => {
    const { hub } = makeHub({ envOverrides: appEnv });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ep = stubTokenEndpoint(() => failed());
    const p1 = hub.getTwitchAppToken();
    const p2 = hub.getTwitchAppToken();
    await Promise.resolve();
    ep.release();
    expect(await Promise.all([p1, p2])).toEqual([null, null]);
    expect(ep.calls).toHaveLength(1);
    expect(await hub.getTwitchAppToken()).toBe(null);
    expect(ep.calls).toHaveLength(2);
    errSpy.mockRestore();
  });
});

describe('getTwitchUserToken coalescing', () => {
  const userHub = () => makeHub({
    envOverrides: appEnv,
    storage: makeStorage({ twUserRefreshToken: 'refresh-old' }),
  });
  const rotated = (n = 1) => okJson({ access_token: `user-tok-${n}`, refresh_token: `refresh-new-${n}`, expires_in: 3600 });

  it('two concurrent cold calls send one refresh and store the rotated token', async () => {
    const { hub } = userHub();
    const ep = stubTokenEndpoint((n) => rotated(n));
    const p1 = hub.getTwitchUserToken();
    const p2 = hub.getTwitchUserToken();
    await new Promise((r) => setTimeout(r, 0));
    ep.release();
    const [a, b] = await Promise.all([p1, p2]);
    expect(a).toBe('user-tok-1');
    expect(b).toBe('user-tok-1');
    const posts = ep.calls.filter((c) => c.url === TOKEN_URL && c.body.includes('grant_type=refresh_token'));
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toContain('refresh_token=refresh-old');
    expect(await hub.ctx.storage.get('twUserRefreshToken')).toBe('refresh-new-1');
  });

  it('clears the in-flight field once settled, so an expired cache refreshes again', async () => {
    const { hub } = userHub();
    const ep = stubTokenEndpoint((n) => rotated(n));
    const p1 = hub.getTwitchUserToken();
    ep.release();
    expect(await p1).toBe('user-tok-1');
    hub.twUserTokenExp = 0;
    expect(await hub.getTwitchUserToken()).toBe('user-tok-2');
    expect(ep.calls).toHaveLength(2);
  });

  it('a failed refresh returns null to both callers and clears the field', async () => {
    const { hub } = userHub();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ep = stubTokenEndpoint(() => failed());
    const p1 = hub.getTwitchUserToken();
    const p2 = hub.getTwitchUserToken();
    await new Promise((r) => setTimeout(r, 0));
    ep.release();
    expect(await Promise.all([p1, p2])).toEqual([null, null]);
    expect(ep.calls).toHaveLength(1);
    expect(await hub.getTwitchUserToken()).toBe(null);
    expect(ep.calls).toHaveLength(2);
    errSpy.mockRestore();
  });
});
