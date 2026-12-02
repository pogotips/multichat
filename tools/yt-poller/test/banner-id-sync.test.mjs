import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { BANNER_ID_RE } from '../redirect.mjs';

// redirect.mjs cannot import from the Worker, so the banner-id pattern is
// copied by hand. This pins the two copies together.
describe('banner id regex stays in sync with the Worker', () => {
  it('YT_REDIRECT_BANNER_ID_RE in src/worker.js equals BANNER_ID_RE', () => {
    const src = readFileSync(new URL('../../../src/worker.js', import.meta.url), 'utf8');
    const marker = 'const YT_REDIRECT_BANNER_ID_RE = ';
    const start = src.indexOf(marker);
    if (start === -1) {
      throw new Error(`${marker.trim()} not found in src/worker.js; update banner-id-sync.test.mjs if it was renamed`);
    }
    const end = src.indexOf(';', start);
    const literal = src.slice(start + marker.length, end).trim();
    expect(literal).toBe(String(BANNER_ID_RE));
  });
});
