// Per-IP rate limit (audit F21) through the real fetch dispatch. Only the four
// unauthenticated page and metadata routes are limited, and it fails open.
import { describe, it, expect, vi } from 'vitest';
import worker from '../src/worker.js';

const IP = '203.0.113.7';

function limiter(impl) {
  return { limit: vi.fn(impl) };
}

function get(path, env, headers = { 'CF-Connecting-IP': IP }) {
  return worker.fetch(new Request(`https://x${path}`, { headers }), env, {});
}

describe('rate limit on unauthenticated page routes', () => {
  it('no RATE_LIMITER binding: request is served', async () => {
    const res = await get('/api/version', {});
    expect(res.status).toBe(200);
  });

  it('success true: served, keyed by CF-Connecting-IP, called once', async () => {
    const RATE_LIMITER = limiter(async () => ({ success: true }));
    const res = await get('/api/version', { RATE_LIMITER });
    expect(res.status).toBe(200);
    expect(RATE_LIMITER.limit).toHaveBeenCalledTimes(1);
    expect(RATE_LIMITER.limit).toHaveBeenCalledWith({ key: IP });
  });

  it('no CF-Connecting-IP header: key is unknown', async () => {
    const RATE_LIMITER = limiter(async () => ({ success: true }));
    await get('/api/version', { RATE_LIMITER }, {});
    expect(RATE_LIMITER.limit).toHaveBeenCalledWith({ key: 'unknown' });
  });

  it.each(['/', '/overlay', '/api/version', '/manifest.webmanifest'])('success false: GET %s is 429', async (path) => {
    const RATE_LIMITER = limiter(async () => ({ success: false }));
    const res = await get(path, { RATE_LIMITER });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(await res.text()).toBe('rate limited');
  });

  it('success false: other routes are never limited and never call the limiter', async () => {
    const RATE_LIMITER = limiter(async () => ({ success: false }));
    const env = { RATE_LIMITER, MULTICHAT_VIEW_SECRET: 'view-secret-test', MULTICHAT_INGEST_SECRET: 'ingest-secret-test' };
    const fav = await get('/favicon.ico', env);
    expect(fav.status).toBe(200);
    const ev = await get('/events?t=wrong', env);
    expect(ev.status).toBe(401);
    const ing = await worker.fetch(new Request('https://x/ingest/yt', { method: 'POST', body: '{}' }), env, {});
    expect(ing.status).toBe(401);
    expect(RATE_LIMITER.limit).not.toHaveBeenCalled();
  });

  it('limit rejects: fails open', async () => {
    const RATE_LIMITER = limiter(async () => { throw new Error('binding down'); });
    const res = await get('/api/version', { RATE_LIMITER });
    expect(res.status).toBe(200);
  });
});
