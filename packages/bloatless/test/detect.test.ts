import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { configFromScript, detectProject } from '../src/detect.ts';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '../src/cli.ts');
const fixtures = join(here, '../../../fixtures');

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'bloatless-detect-'));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

test('configFromScript finds a --config path in the build script', () => {
  assert.deepEqual(configFromScript('cross-env X=1 rsbuild build --config ../../rsbuild.config.ts --config-loader jiti', '/repo/apps/web'), {
    tool: 'rsbuild',
    path: '/repo/rsbuild.config.ts',
  });
  assert.equal(configFromScript('webpack-cli -c build/prod.js', '/p')?.path, '/p/build/prod.js');
  assert.equal(configFromScript('webpack-cli -c build/prod.js', '/p')?.tool, 'webpack');
  assert.equal(configFromScript('vite build', '/p'), undefined);
});

test('the bundler comes from the config file the app has, not just its dependencies', () => {
  // Depends on Vite and webpack, but only has a webpack config, like jitsi-meet.
  const both = project({
    'package.json': JSON.stringify({ devDependencies: { vite: '8', webpack: '5' } }),
    'webpack.config.js': 'module.exports = {}',
  });
  assert.equal(detectProject(both).bundler, 'webpack');

  // A monorepo app whose webpack is installed at the root, so its package.json doesn't list it.
  const mono = project({
    'package-lock.json': '{}',
    'apps/web/package.json': JSON.stringify({ scripts: { build: 'webpack' } }),
    'apps/web/webpack.config.js': 'module.exports = {}',
  });
  const app = detectProject(join(mono, 'apps/web'));
  assert.equal(app.bundler, 'webpack');
  assert.equal(app.packageManager, 'npm', 'the lockfile at the repo root sets the package manager');

  assert.equal(detectProject(project({ 'package.json': '{}', 'rsbuild.config.ts': 'export default {}' })).bundler, 'rsbuild');
  assert.equal(detectProject(project({ 'package.json': '{}', 'vite.config.ts': 'export default {}' })).bundler, 'vite');
  const named = detectProject(project({ 'package.json': JSON.stringify({ scripts: { build: 'rspack build -c config/rspack.prod.js' } }) }));
  assert.equal(named.bundler, 'rspack');
  assert.match(named.bundlerConfig!, /config\/rspack\.prod\.js$/);
});

test('Rsbuild end to end', { skip: !existsSync(join(fixtures, 'rsbuild-app/node_modules')) && 'fixture not installed' }, () => {
  const res = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, '--json', '--no-cache', join(fixtures, 'rsbuild-app')], {
    encoding: 'utf8',
    timeout: 180_000,
  });
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.bundler, 'rsbuild');
  assert.deepEqual(report.pages.map((p: { name: string }) => p.name), ['/']);
  const found = new Set(report.findings.map((f: { kind: string }) => f.kind));
  for (const k of ['eager-package', 'defeated-lazy', 'replaceable', 'commonjs', 'duplicate', 'locales']) assert.ok(found.has(k), `missing ${k}`);
});

test('a TypeScript webpack config loads', { skip: !existsSync(join(fixtures, 'webpack-app/node_modules')) && 'fixture not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'bloatless-wts-'));
  cpSync(join(fixtures, 'webpack-app/src'), join(dir, 'src'), { recursive: true });
  cpSync(join(fixtures, 'webpack-app/package.json'), join(dir, 'package.json'));
  symlinkSync(join(fixtures, 'webpack-app/node_modules'), join(dir, 'node_modules'), 'dir');
  writeFileSync(
    join(dir, 'webpack.config.ts'),
    [
      "import path from 'node:path';",
      "import type { Configuration } from 'webpack';",
      'const config = (): Configuration => ({',
      "  entry: { main: './src/main.js' },",
      "  output: { path: path.resolve(import.meta.dirname, 'dist'), filename: '[name].[contenthash].js' },",
      '});',
      'export default config;',
    ].join('\n'),
  );
  const res = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, '--json', dir], { encoding: 'utf8', timeout: 180_000 });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).bundler, 'webpack');
});
