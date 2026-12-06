import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '../src/cli.ts');
const fixture = join(here, '../../../fixtures/vite-app');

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
  assert.equal(result.improved, true);
  const page = result.metrics.find((m: any) => m.plugin === 'bundle' && m.subject.key === '/');
  assert.ok(page.before - page.after > 50_000, `saved ${page.before - page.after}`);
  assert.ok(result.fixed.some((f: any) => f.finding.title.startsWith('chart.js')));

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
