import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseTestCounts } from '../src/checks-run.ts';
import type { Report } from '../src/types.ts';
import { compare, noise } from '../src/verify.ts';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '../src/cli.ts');
const fixture = join(here, '../../../fixtures/vite-app');

const report = (pages: Record<string, number>, keys: string[] = []): Report => ({
  bloatless: 'test',
  bundler: 'test',
  pages: Object.entries(pages).map(([name, b]) => ({ name, compressedBytes: b, rawBytes: b * 3 })),
  findings: keys.map((key) => ({ kind: 'eager-package', key, title: `${key} title`, detail: '', fix: '', savings: 1000, pages: [] })),
  hasImportGraph: true,
  notes: [],
});
const passed = { status: 'passed' as const };
const skipped = { status: 'skipped' as const };
const base = { ref: 'HEAD', sha: 'abc1234def' };

test('compare: smaller with checks passing is ok, and lists fixed and new findings', () => {
  const r = compare(base, report({ '/': 120_000 }, ['a', 'b']), report({ '/': 60_000 }, ['b', 'c']), passed, skipped);
  assert.equal(r.ok, true);
  assert.equal(r.smaller, true);
  assert.equal(r.verdict, 'Smaller, and nothing broke.');
  assert.deepEqual(r.fixed.map((f) => f.title), ['a title']);
  assert.deepEqual(r.added.map((f) => f.title), ['c title']);
  assert.deepEqual(r.pages, [{ name: '/', before: 120_000, after: 60_000, delta: -60_000 }]);
});

test('compare: growth beyond noise fails, growth within noise does not', () => {
  assert.equal(compare(base, report({ '/': 100_000 }), report({ '/': 100_400 }), passed, passed).ok, true);
  const grew = compare(base, report({ '/': 100_000, '/a': 5_000 }), report({ '/': 103_000, '/a': 5_000 }), passed, passed);
  assert.equal(grew.ok, false);
  assert.deepEqual(grew.grew, ['/']);
  assert.equal(grew.verdict, '/ got bigger.');
  assert.equal(noise(100_000), 500);
});

test('compare: failing tests and types fail the check, even when smaller', () => {
  const r = compare(base, report({ '/': 100_000 }), report({ '/': 50_000 }), { status: 'failed' }, { status: 'failed' });
  assert.equal(r.ok, false);
  assert.equal(r.verdict, 'Smaller, but the tests failed and the type check failed.');
});

test('compare: new and removed pages are listed without failing', () => {
  const r = compare(base, report({ '/': 1000 }), report({ '/': 1000, '/new': 500 }), passed, passed);
  assert.equal(r.ok, true);
  assert.deepEqual(r.pages.find((p) => p.name === '/new'), { name: '/new', before: undefined, after: 500, delta: 500 });
});

test('parseTestCounts reads common test runner summaries', () => {
  assert.deepEqual(parseTestCounts(' Test Files  3 passed (3)\n      Tests  2 failed | 212 passed (214)\n'), { passed: 212, failed: 2 });
  assert.deepEqual(parseTestCounts('Tests:       1 failed, 213 passed, 214 total'), { passed: 213, failed: 1 });
  assert.deepEqual(parseTestCounts('# tests 28\n# pass 28\n# fail 0'), { passed: 28, failed: 0 });
  assert.deepEqual(parseTestCounts('  28 passing (2s)\n  1 failing'), { passed: 28, failed: 1 });
  assert.deepEqual(parseTestCounts('nothing here'), {});
});

const git = (cwd: string, ...args: string[]) =>
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });

test('verify end to end: a fix is smaller, a broken test fails, node_modules survives', { skip: !existsSync(join(fixture, 'node_modules')) && 'fixture not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'bloatless-verify-'));
  for (const f of ['index.html', 'package.json', 'package-lock.json', 'vite.config.js', 'src']) cpSync(join(fixture, f), join(dir, f), { recursive: true });
  symlinkSync(join(fixture, 'node_modules'), join(dir, 'node_modules'), 'dir');
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  const installed = readdirSync(join(fixture, 'node_modules')).length;

  const run = () =>
    spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, 'verify', '--json', dir], { encoding: 'utf8', timeout: 180_000 });

  const unchanged = run();
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.equal(JSON.parse(unchanged.stdout).unchanged, true);

  writeFileSync(join(dir, 'src/utils/index.js'), "export * from './date.js';\n");
  const fixed = run();
  assert.equal(fixed.status, 0, fixed.stderr);
  const result = JSON.parse(fixed.stdout);
  assert.equal(result.ok, true);
  assert.equal(result.smaller, true);
  assert.ok(result.totalBefore - result.totalAfter > 50_000, `saved ${result.totalBefore - result.totalAfter}`);
  assert.ok(result.fixed.some((f: { title: string }) => f.title.startsWith('chart.js')));

  // The temporary worktree linked node_modules; removing it must leave the real one alone.
  assert.equal(readdirSync(join(fixture, 'node_modules')).length, installed);
  assert.ok(lstatSync(join(dir, 'node_modules')).isSymbolicLink());

  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  pkg.scripts.test = 'node -e "process.exit(1)"';
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
  const broken = run();
  assert.equal(broken.status, 1);
  assert.match(JSON.parse(broken.stdout).verdict, /the tests failed/);
});
