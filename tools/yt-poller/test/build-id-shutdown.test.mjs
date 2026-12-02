import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeBuildId } from '../capture.mjs';
import { drainForShutdown } from '../retry-queue.mjs';

describe('computeBuildId', () => {
  const dirs = [];
  const mk = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'buildid-')); dirs.push(d); return d; };
  afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true }); });

  it('is stable, 12 hex, and changes with file content', () => {
    const d = mk();
    fs.writeFileSync(path.join(d, 'a.mjs'), 'one');
    const id = computeBuildId(d);
    expect(id).toMatch(/^[0-9a-f]{12}$/);
    expect(computeBuildId(d)).toBe(id);
    fs.writeFileSync(path.join(d, 'a.mjs'), 'two');
    expect(computeBuildId(d)).not.toBe(id);
  });

  it('ignores non-.mjs files and subdirectories', () => {
    const d = mk();
    fs.writeFileSync(path.join(d, 'a.mjs'), 'one');
    const id = computeBuildId(d);
    fs.writeFileSync(path.join(d, 'notes.txt'), 'x');
    fs.mkdirSync(path.join(d, 'sub'));
    fs.writeFileSync(path.join(d, 'sub', 'b.mjs'), 'y');
    fs.mkdirSync(path.join(d, 'dir.mjs'));
    expect(computeBuildId(d)).toBe(id);
  });

  it("returns 'unknown' for a missing dir", () => {
    expect(computeBuildId(path.join(os.tmpdir(), 'no-such-dir-buildid'))).toBe('unknown');
  });
});

describe('drainForShutdown', () => {
  it('empties the queue when sends succeed', async () => {
    const q = [1, 2, 3, 4, 5, 6];
    const sent = [];
    const r = await drainForShutdown(q, async (m) => { sent.push(m); return true; }, { deadlineMs: 1000 });
    expect(r).toEqual({ queued: 6, remaining: 0 });
    expect(sent.sort()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('resolves at the deadline when sends hang', async () => {
    const q = [1, 2];
    const t0 = Date.now();
    const r = await drainForShutdown(q, () => new Promise(() => {}), { deadlineMs: 50 });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(r.queued).toBe(2);
  });

  it('is a no-op on an empty queue', async () => {
    let calls = 0;
    const r = await drainForShutdown([], async () => { calls++; return true; });
    expect(r).toEqual({ queued: 0, remaining: 0 });
    expect(calls).toBe(0);
  });

  it('stops after a failed batch and leaves the items queued', async () => {
    const q = [1, 2];
    const r = await drainForShutdown(q, async () => false, { deadlineMs: 1000 });
    expect(r).toEqual({ queued: 2, remaining: 2 });
  });
});
