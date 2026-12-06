import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = join(dirname(fileURLToPath(import.meta.url)), '../src/cli.ts');

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'bloatless-detect-'));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

test('without Sonda, bloatless explains how to set it up for the framework', () => {
  const dir = project({ 'package.json': JSON.stringify({ scripts: { build: 'nuxt build' }, dependencies: { nuxt: '4' } }) });
  const res = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, dir], { encoding: 'utf8' });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /measures builds with Sonda/);
  assert.match(res.stderr, /sonda\/nuxt/);
  assert.match(res.stderr, /npm add -D sonda/);
});
