import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { detectProject } from 'stayfast';
import { findInlineData, isFile, normalizeId, packageFor, pageNameFromHtml } from '../src/adapters/shared.ts';
import { analyze } from '../src/analyze.ts';
import { explain, findFinding } from '../src/explain.ts';
import { list } from '../src/format.ts';
import { mask } from '../src/mask.ts';
import { bloatless, setupHelp } from '../src/plugin.ts';
import { preset } from '../src/preset.ts';
import { makeMap, pkg } from './helpers.ts';

function project(pkgJson: object): string {
  const dir = mkdtempSync(join(tmpdir(), 'bloatless-unit-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkgJson));
  return dir;
}

test('mask blanks comments but not look-alikes in strings, templates and regular expressions', () => {
  const source = [
    "import a from 'a'; // import b from 'b'",
    "/* import c from 'c' */ const url = 'http://x//y';",
    'const t = `${a ? `//${"}"}` : 1} // still code`; // gone',
    "const r = /\\/\\/[/]x/g; return /a/.test('//');",
    'const unclosed = 1 /* runs to the end',
  ].join('\n');
  const masked = mask(source);
  assert.equal(masked.length, source.length, 'positions line up with the source');
  assert.deepEqual(masked.split('\n').map((l) => l.trimEnd()), [
    "import a from 'a';",
    "                        const url = 'http://x//y';",
    'const t = `${a ? `//${"}"}` : 1} // still code`;',
    "const r = /\\/\\/[/]x/g; return /a/.test('//');",
    'const unclosed = 1',
  ]);
  assert.equal(mask('const s = `open'), 'const s = `open', 'an unclosed template is left alone');
  assert.equal(mask("x = 'a\\'b' // c"), "x = 'a\\'b'     ");
});

test('module ids from any bundler become paths relative to the project', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-ids-'));
  assert.equal(normalizeId('\0./src/a.js?commonjs-proxy', root), 'src/a.js');
  assert.equal(normalizeId(`file://${root}/src/b.ts`, root), 'src/b.ts');
  assert.equal(normalizeId(join(root, 'src/c.ts'), root), 'src/c.ts');

  // A symlinked node_modules, as in the worktree verify builds in, maps back to node_modules.
  const real = mkdtempSync(join(tmpdir(), 'bloatless-real-'));
  const linked = mkdtempSync(join(tmpdir(), 'bloatless-linked-'));
  symlinkSync(real, join(linked, 'node_modules'), 'dir');
  assert.equal(normalizeId(join(real, 'react/index.js'), linked), 'node_modules/react/index.js');
});

test('packageFor reads the name and version, and copes with scopes and broken package.json files', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-pkgs-'));
  mkdirSync(join(root, 'node_modules/@scope/lib'), { recursive: true });
  writeFileSync(join(root, 'node_modules/@scope/lib/package.json'), JSON.stringify({ name: '@scope/lib', version: '2.1.0' }));
  mkdirSync(join(root, 'node_modules/broken'), { recursive: true });
  writeFileSync(join(root, 'node_modules/broken/package.json'), '{ not json');
  assert.deepEqual(packageFor('node_modules/@scope/lib/dist/index.js', root), { name: '@scope/lib', version: '2.1.0', dir: 'node_modules/@scope/lib' });
  assert.deepEqual(packageFor('node_modules/broken/index.js', root), { name: 'broken', version: 'unknown', dir: 'node_modules/broken' });
  assert.equal(packageFor('node_modules/missing/index.js', root)!.version, 'unknown');
  assert.equal(packageFor('src/app.js', root), undefined);
  assert.equal(packageFor('node_modules/', root), undefined);
});

test('pages are named after their HTML files, and inline data is measured', () => {
  assert.equal(pageNameFromHtml('index.html'), '/');
  assert.equal(pageNameFromHtml('/about/index.html'), '/about/');
  assert.equal(pageNameFromHtml('pricing.html'), '/pricing');
  assert.equal(pageNameFromHtml('app'), '/app');
  const [found] = findInlineData(`const img = "data:image/png;base64,${'A'.repeat(2000)}";`);
  assert.equal(found!.mime, 'image/png');
  assert.ok(found!.compressedBytes < found!.rawBytes);
  assert.deepEqual(findInlineData('data:image/png;base64,AAAA'), [], 'small inline data is ignored');
  assert.equal(isFile('/no/such/file'), false);
  assert.equal(list(['a', 'b', 'c', 'd', 'e']), 'a, b, c and 2 more');
  assert.equal(list([]), '');
});

test('explain names the files, follows barrel files, and finds findings by number, key or package', () => {
  const chart = pkg('chart.js');
  const map = makeMap({
    modules: { 'index.html': 0, 'src/main.js': 100, 'src/utils/index.js': 10, 'src/utils/chart.js': 100, 'node_modules/chart.js/dist/chart.js': 50_000 },
    packages: { 'node_modules/chart.js/dist/chart.js': chart },
    imports: [
      ['index.html', 'src/main.js'],
      ['src/main.js', 'src/utils/index.js'],
      ['src/utils/index.js', 'src/utils/chart.js'],
      ['src/utils/chart.js', 'node_modules/chart.js/dist/chart.js'],
    ],
  });
  const report = analyze(map);
  const x = explain(map, report, 'chart.js')!;
  assert.equal(x.number, 1);
  assert.deepEqual(x.importers, ['src/utils/chart.js']);
  assert.match(x.steps[0]!, /^Open src\/utils\/chart\.js and work out when the code that uses chart\.js first runs\./);
  assert.match(x.steps[2]!, /The import chain goes through src\/utils\/index\.js\. If that's a barrel file that re-exports src\/utils\/chart\.js/);
  assert.match(x.steps.at(-1)!, /^Run bloatless verify/);
  assert.equal(findFinding(report, 1)!.finding.package, 'chart.js');
  assert.equal(findFinding(report, report.findings[0]!.key)!.number, 1);
  assert.equal(findFinding(report, '5'), undefined);
  assert.equal(findFinding(report, 'nope'), undefined);
  assert.equal(explain(map, report, 'nope'), undefined);
});

test('explain for a defeated lazy load names the normal import to change', () => {
  const map = makeMap({
    modules: { 'index.html': 0, 'src/main.js': 100, 'src/settings.js': 100, 'src/editor.js': 9_000 },
    imports: [
      ['index.html', 'src/main.js'],
      ['src/main.js', 'src/editor.js', true],
      ['src/main.js', 'src/settings.js'],
      ['src/settings.js', 'src/editor.js'],
    ],
  });
  const x = explain(map, analyze(map), 1)!;
  assert.equal(x.finding.kind, 'defeated-lazy');
  assert.deepEqual(x.importers, ['src/settings.js']);
  assert.equal(x.steps[0], 'Find the normal import of src/editor.js in src/settings.js.');
});

test('the plugin explains nothing without a saved module map, and only with Sonda installed', async () => {
  const dir = project({ name: 'app' });
  const plugin = bloatless();
  const finding = { id: 'x', title: 'x', subject: { kind: 'page' as const, key: '/', label: '/' }, source: 'lab' as const, summary: '' };
  assert.equal(await plugin.explain!(finding, { root: dir, version: { role: 'candidate' }, journeys: [], runs: 1, cacheDir: dir, status: () => {} }), undefined);
  assert.throws(() => plugin.preflight!(dir), /Install it with "npm add -D sonda"/);
  assert.doesNotThrow(() => bloatless({ sonda: 'reports' }).preflight!(dir));
});

test('setup help names the steps for each framework', () => {
  const help = (deps: Record<string, string>, installed = false) => setupHelp(detectProject(project({ dependencies: deps })), installed);
  assert.match(help({ next: '16' }), /sonda\/next.*next build --webpack/);
  assert.match(help({ astro: '5' }), /sonda\/astro/);
  assert.match(help({ '@angular/core': '21' }), /sonda-angular/);
  assert.match(help({ '@sveltejs/kit': '2' }), /sonda\/sveltekit/);
  assert.match(help({ vite: '7' }), /add Sonda's plugin for your bundler/);
  assert.match(help({}, true), /^Check that Sonda is set up/);
});

test('the preset reads budgets, journeys, the build and the Sonda folder from package.json', () => {
  const config = preset(
    detectProject(
      project({
        bloatless: { budgets: { '/': '150 KB', '*': 200_000 }, build: 'vite build', dir: 'out', sonda: 'reports', journeys: [{ name: 'Open', steps: [{ action: 'click', selector: '#a' }] }] },
      }),
    ),
  );
  assert.deepEqual(config.app, { build: 'vite build', dir: 'out' });
  assert.equal(config.journeys!.length, 1);
  assert.deepEqual(config.plugins![0]!.budgets, [
    { metric: 'firstLoad', subject: '/', max: 150_000 },
    { metric: 'firstLoad', subject: '*', max: 200_000 },
  ]);
  assert.deepEqual(preset(detectProject(project({ bloatless: { dir: 'out' } }))).app, { dir: 'out' });
  assert.equal(preset(detectProject(project({}))).app, undefined);
  assert.throws(() => preset(detectProject(project({ bloatless: { budgets: { '/': 'huge' } } }))), /The budget for "\/" isn't a size bloatless understands: "huge"/);
});
