import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { serve } from '../src/browser.ts';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '../src/cli.ts');
const fixture = join(here, '../../../fixtures/vite-app');

test('serve returns files, falls back to index.html for routes, and 404s missing assets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bloatless-serve-'));
  writeFileSync(join(dir, 'index.html'), '<p>app</p>');
  writeFileSync(join(dir, 'a.js'), 'x');
  const s = await serve(dir);
  try {
    assert.equal(await (await fetch(`${s.url}/a.js`)).text(), 'x');
    assert.equal(await (await fetch(`${s.url}/some/route`)).text(), '<p>app</p>');
    assert.equal((await fetch(`${s.url}/missing.js`)).status, 404);
  } finally {
    await s.close();
  }
});

const hasBrowser = existsSync(join(fixture, 'node_modules/puppeteer-core')) && ['/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].some(existsSync);
const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });

test('verify in Chrome: a lazy load that slows a click, and new page errors, both fail', { skip: !hasBrowser && 'puppeteer-core or Chrome not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'bloatless-browser-'));
  for (const f of ['index.html', 'package-lock.json', 'vite.config.js', 'src']) cpSync(join(fixture, f), join(dir, f), { recursive: true });
  symlinkSync(join(fixture, 'node_modules'), join(dir, 'node_modules'), 'dir');
  const pkg = JSON.parse(readFileSync(join(fixture, 'package.json'), 'utf8'));
  pkg.bloatless = { browser: { interactions: [{ page: '/', name: 'Open the editor', steps: [{ click: '#edit' }], waitFor: '#app h1' }] } };
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');

  const run = () => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, 'verify', '--json', dir], { encoding: 'utf8', timeout: 300_000 });

  // Making the editor lazy shrinks the page, but the click now waits for a download.
  writeFileSync(join(dir, 'src/settings.js'), "export async function openSettings(el) {\n  const { preview } = await import('./editor.js');\n  el.innerHTML = preview('# Settings');\n}\n");
  const lazy = run();
  assert.equal(lazy.status, 1, lazy.stderr);
  const r = JSON.parse(lazy.stdout);
  assert.equal(r.smaller, true);
  assert.equal(r.browser.status, 'failed');
  const it = r.browser.interactions[0];
  assert.ok(it.afterMs - it.beforeMs > 200, `before ${it.beforeMs} ms, after ${it.afterMs} ms`);
  assert.match(r.verdict, /"Open the editor" now takes \d+ ms on a slow connection/);

  // With a limit the change stays under, the same change passes.
  pkg.bloatless.browser.interactions[0].maxMs = 5_000;
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
  const allowed = run();
  assert.equal(allowed.status, 0, allowed.stdout);

  // A chunk that 404s and a console error are new errors.
  writeFileSync(join(dir, 'src/broken.js'), "import(/* @vite-ignore */ ['/assets', 'gone.js'].join('/')).catch(() => {});\nconsole.error('broken on purpose');\n");
  writeFileSync(join(dir, 'src/main.js'), "import './broken.js';\n" + readFileSync(join(dir, 'src/main.js'), 'utf8'));
  const broken = JSON.parse(run().stdout);
  const errors = broken.browser.pages[0].newErrors.join('\n');
  assert.match(errors, /gone\.js \(404\)/);
  assert.match(errors, /broken on purpose/);
  assert.doesNotMatch(errors, /ERR_ABORTED/);
});
