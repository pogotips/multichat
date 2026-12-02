import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { startWithTimeout, abandonLiveChat, ATTACH_TIMEOUT_MS } from '../rediscovery.mjs';

// LiveChat-shaped fake whose start() settles when the test says so.
class FakeChat extends EventEmitter {
  constructor() {
    super();
    this.stops = [];
    this.startPromise = new Promise((resolve, reject) => {
      this.resolveStart = resolve;
      this.rejectStart = reject;
    });
  }
  start() {
    return this.startPromise;
  }
  stop(reason) {
    this.stops.push(reason);
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe('startWithTimeout', () => {
  it('defaults the deadline to 30 s', () => {
    expect(ATTACH_TIMEOUT_MS).toBe(30_000);
  });

  it('resolves started on a fast start', async () => {
    const chat = new FakeChat();
    chat.resolveStart(true);
    await expect(startWithTimeout(chat)).resolves.toEqual({ started: true, timedOut: false, error: null });
  });

  it('reports started false when start() resolves false', async () => {
    const chat = new FakeChat();
    chat.resolveStart(false);
    await expect(startWithTimeout(chat)).resolves.toEqual({ started: false, timedOut: false, error: null });
  });

  it('returns the error from a rejecting start', async () => {
    const chat = new FakeChat();
    const boom = new Error('boom');
    chat.rejectStart(boom);
    await expect(startWithTimeout(chat)).resolves.toEqual({ started: false, timedOut: false, error: boom });
  });

  it('turns a synchronous throw from start() into an error result', async () => {
    const chat = new FakeChat();
    chat.start = () => { throw new Error('sync'); };
    const r = await startWithTimeout(chat);
    expect(r.error.message).toBe('sync');
  });

  it('returns timedOut when start never settles', async () => {
    vi.useFakeTimers();
    const chat = new FakeChat();
    const p = startWithTimeout(chat, 1000);
    await vi.advanceTimersByTimeAsync(1001);
    await expect(p).resolves.toEqual({ started: false, timedOut: true, error: null });
    expect(chat.stops).toEqual([]);
  });

  it('after a timeout, a late resolve stops the chat and leaves only a no-op error listener', async () => {
    vi.useFakeTimers();
    const chat = new FakeChat();
    chat.on('start', () => {});
    chat.on('end', () => {});
    chat.on('chat', () => {});
    const p = startWithTimeout(chat, 1000);
    await vi.advanceTimersByTimeAsync(1001);
    await p;
    expect(chat.eventNames()).toEqual(['error']);
    chat.resolveStart(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(chat.stops).toHaveLength(1);
  });

  it('emitting error on an abandoned chat does not throw', async () => {
    vi.useFakeTimers();
    const chat = new FakeChat();
    const p = startWithTimeout(chat, 10);
    await vi.advanceTimersByTimeAsync(11);
    await p;
    expect(() => chat.emit('error', new Error('late'))).not.toThrow();
  });

  it('a late rejection after timeout is swallowed', async () => {
    vi.useFakeTimers();
    const chat = new FakeChat();
    const p = startWithTimeout(chat, 10);
    await vi.advanceTimersByTimeAsync(11);
    await p;
    chat.rejectStart(new Error('late reject'));
    await vi.advanceTimersByTimeAsync(0);
    expect(chat.stops).toEqual([]);
  });
});

describe('abandonLiveChat', () => {
  it('tolerates a stop() that throws', async () => {
    const chat = new FakeChat();
    chat.stop = () => { throw new Error('nope'); };
    abandonLiveChat(chat, Promise.resolve(true));
    await expect(Promise.resolve()).resolves.toBeUndefined();
  });
});
