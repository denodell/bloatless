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

export function stayfast(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) =>
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args], { encoding: 'utf8', timeout: 300_000, env: { ...process.env, NO_COLOR: '1' } }, (err, stdout, stderr) =>
      done({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    ),
  );
}

/** A drawer that opens and closes. With leak set, each open adds a resize listener that's never removed, and it keeps the drawer alive. */
const APP = (leak: boolean) => `const app = document.getElementById('app');
let drawer = null;
function openDrawer() {
  drawer = document.createElement('section');
  drawer.className = 'drawer';
  for (let i = 0; i < 10; i++) drawer.append(Object.assign(document.createElement('p'), { textContent: 'Item ' + i }));
  const panel = drawer;
  ${leak ? "window.addEventListener('resize', function onResize() { panel.style.width = innerWidth + 'px'; });" : ''}
  app.append(drawer);
}
function closeDrawer() {
  drawer.remove();
  drawer = null;
}
document.getElementById('open').addEventListener('click', openDrawer);
document.getElementById('close').addEventListener('click', closeDrawer);
`;

export function makeApp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stayfast-soak-e2e-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'drawer', private: true, type: 'module', scripts: { build: 'node build.mjs' } }));
  writeFileSync(join(dir, 'build.mjs'), "import { cpSync, mkdirSync } from 'node:fs';\nmkdirSync('dist', { recursive: true });\nfor (const f of ['index.html', 'app.js']) cpSync(f, 'dist/' + f);\n");
  writeFileSync(join(dir, 'index.html'), '<!doctype html><button id="open">Open</button><button id="close">Close</button><div id="app"></div><script src="/app.js"></script>\n');
  writeFileSync(join(dir, 'app.js'), APP(false));
  writeFileSync(
    join(dir, 'stayfast.config.mjs'),
    `import { soak } from ${JSON.stringify(plugin)};
export default {
  app: { dir: 'dist' },
  journeys: [
    { name: 'Open and close the drawer', page: '/', loop: true, steps: [{ action: 'click', selector: '#open' }, { action: 'click', selector: '#close' }] },
    { name: 'Not a loop', page: '/', steps: [{ action: 'click', selector: '#open' }] },
    { name: 'Missing button', page: '/', loop: true, steps: [{ action: 'click', selector: '#gone' }] },
  ],
  plugins: [soak({ passes: 40, warmup: 5, journeys: undefined })],
};
`,
  );
  writeFileSync(join(dir, '.gitignore'), 'node_modules\ndist\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'drawer');
  return dir;
}

test('the nightly verify catches a leak the change adds, and explain names what keeps it alive', { skip: !chromePath() && 'Chrome not installed', timeout: 600_000 }, async () => {
  const dir = makeApp();
  assert.doesNotMatch((await stayfast([dir])).stdout, /Memory/, 'soak testing waits for --nightly');

  writeFileSync(join(dir, 'app.js'), APP(true));
  const run = await stayfast(['verify', '--nightly', '--no-tests', '--no-types', '--no-browser', dir]);
  assert.equal(run.code, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /DOM nodes leaked\n {2}Open and close the drawer +0\/pass -> 21\/pass +\+21\/pass {2}over its 0\/pass budget/);
  assert.match(run.stdout, /Event listeners leaked\n {2}Open and close the drawer +0\/pass -> 1(\.00)?\/pass/);
  assert.match(run.stdout, /New\n {2}"Open and close the drawer" leaks 21 DOM nodes and 1 event listener a pass/);
  assert.match(run.stdout, /DOM nodes leaked on Open and close the drawer went over its budget/);

  const check = await stayfast(['--nightly', dir]);
  assert.match(check.stdout, /Note: Couldn't soak "Missing button": /);
  assert.doesNotMatch(check.stdout, /Not a loop/);
  assert.match(check.stdout, /Removed <section>\s+elements\s+grew\s+by\s+35\s+over\s+35\s+passes,\s+kept\s+alive\s+by\s+onResize\(\)\./);
  assert.match(check.stdout, /-> Remove the onResize\(\) listener when the component goes away\./);

  const explain = await stayfast(['explain', '1', '--nightly', dir]);
  assert.equal(explain.code, 0, explain.stderr);
  assert.match(explain.stdout, /Memory leak detected in "Open and close the drawer"\./);
  assert.match(explain.stdout, /1\. Removed <section> elements grew by 35\. One is kept alive by Window → EventListener → onResize \.panel → <section class="drawer">\./);
});
