// 2026-12-18: quiet-chat backoff for the zombie watchdog, the matching recovery
// age cap, and the named end-of-chat error.
import { describe, it, expect } from 'vitest';
import { parseChatData } from 'youtube-chat/dist/parser.js';
import {
  selectWatchdogThreshold, watchdogTick, zombieBackoffFactor,
  ZOMBIE_WATCHDOG_MIN, ZOMBIE_WATCHDOG_CYCLES, REDISCOVERY_MIN, LEGACY_ZOMBIE_WATCHDOG_MIN,
} from '../watchdog.mjs';
import { classifyYtItem, RECOVERY_AGE_CAP_MS } from '../recovery.mjs';

describe('zombie watchdog quiet-chat backoff', () => {
  it('doubles per quiet fire and caps at 4x', () => {
    expect([0, 1, 2, 3, 99].map(zombieBackoffFactor)).toEqual([1, 2, 4, 4, 4]);
    expect([-1, 1.5, NaN, undefined, null].map(zombieBackoffFactor)).toEqual([1, 1, 1, 1, 1]);
  });

  it('applies to live and unknown only, never to not_live or the kill switch', () => {
    const min = (liveness, gateEnabled = true) => selectWatchdogThreshold({ gateEnabled, liveness, quietFires: 2 }).min;
    expect(min('live')).toBe(ZOMBIE_WATCHDOG_MIN * 4);
    expect(min('unknown')).toBe(ZOMBIE_WATCHDOG_MIN * 4);
    expect(min('not_live')).toBe(REDISCOVERY_MIN);
    expect(min('live', false)).toBe(LEGACY_ZOMBIE_WATCHDOG_MIN);
  });

  it('defaults to the 15 min threshold when quietFires is omitted', () => {
    expect(selectWatchdogThreshold({ gateEnabled: true, liveness: 'live' })).toEqual({ min: ZOMBIE_WATCHDOG_MIN, cycles: ZOMBIE_WATCHDOG_CYCLES });
  });

  it('fires at 30 min, not 15, after one quiet fire', () => {
    const tick = (zeroStreak) => watchdogTick({
      liveChatSessionActive: true, zeroStreak, cycleFetched: 0, liveness: 'live', gateEnabled: true, quietFires: 1,
    });
    expect(tick(ZOMBIE_WATCHDOG_CYCLES - 1).fired).toBe(false);
    expect(tick(ZOMBIE_WATCHDOG_CYCLES * 2 - 1)).toEqual({ zeroStreak: 0, fired: true, event: 'zombie_watchdog_reconnect' });
  });
});

describe('recovery age cap override', () => {
  const armedAt = 1_800_000_000_000;
  const item = (ageMin) => ({ id: `m${ageMin}`, timestamp: new Date(armedAt - ageMin * 60_000) });

  it('drops a 20-minute-old item by default', () => {
    const r = classifyYtItem(item(20), { armed: true, armedAt, recoveredCount: 0 }, new Set());
    expect(20 * 60_000).toBeGreaterThan(RECOVERY_AGE_CAP_MS);
    expect(r.send).toBe(false);
  });

  it('recovers it when the zombie fire widened the cap, and still drops older', () => {
    const eph = { armed: true, armedAt, recoveredCount: 0, ageCapMs: 31 * 60_000 };
    expect(classifyYtItem(item(20), eph, new Set())).toMatchObject({ send: true, recovered: true });
    expect(classifyYtItem(item(40), eph, new Set()).send).toBe(false);
  });
});

describe('parseChatData end of chat', () => {
  it('throws a named error when YouTube sends no liveChatContinuation', () => {
    for (const data of [{}, { continuationContents: {} }, { responseContext: {} }]) {
      expect(() => parseChatData(data)).toThrow('Live chat ended (no liveChatContinuation in response)');
    }
  });
});
