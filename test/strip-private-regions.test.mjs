// Covers tools/strip-private-regions.mjs: balanced regions are removed with
// their marker lines, unbalanced / nested / one-line markers fail, and the CLI
// exits 1 (leaving the dir flagged) on any of them. The marker word is built
// at runtime so this published file carries no marker text itself.
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripRegions, stripDir } from '../tools/strip-private-regions.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(DIR, '..', 'tools', 'strip-private-regions.mjs');
const M = ['oss', 'strip'].join('-');
const START = `// ${M}:start`;
const END = `// ${M}:end`;

let tmpDirs = [];
function makeTmpDir() {
  const d = mkdtempSync(path.join(tmpdir(), 'strip-regions-'));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  tmpDirs = [];
});

describe('stripRegions', () => {
  it('removes a balanced region and both marker lines', () => {
    const src = ['a', START, 'secret 1', 'secret 2', END, 'b', ''].join('\n');
    const res = stripRegions(src);
    expect(res.text).toBe('a\nb\n');
    expect(res.regions).toBe(1);
  });

  it('handles several regions and any comment syntax', () => {
    const src = ['a', `<!-- ${M}:start -->`, 'x', `<!-- ${M}:end -->`, 'b', `/* ${M}:start */`, 'y', `/* ${M}:end */`, 'c'].join('\n');
    const res = stripRegions(src);
    expect(res.text).toBe('a\nb\nc');
    expect(res.regions).toBe(2);
  });

  it('leaves text with no markers untouched', () => {
    expect(stripRegions('one\ntwo\n').text).toBe('one\ntwo\n');
  });

  it('throws on a start with no end', () => {
    expect(() => stripRegions(['a', START, 'b'].join('\n'), 'f.js')).toThrow(/f\.js:2: .*never closed/);
  });

  it('throws on an end with no start', () => {
    expect(() => stripRegions(['a', END].join('\n'), 'f.js')).toThrow(/f\.js:2: .*no open region/);
  });

  it('throws on nested regions', () => {
    expect(() => stripRegions([START, START, END, END].join('\n'), 'f.js')).toThrow(/f\.js:2: nested/);
  });

  it('throws when start and end share one line', () => {
    expect(() => stripRegions(`// ${M}:start ${M}:end`)).toThrow(/one line/);
  });
});

describe('stripDir / CLI', () => {
  it('strips nested directories in place and reports counts', () => {
    const root = makeTmpDir();
    mkdirSync(path.join(root, 'sub'));
    writeFileSync(path.join(root, 'sub', 'a.js'), ['keep', START, 'drop', END, ''].join('\n'));
    writeFileSync(path.join(root, 'b.md'), 'plain\n');
    const { regionsByFile, errors } = stripDir(root);
    expect(errors).toEqual([]);
    expect(regionsByFile).toEqual({ [path.join('sub', 'a.js')]: 1 });
    expect(readFileSync(path.join(root, 'sub', 'a.js'), 'utf8')).toBe('keep\n');
  });

  it('CLI exits 0 on a balanced tree', () => {
    const root = makeTmpDir();
    writeFileSync(path.join(root, 'a.js'), ['x', START, 'y', END].join('\n'));
    const r = spawnSync('node', [CLI, root], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(readFileSync(path.join(root, 'a.js'), 'utf8')).toBe('x');
  });

  it('CLI exits 1 on an unbalanced file and names it', () => {
    const root = makeTmpDir();
    writeFileSync(path.join(root, 'bad.js'), ['x', START, 'y'].join('\n'));
    const r = spawnSync('node', [CLI, root], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('bad.js');
  });

  it('CLI exits 1 on nested markers', () => {
    const root = makeTmpDir();
    writeFileSync(path.join(root, 'bad.js'), [START, START, END, END].join('\n'));
    const r = spawnSync('node', [CLI, root], { encoding: 'utf8' });
    expect(r.status).toBe(1);
  });

  it('flags marker-ish text that survives the strip (a stray marker word)', () => {
    const root = makeTmpDir();
    // A line mentioning the marker word without :start/:end is not a marker and
    // is not stripped, so the leftover check must fail the run.
    writeFileSync(path.join(root, 'note.md'), `see the ${M} notes\n`);
    const { errors } = stripDir(root);
    expect(errors.join('\n')).toContain('note.md');
    const r = spawnSync('node', [CLI, root], { encoding: 'utf8' });
    expect(r.status).toBe(1);
  });
});
