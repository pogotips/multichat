#!/usr/bin/env node
// Removes marked private regions from a staged copy of the tree.
// Usage: node tools/strip-private-regions.mjs <stage-dir>
//
// A line containing "<MARK>:start" opens a region and a line containing
// "<MARK>:end" closes it, where <MARK> is the marker word built below (it is
// assembled at runtime so this published file never carries the marker text
// itself). The two marker lines and everything between them are deleted.
// Any comment syntax works (//, a block comment, an HTML comment, #), since
// only the substring is matched. Regions never nest.
//
// Exit 0 on success. Exit 1 (and nothing is reported as clean) when any text
// file has an unbalanced or nested marker, or when marker text is still
// present anywhere in the dir after stripping.
import { readFileSync, writeFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MARK = ['oss', 'strip'].join('-');
const START = `${MARK}:start`;
const END = `${MARK}:end`;

// Returns { text, regions }. Throws Error with a message naming the problem and
// the 1-based line (prefixed by `label`) on unbalanced or nested markers.
export function stripRegions(text, label = 'input') {
  const lines = text.split('\n');
  const out = [];
  let openAt = 0;
  let regions = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isStart = line.includes(START);
    const isEnd = line.includes(END);
    if (isStart && isEnd) throw new Error(`${label}:${i + 1}: start and end marker on one line`);
    if (isStart) {
      if (openAt) throw new Error(`${label}:${i + 1}: nested start marker (region open since line ${openAt})`);
      openAt = i + 1;
      continue;
    }
    if (isEnd) {
      if (!openAt) throw new Error(`${label}:${i + 1}: end marker with no open region`);
      openAt = 0;
      regions++;
      continue;
    }
    if (!openAt) out.push(line);
  }
  if (openAt) throw new Error(`${label}:${openAt}: start marker never closed`);
  return { text: out.join('\n'), regions };
}

function walk(dir, files = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.wrangler') continue;
      walk(path.join(dir, entry.name), files);
    } else if (entry.isFile()) {
      files.push(path.join(dir, entry.name));
    }
  }
  return files;
}

// Strips every text file under `root` in place. Returns { regionsByFile, errors }.
// Marker text surviving anywhere is an error.
export function stripDir(root) {
  const regionsByFile = {};
  const errors = [];
  for (const file of walk(root)) {
    const buf = readFileSync(file);
    if (buf.includes(0)) continue; // binary: never carries markers
    const text = buf.toString('utf8');
    if (!text.includes(MARK)) continue;
    const rel = path.relative(root, file);
    try {
      const res = stripRegions(text, rel);
      writeFileSync(file, res.text, 'utf8');
      if (res.regions) regionsByFile[rel] = res.regions;
      if (res.text.includes(MARK)) errors.push(`${rel}: marker text survives the strip`);
    } catch (e) {
      errors.push(e.message);
    }
  }
  return { regionsByFile, errors };
}

// realpath both sides: a symlinked tmp dir (macOS /var -> /private/var) would otherwise make the CLI silently do nothing.
const isMain = process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(process.argv[1]));
if (isMain) {
  const root = process.argv[2];
  if (!root) {
    console.error('usage: strip-private-regions.mjs <stage-dir>');
    process.exit(2);
  }
  const { regionsByFile, errors } = stripDir(root);
  if (errors.length) {
    console.error('strip failed:');
    for (const e of errors) console.error(`  ${e}`);
    process.exit(1);
  }
  const total = Object.values(regionsByFile).reduce((a, b) => a + b, 0);
  console.log(`strip: ${total} region(s) removed from ${Object.keys(regionsByFile).length} file(s)`);
}
