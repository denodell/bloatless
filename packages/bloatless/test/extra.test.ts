import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { esbuildAdapter } from '../src/adapters/esbuild.ts';
import { findInlineData } from '../src/adapters/shared.ts';
import { analyze } from '../src/analyze.ts';
import { loadConfig } from '../src/config.ts';
import { makeMap, pkg } from './helpers.ts';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '../src/cli.ts');
const fixtures = join(here, '../../../fixtures');

const kinds = (map: ReturnType<typeof makeMap>) => analyze(map, { directDeps: new Set() }).findings;

test('polyfills on first load are one finding, and not also reported as CommonJS', () => {
  const corejs = pkg('core-js', '3.40.0', { commonjsOnly: true });
  const map = makeMap({
    modules: { 'index.html': 0, 'src/main.js': 100, 'node_modules/core-js/a.js': 6_000, 'node_modules/core-js/b.js': 4_000 },
    packages: { 'node_modules/core-js/a.js': corejs, 'node_modules/core-js/b.js': corejs },
    imports: [
      ['index.html', 'src/main.js'],
      ['src/main.js', 'node_modules/core-js/a.js'],
      ['src/main.js', 'node_modules/core-js/b.js'],
    ],
  });
  const findings = analyze(map, { directDeps: new Set(['core-js']) }).findings;
  assert.deepEqual(findings.map((f) => f.kind), ['polyfills']);
  assert.equal(findings[0]!.savings, 10_000);
});

test('five or more languages from one folder are flagged, saving all but the biggest', () => {
  const modules: Record<string, number> = { 'index.html': 0, 'src/main.js': 100 };
  const packages: Record<string, ReturnType<typeof pkg>> = {};
  const imports: [string, string][] = [['index.html', 'src/main.js']];
  for (const code of ['de', 'fr', 'es', 'sv', 'ja', 'pt-br']) {
    const id = `node_modules/moment/locale/${code}.js`;
    modules[id] = code === 'de' ? 3_000 : 1_000;
    packages[id] = pkg('moment');
    imports.push(['src/main.js', id]);
  }
  const f = kinds(makeMap({ modules, packages, imports })).find((x) => x.kind === 'locales');
  assert.ok(f);
  assert.equal(f!.title, '6 languages from moment ship on first load');
  assert.equal(f!.savings, 5_000);
  assert.match(f!.fix, /ContextReplacementPlugin/);
});

test('development builds and devtools are flagged', () => {
  const map = makeMap({
    modules: {
      'index.html': 0,
      'src/main.js': 100,
      'node_modules/react-dom/cjs/react-dom.development.js': 50_000,
      'node_modules/@tanstack/react-query-devtools/build/index.js': 20_000,
    },
    packages: {
      'node_modules/react-dom/cjs/react-dom.development.js': pkg('react-dom'),
      'node_modules/@tanstack/react-query-devtools/build/index.js': pkg('@tanstack/react-query-devtools'),
    },
    imports: [
      ['index.html', 'src/main.js'],
      ['src/main.js', 'node_modules/react-dom/cjs/react-dom.development.js'],
      ['src/main.js', 'node_modules/@tanstack/react-query-devtools/build/index.js'],
    ],
  });
  const titles = kinds(map).filter((f) => f.kind === 'dev-build').map((f) => f.title);
  assert.deepEqual(titles.sort(), [
    '@tanstack/react-query-devtools is a development tool, but it ships to production',
    'The development build of react-dom ships to production',
  ]);
});

test('code kept without used exports is flagged per package', () => {
  const map = makeMap({
    modules: { 'index.html': 0, 'src/main.js': 100, 'node_modules/ui-kit/dist/a.js': 4_000, 'node_modules/ui-kit/dist/b.js': 2_000 },
    packages: { 'node_modules/ui-kit/dist/a.js': pkg('ui-kit'), 'node_modules/ui-kit/dist/b.js': pkg('ui-kit') },
    imports: [
      ['index.html', 'src/main.js'],
      ['src/main.js', 'node_modules/ui-kit/dist/a.js'],
      ['src/main.js', 'node_modules/ui-kit/dist/b.js'],
    ],
  });
  map.keptWithoutExports = ['node_modules/ui-kit/dist/a.js', 'node_modules/ui-kit/dist/b.js'];
  const f = kinds(map).find((x) => x.kind === 'side-effects')!;
  assert.equal(f.title, 'ui-kit keeps 6.0 KB of code you don\'t use');
  assert.match(f.fix, /"sideEffects": false/);
});

test('inlined data: URLs are found, measured, and kept out of module shares', () => {
  const data = `data:image/png;base64,${Buffer.from(Array.from({ length: 6000 }, (_, i) => (i * 7919) % 251)).toString('base64')}`;
  const found = findInlineData(`const a = "${data}";`);
  assert.equal(found.length, 1);
  assert.equal(found[0]!.mime, 'image/png');

  const map = makeMap({
    modules: { 'index.html': 0, 'src/main.js': 1_000, 'src/hero.png': 0 },
    imports: [
      ['index.html', 'src/main.js'],
      ['src/main.js', 'src/hero.png'],
    ],
  });
  map.chunks[0]!.inlineData = [{ mime: 'image/png', rawBytes: 8_000, compressedBytes: 6_000 }];
  map.chunks[0]!.compressedBytes += 6_000;
  const report = analyze(map, { directDeps: new Set() });
  const f = report.findings.find((x) => x.kind === 'inline-assets')!;
  assert.equal(f.title, '1 image inlined into JavaScript adds 6.0 KB');
  assert.match(f.detail, /src\/hero\.png/);
});

test('loadConfig reads browser interactions and explains bad steps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bloatless-config-'));
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ bloatless: { browser: { interactions: [{ name: 'Open', steps: [{ click: '#edit' }], waitFor: 'h1', maxMs: 500 }] } } }),
  );
  assert.deepEqual(loadConfig(dir).interactions, [{ page: '/', name: 'Open', steps: [{ click: '#edit' }], waitFor: 'h1', maxMs: 500 }]);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ bloatless: { browser: { interactions: [{ name: 'Bad', steps: [{ tap: '#x' }] }] } } }));
  assert.throws(() => loadConfig(dir), /steps\[0\] should be one of/);
});

const viteModules = join(fixtures, 'vite-app/node_modules');

test('esbuild metafiles become a module map, with lazy chunks left out of pages', { skip: !existsSync(join(viteModules, 'esbuild')) && 'fixture not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'bloatless-esbuild-'));
  mkdirSync(join(dir, 'src'));
  symlinkSync(viteModules, join(dir, 'node_modules'), 'dir');
  writeFileSync(join(dir, 'src/main.js'), "import _ from 'lodash';\ndocument.title = _.capitalize('x');\ndocument.onclick = () => import('./lazy.js');\n");
  writeFileSync(join(dir, 'src/lazy.js'), "export const lazy = 1;\n");
  const build = spawnSync(
    join(viteModules, '.bin/esbuild'),
    ['src/main.js', '--bundle', '--splitting', '--format=esm', '--minify', '--outdir=dist', '--metafile=dist/meta.json', '--log-level=warning'],
    { cwd: dir, encoding: 'utf8' },
  );
  assert.equal(build.status, 0, build.stderr);
  const map = esbuildAdapter(dir, join(dir, 'dist/meta.json'));
  assert.equal(map.bundler, 'esbuild');
  assert.deepEqual(map.entries.map((e) => e.name), ['main']);
  assert.ok(map.imports.some((e) => e.dynamic && e.to === 'src/lazy.js'));
  assert.ok(map.modules.some((m) => m.package?.name === 'lodash'));
});

test('Rspack end to end matches what webpack finds', { skip: !existsSync(join(fixtures, 'rspack-app/node_modules')) && 'fixture not installed' }, () => {
  const res = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, '--json', '--no-cache', join(fixtures, 'rspack-app')], {
    encoding: 'utf8',
    timeout: 180_000,
  });
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.bundler, 'rspack');
  const found = new Set(report.findings.map((f: { kind: string }) => f.kind));
  for (const k of ['eager-package', 'defeated-lazy', 'replaceable', 'commonjs', 'duplicate', 'locales']) assert.ok(found.has(k), `missing ${k}`);
});
