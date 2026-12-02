// One test per fix shipped in 2026.11.12.1, each through the real entry point
// it protects (worker.fetch, ChatHub.handleIngestYt or the IRC parser), with
// mocked bindings. See CHANGELOG.md [2026.11.12.1].
import { describe, it, expect, vi, afterEach } from 'vitest';
import worker, { safeEqual, parseUsernotice } from '../src/worker.js';
import { makeHub, req } from './helpers/makeHub.js';
import { logEvents } from './helpers/logEvents.js';

afterEach(() => vi.restoreAllMocks());

describe('renewal-cron chat rows are caller-scoped', () => {
  const forged = { user: 'Mallory', text: 'hi', isMod: true, verified: true, kind: 'superchat', amount: '$500', ytId: 'yt-forged', authorId: 'UC-forged' };

  it('drops mod/verified badges, any other paid kind and the dedupe id from a raidq-caller row', async () => {
    const { hub } = makeHub();
    const res = await hub.handleIngestYt(req(forged, { caller: 'raidq' }));
    expect(res.status).toBe(200);
    expect(hub.ring).toHaveLength(1);
    const row = hub.ring[0];
    expect(row.user).toBe('Mallory');
    for (const field of ['isMod', 'verified', 'kind', 'amount', 'ytId', 'authorId']) {
      expect(row[field], field).toBeUndefined();
    }
    expect(hub.recentYtIds.has('yt-forged')).toBe(false);
  });

  it('keeps the renewal payload the cron sent, and only that', async () => {
    const { hub } = makeHub();
    const renewal = { user: 'Alice', text: 'Renewed membership', kind: 'member_renewed', amount: 'month 3', isMember: true };
    const res = await hub.handleIngestYt(req({ ...renewal, isMod: true, verified: true }, { caller: 'raidq' }));
    expect(res.status).toBe(200);
    expect(hub.ring[0]).toMatchObject({ user: 'Alice', kind: 'member_renewed', amount: 'month 3', isMember: true });
    expect(hub.ring[0].isMod).toBeUndefined();
    expect(hub.ring[0].verified).toBeUndefined();
  });

  it('leaves a poller row untouched', async () => {
    const { hub } = makeHub();
    await hub.handleIngestYt(req(forged, { caller: 'poller' }));
    expect(hub.ring[0]).toMatchObject({ isMod: true, verified: true, kind: 'superchat', amount: '$500', ytId: 'yt-forged', authorId: 'UC-forged' });
  });
});

describe('request bodies are capped while they are read', () => {
  it('stops reading a chunked /eventsub/callback body at the cap instead of buffering it', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(16 * 1024);
    const body = new ReadableStream({
      pull(controller) {
        if (++pulled > 200) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const res = await worker.fetch(new Request('https://x/eventsub/callback', { method: 'POST', body, duplex: 'half' }), {}, {});
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThan(20); // 64KB cap = 4 chunks, plus stream read-ahead; never all 200
  });

  it('decodes a multi-byte character split across two chunks', async () => {
    const sent = { user: 'Zoë', text: 'ok 😀' };
    const bytes = new TextEncoder().encode(JSON.stringify(sent));
    const cut = bytes.indexOf(0xf0) + 2; // inside the 4-byte emoji
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, cut));
        controller.enqueue(bytes.slice(cut));
        controller.close();
      },
    });
    let forwarded;
    const env = {
      MULTICHAT_INGEST_SECRET: 'ingest-secret-test',
      HUB: { getByName: () => ({ fetch: async (url, init) => { forwarded = init.body; return new Response('ok'); } }) },
    };
    const res = await worker.fetch(new Request('https://x/ingest/yt', {
      method: 'POST', headers: { 'X-Multichat-Secret': 'ingest-secret-test' }, body, duplex: 'half',
    }), env, {});
    expect(res.status).toBe(200);
    expect(JSON.parse(forwarded)).toEqual(sent);
  });
});

describe('GET /api/version', () => {
  it('returns the commit scripts/deploy.sh baked in as COMMIT_SHA', async () => {
    const res = await worker.fetch(new Request('https://x/api/version'), { COMMIT_SHA: 'abc1234' }, {});
    const body = await res.json();
    expect(body.commit).toBe('abc1234');
    expect(typeof body.releaseVersion).toBe('string');
  });
});

describe('safeEqual', () => {
  it('never matches an empty string, so a secret set to "" is not satisfied by an empty ?t=', async () => {
    expect(safeEqual('', '')).toBe(false);
    const res = await worker.fetch(new Request('https://x/events?t='), { MULTICHAT_VIEW_SECRET: '' }, {});
    expect(res.status).toBe(401);
  });
});

describe('GET /overlay', () => {
  it('logs at most 64 characters of a rejected param', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const res = await worker.fetch(new Request('https://x/overlay?bg=' + 'z'.repeat(5000)), {}, {});
    expect(res.status).toBe(200);
    const [ev] = logEvents(spy, 'overlay_param_reject');
    expect(ev.key).toBe('bg');
    expect(ev.raw).toHaveLength(64);
  });
});

describe('/ingest/yt heartbeat counts', () => {
  it('ignores a negative or fractional count like an absent field', async () => {
    const { hub } = makeHub();
    const res = await hub.handleIngestYt(req({ type: 'heartbeat', viewers: -5, likes: 1.5 }));
    expect(res.status).toBe(200);
    expect(hub.ytViewers).toBeNull();
    expect(hub.ytLikes).toBeNull();
    expect(hub.ytCountsAt).toBe(0);
  });
});

describe('parseUsernotice', () => {
  it('ignores a msg-id named like an inherited object member', () => {
    const line = (msgId) => `@display-name=ronni;login=ronni;msg-id=${msgId};system-msg=hello :tmi.twitch.tv USERNOTICE #dallas`;
    expect(parseUsernotice(line('sub'))?.kind).toBe('sub'); // the line shape itself parses
    for (const msgId of ['constructor', 'toString', '__proto__']) {
      expect(parseUsernotice(line(msgId))).toBeNull();
    }
  });
});

describe('POST /tts', () => {
  it('drops the orphaned half when the 200-char cap lands inside an emoji', async () => {
    const { hub } = makeHub();
    const run = vi.fn(async () => new Response('fake-audio', { headers: { 'content-type': 'audio/mpeg' } }));
    const env = {
      MULTICHAT_OVERLAY_SECRET: 'ov-secret-test',
      HUB: { getByName: () => ({ fetch: (url, init) => hub.fetch(new Request(url, init)) }) },
      AI: { run },
    };
    const res = await worker.fetch(new Request('https://x/tts?t=ov-secret-test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'a'.repeat(199) + '😀' }),
    }), env, {});
    expect(res.status).toBe(200);
    expect(run.mock.calls[0][1].text).toBe('a'.repeat(199));
  });
});
