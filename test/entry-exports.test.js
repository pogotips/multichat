import { describe, it, expect } from 'vitest';
import * as entry from '../src/worker.js';

// workerd refuses to boot (local `wrangler dev`) when the entry module has a
// named export that is not a function or class. Production accepts it, so
// only this test catches the regression. Constants belong in src/lib.js.
describe('src/worker.js named exports', () => {
  it('are all functions or classes', () => {
    const bad = Object.entries(entry)
      .filter(([name, value]) => name !== 'default' && typeof value !== 'function')
      .map(([name]) => name);
    expect(bad).toEqual([]);
  });
});
