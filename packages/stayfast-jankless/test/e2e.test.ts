import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromePath } from 'stayfast';

const here = import.meta.dirname;
const modules = join(here, '../../../fixtures/vite-app/node_modules');
const cli = join(here, '../../stayfast/src/cli.ts');
const plugin = join(here, '../src/index.ts');
const installed = existsSync(join(modules, 'jankless')) && existsSync(join(modules, 'chrome-jankless')) && !!chromePath();

const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });

function stayfast(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) =>
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args], { encoding: 'utf8', timeout: 300_000, env: { ...process.env, NO_COLOR: '1' } }, (err, stdout, stderr) =>
      done({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    ),
  );
}

/** An unbuilt app whose button blocks the main thread for `busyMs`. */
const APP = (busyMs: number) => `function renderRows(list) {
  const start = performance.now();
  while (performance.now() - start < ${busyMs}) {}
  for (let i = 0; i < 50; i++) list.append(Object.assign(document.createElement('li'), { textContent: 'Row ' + i }));
}
document.getElementById('go').addEventListener('click', () => renderRows(document.getElementById('list')));
`;

test('verify catches a journey that got janky, and explain names the function', { skip: !installed && 'Jankless, chrome-jankless or Chrome not installed', timeout: 600_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stayfast-jankless-e2e-'));
  symlinkSync(modules, join(dir, 'node_modules'), 'dir');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'rows', private: true, type: 'module', scripts: { build: 'node build.mjs' } }));
  writeFileSync(join(dir, 'build.mjs'), "import { cpSync, mkdirSync } from 'node:fs';\nmkdirSync('dist', { recursive: true });\nfor (const f of ['index.html', 'app.js']) cpSync(f, 'dist/' + f);\n");
  writeFileSync(join(dir, 'index.html'), '<!doctype html><button id="go">Go</button><ul id="list"></ul><script src="/app.js"></script>\n');
  writeFileSync(join(dir, 'app.js'), APP(0));
  writeFileSync(
    join(dir, 'stayfast.config.mjs'),
    `import { jankless } from ${JSON.stringify(plugin)};
export default {
  app: { build: 'node build.mjs', dir: 'dist' },
  journeys: [{ name: 'Render rows', page: '/', steps: [{ action: 'click', selector: '#go' }] }],
  plugins: [jankless({ runs: 3 })],
};
`,
  );
  writeFileSync(join(dir, '.gitignore'), 'node_modules\ndist\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'fast rows');

  writeFileSync(join(dir, 'app.js'), APP(250));
  const run = await stayfast(['verify', '--no-tests', '--no-types', '--no-browser', dir]);
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.stdout, /Long frames\n {2}Render rows +0 -> 1 +\+1/);
  assert.match(run.stdout, /New\n {2}"Render rows" has a \d+ ms long frame/);
  assert.match(run.stdout, /Input-to-paint \(p95\)\n {2}Render rows +\d+ ms -> \d+ ms +\+\d+ ms\n/);
  // One extra long frame is inside Jankless's allowance, the same as when Jankless compares with a baseline.
  assert.match(run.stdout, /\nInput-to-paint \(p95\) on Render rows got worse by \d+ ms\.\n$/);

  const explain = await stayfast(['explain', '1', dir]);
  assert.equal(explain.code, 0, explain.stderr);
  assert.match(explain.stdout, /Files to change:\n {2}app\.js/);
  assert.match(explain.stdout, /Open app\.js and find the BUTTON#go\.onclick handler, which ran \d+ ms during the click on button#go/);
  assert.match(explain.stdout, /Run stayfast verify/);

  writeFileSync(join(dir, 'app.js'), APP(0));
  const fixed = await stayfast(['verify', '--no-tests', '--no-types', '--no-browser', dir]);
  assert.equal(fixed.code, 0, fixed.stdout + fixed.stderr);
});
