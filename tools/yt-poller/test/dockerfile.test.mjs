// Guards the recurring failure class: a new top-level .mjs module gets
// imported by poller.mjs but never added to the Dockerfile's COPY line —
// works outside Docker (npm test, local `node poller.mjs` both run from
// source), crashes on import inside the container. Third occurrence of
// this exact bug is what prompted this test.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const POLLER_DIR = path.join(DIR, '..');

// Every local `.mjs` module reachable from poller.mjs, direct or transitive.
function collectLocalModules(entryFile) {
  const seen = new Set();
  const stack = [entryFile];
  while (stack.length > 0) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const content = fs.readFileSync(path.join(POLLER_DIR, file), 'utf8');
    for (const m of content.matchAll(/from\s+['"]\.\/(.+?\.mjs)['"]/g)) {
      if (!seen.has(m[1])) stack.push(m[1]);
    }
  }
  return seen;
}

// Every `.mjs` filename named across all COPY lines in the Dockerfile.
function collectDockerfileCopiedModules(dockerfileContent) {
  const copied = new Set();
  for (const line of dockerfileContent.split('\n')) {
    if (!line.trim().startsWith('COPY ')) continue;
    for (const token of line.trim().split(/\s+/)) {
      if (token.endsWith('.mjs')) copied.add(token);
    }
  }
  return copied;
}

describe('Dockerfile COPY vs poller.mjs import graph', () => {
  it('copies every local module poller.mjs imports, directly or transitively', () => {
    const required = collectLocalModules('poller.mjs');
    const dockerfile = fs.readFileSync(path.join(POLLER_DIR, 'Dockerfile'), 'utf8');
    const copied = collectDockerfileCopiedModules(dockerfile);
    const missing = [...required].filter((m) => !copied.has(m));
    expect(missing).toEqual([]);
  });

  it('the checker actually catches a missing module (sanity: fails against a stale COPY line)', () => {
    // Deliberately outdated fixture (predates capture.mjs, round-3's
    // rediscovery.mjs, M1's watchdog.mjs, and redirect.mjs) — every module poller.mjs has
    // grown since this COPY line was current must show up as missing.
    const staleDockerfile = 'COPY poller.mjs normalize.mjs recovery.mjs retry-queue.mjs yt-counts.mjs ./';
    const required = collectLocalModules('poller.mjs');
    const copied = collectDockerfileCopiedModules(staleDockerfile);
    const missing = [...required].filter((m) => !copied.has(m));
    expect(missing.sort()).toEqual(['capture.mjs', 'redirect.mjs', 'rediscovery.mjs', 'watchdog.mjs']);
  });
});

// 2026-12-02 outage: YouTube's /live headers grew past Node's 16 KB default, discovery
// failed with HPE_HEADER_OVERFLOW and the poller reported none_live during a live stream.
describe('Node HTTP header limit', () => {
  it('Dockerfile ENV and npm start both raise --max-http-header-size to at least 32768', () => {
    const dockerfile = fs.readFileSync(path.join(POLLER_DIR, 'Dockerfile'), 'utf8');
    const pkg = JSON.parse(fs.readFileSync(path.join(POLLER_DIR, 'package.json'), 'utf8'));
    const envLine = dockerfile.split('\n').find((l) => /^\s*ENV\s+NODE_OPTIONS/.test(l));
    expect(envLine).toBeDefined();
    const envMatch = envLine.match(/--max-http-header-size=(\d+)/);
    expect(envMatch).not.toBeNull();
    expect(Number(envMatch[1])).toBeGreaterThanOrEqual(32768);
    const startMatch = String(pkg.scripts.start).match(/--max-http-header-size=(\d+)/);
    expect(startMatch).not.toBeNull();
    expect(Number(startMatch[1])).toBeGreaterThanOrEqual(32768);
  });
});
