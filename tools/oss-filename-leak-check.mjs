#!/usr/bin/env node
// Content-scan gate for publish-oss.sh: catches source-code comments that
// reference an excluded internal doc BY FILENAME (e.g. "see
// SHIP_REPORT_2020-01-01_example.md"). .oss-exclude keeps the doc itself out
// of the publish, but a comment naming it by filename still leaks its
// existence/date into published code — confirmed live 2026-08-18: 3 hits
// landed via a merged PR before this gate existed, 2 more found once the
// pattern set was widened to include *_REVIEW_*.md.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Derive content-scan substrings from .oss-exclude's own filename entries.
//
// Wildcard globs (e.g. "*_AUDIT_*.md" -> "_AUDIT_", "SHIP_REPORT_*.md" ->
// "SHIP_REPORT_") — a comment mentioning any of these tokens is naming an
// excluded doc by its naming convention, regardless of the specific
// date/suffix.
//
// M3 fix (2026-09-12 review, round 2): exact (non-wildcard) entries were
// previously assumed "already covered by their shared convention token" —
// false whenever an exact-name doc (the fast-follow list, the backlog doc,
// the consent-day runbook) doesn't share a wildcard's naming convention at
// all. Every non-wildcard, non-comment line now also contributes its
// basename as a literal pattern (case-sensitive) — scoped to `.md` entries
// specifically, matching this tool's own stated scope (internal DOC
// filenames), not infra excludes like `node_modules`/`.git`/`.dev.vars`/
// `wrangler.jsonc`/`.oss-exclude` itself, which would be pure noise (e.g.
// ".git" is a substring of ".gitignore").
export function derivePatterns(ossExcludeContent) {
  const patterns = new Set();
  for (const rawLine of ossExcludeContent.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.includes('*')) {
      const stripped = line.replace(/\*/g, '').replace(/\.md$/, '');
      if (stripped.length >= 4) patterns.add(stripped);
      continue;
    }
    if (!line.endsWith('.md')) continue; // infra excludes, not doc filenames — see comment above
    const basename = line.split('/').pop();
    if (basename) patterns.add(basename);
  }
  return [...patterns];
}

// Files this gate never scans: they necessarily contain the literal pattern
// strings as their own subject matter (glob source, denylist definitions,
// unit-test fixtures), not real leaks of an excluded doc's existence. The
// test/tool names must match publish-oss.sh's FORBIDDEN_EXCLUDES --exclude
// entries exactly (test/oss-filename-leak-check.test.mjs fails on drift);
// '.oss-exclude' is the one entry only this gate needs.
export const EXEMPT_FILES = [
  '.oss-exclude',
  'publish-oss.sh',
  'oss-filename-leak-check.mjs',
  'oss-filename-leak-check.test.mjs',
  'publish-oss-forbidden-gate.test.mjs',
  'publish-oss-post-sync-check.test.mjs',
  'publish-oss-word-forbidden-gate.test.mjs',
  'publish-oss-e2e.test.mjs',
];

export function scanDirForPatterns(dir, patterns, { excludeDirs = ['.git', 'node_modules'], excludeFiles = [] } = {}) {
  const hits = [];
  function walk(d) {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (excludeDirs.includes(entry.name)) continue;
        walk(path.join(d, entry.name));
      } else if (entry.isFile()) {
        if (excludeFiles.includes(entry.name)) continue;
        let content;
        try {
          content = readFileSync(path.join(d, entry.name), 'utf8');
        } catch {
          continue; // binary or unreadable — not a text leak vector
        }
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i++) {
          for (const p of patterns) {
            if (lines[i].includes(p)) {
              hits.push({ file: path.join(d, entry.name), line: i + 1, pattern: p, text: lines[i].trim() });
            }
          }
        }
      }
    }
  }
  walk(dir);
  return hits;
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const scanRoot = process.argv[2];
  if (!scanRoot) {
    console.error('usage: node oss-filename-leak-check.mjs <dir-to-scan>');
    process.exit(2);
  }
  const root = path.dirname(fileURLToPath(import.meta.url));
  const ossExcludePath = process.env.OSS_EXCLUDE_FILE
    ? path.resolve(process.env.OSS_EXCLUDE_FILE)
    : path.join(root, '..', '.oss-exclude');
  const patterns = derivePatterns(readFileSync(ossExcludePath, 'utf8'));
  const hits = scanDirForPatterns(scanRoot, patterns, {
    // See EXEMPT_FILES above (the publish-oss.sh gates' own code and tests).
    excludeFiles: EXEMPT_FILES,
  });
  if (hits.length) {
    console.error(`abort: internal doc filenames referenced in staged export content (${hits.length} hit(s)):`);
    for (const h of hits) console.error(`  ${h.file}:${h.line}: ${h.text}`);
    process.exit(1);
  }
  console.log('oss-filename-leak-check: clean');
  process.exit(0);
}
