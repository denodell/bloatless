import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromePath } from 'stayfast';

const here = import.meta.dirname;
const cli = join(here, '../../stayfast/src/cli.ts');
const plugin = join(here, '../src/index.ts');

const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });

function stayfast(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) =>
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args], { encoding: 'utf8', timeout: 300_000, env: { ...process.env, NO_COLOR: '1' } }, (err, stdout, stderr) =>
      done({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    ),
  );
}

/** A page with a heading, and optionally a big script in the head that it never calls. */
const PAGE = (blocking: boolean) =>
  `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Shop</title>${blocking ? '<script src="/vendor.js"></script>' : ''}</head><body><h1>Shoes for every day of the week</h1><p>Free returns on every order.</p></body></html>\n`;
const VENDOR = Array.from({ length: 6000 }, (_, i) => `function unused${i}(a, b) { return [a, b, ${i}].map((x) => x * 2).join('-'); }`).join('\n');

test('verify catches a page that loads slower, and explain names the script', { skip: !chromePath() && 'Chrome not installed', timeout: 600_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stayfast-lighthouse-e2e-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'shop', private: true, type: 'module', scripts: { build: 'node build.mjs' } }));
  writeFileSync(join(dir, 'build.mjs'), "import { cpSync, existsSync, mkdirSync } from 'node:fs';\nmkdirSync('dist', { recursive: true });\nfor (const f of ['index.html', 'vendor.js']) if (existsSync(f)) cpSync(f, 'dist/' + f);\n");
  writeFileSync(join(dir, 'index.html'), PAGE(false));
  writeFileSync(join(dir, 'stayfast.config.mjs'), `import { pageLoad } from ${JSON.stringify(plugin)};\nexport default { app: { dir: 'dist' }, plugins: [pageLoad({ runs: 1 })] };\n`);
  writeFileSync(join(dir, '.gitignore'), 'node_modules\ndist\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'light page');

  writeFileSync(join(dir, 'index.html'), PAGE(true));
  writeFileSync(join(dir, 'vendor.js'), VENDOR);
  const run = await stayfast(['verify', '--no-tests', '--no-types', '--no-browser', dir]);
  assert.equal(run.code, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /Largest contentful paint\n {2}\/ +[\d.]+ (ms|s) -> [\d.]+ (ms|s) +\+/);
  // With one run each, total blocking time can move by chance too, so the verdict may start with "Faster, but".
  assert.match(run.stdout, /\n(Faster, but )?largest contentful paint on \/ got worse by \d+ ms\.\n$/i);
  assert.match(run.stdout, /New\n(.*\n)*? {2}Reduce unused JavaScript on \//);

  const check = await stayfast([dir]);
  assert.match(check.stdout, /^Page load\n {2}largest contentful paint\n/);
  const n = /(\d+) {2}Reduce unused JavaScript on \//.exec(check.stdout)?.[1];
  assert.ok(n, check.stdout);
  const explain = await stayfast(['explain', n!, dir]);
  assert.equal(explain.code, 0, explain.stderr);
  assert.match(explain.stdout, /Files to change:\n {2}vendor\.js/);
  assert.match(explain.stdout, /\/vendor\.js: [\d.]+ KB to save\./);
  assert.match(explain.stdout, /Lighthouse's guide: https:\/\//);
});
