// Quiet-chat zombie-watchdog backoff state (createQuietBackoff in
// watchdog.mjs). poller.mjs is not import-safe (side effects on import), so
// the state lives in a factory the tests can drive directly, plus a static
// guard that poller.mjs uses it instead of module-level variables.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createQuietBackoff, selectWatchdogThreshold } from '../watchdog.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const POLLER_DIR = path.join(DIR, '..');

describe('createQuietBackoff', () => {
  it('starts with no fires and no recovery age cap', () => {
    const q = createQuietBackoff();
    expect(q.fires).toBe(0);
    expect(q.takeRecoveryAgeCap()).toBeNull();
  });

  it('a zombie fire counts once and hands out the age cap for one reconnect only', () => {
    const q = createQuietBackoff();
    q.onZombieFire(15);
    expect(q.fires).toBe(1);
    expect(q.takeRecoveryAgeCap()).toBe(16 * 60_000);
    expect(q.takeRecoveryAgeCap()).toBeNull();
  });

  it('three fires in a row climb the 15 / 30 / 60 minute ladder and stay at 60', () => {
    const q = createQuietBackoff();
    const minAt = () => selectWatchdogThreshold({ gateEnabled: true, liveness: 'live', quietFires: q.fires }).min;
    const seen = [];
    for (let i = 0; i < 3; i++) {
      seen.push(minAt());
      q.onZombieFire(minAt());
    }
    expect(q.fires).toBe(3);
    expect(seen).toEqual([15, 30, 60]);
    expect(minAt()).toBe(60);
  });

  it('a new message resets fires but does not clear a pending age cap', () => {
    const q = createQuietBackoff();
    q.onZombieFire(30);
    q.onMessage();
    expect(q.fires).toBe(0);
    expect(q.takeRecoveryAgeCap()).toBe(31 * 60_000);
  });

  it('a zombie-watchdog end keeps fires and the age cap', () => {
    const q = createQuietBackoff();
    q.onZombieFire(15);
    q.onEnd('zombie watchdog: sustained fetched=0');
    expect(q.fires).toBe(1);
    expect(q.takeRecoveryAgeCap()).toBe(16 * 60_000);
  });

  it.each([
    ['an error end', 'too many consecutive errors'],
    ['undefined', undefined],
    ['empty string', ''],
  ])('%s resets fires and the age cap', (_label, reason) => {
    const q = createQuietBackoff();
    q.onZombieFire(15);
    q.onZombieFire(30);
    q.onEnd(reason);
    expect(q.fires).toBe(0);
    expect(q.takeRecoveryAgeCap()).toBeNull();
  });
});

describe('poller.mjs wiring', () => {
  it('uses createQuietBackoff and no longer holds the loose module-level variables', () => {
    const src = fs.readFileSync(path.join(POLLER_DIR, 'poller.mjs'), 'utf8');
    expect(src).toContain('createQuietBackoff');
    expect(src).not.toContain('quietZombieFires');
    expect(src).not.toContain('nextRecoveryAgeCapMs');
  });
});
