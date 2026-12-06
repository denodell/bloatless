import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze } from '../src/analyze.ts';
import { BuildGraph } from '../src/graph.ts';
import { why } from '../src/why.ts';
import { makeMap, pkg } from './helpers.ts';

const chart = pkg('chart.js');
const color = pkg('@kurkle/color');
const react = pkg('react');

/** index.html -> main -> header -> utils/index (barrel) -> utils/chart -> chart.js -> @kurkle/color */
function barrelApp() {
  return makeMap({
    modules: {
      'index.html': 0,
      'src/main.js': 1000,
      'src/header.js': 500,
      'src/utils/index.js': 100,
      'src/utils/chart.js': 200,
      'node_modules/chart.js/dist/chart.js': 50_000,
      'node_modules/@kurkle/color/dist/color.esm.js': 5_000,
      'node_modules/react/index.js': 20_000,
    },
    packages: {
      'node_modules/chart.js/dist/chart.js': chart,
      'node_modules/@kurkle/color/dist/color.esm.js': color,
      'node_modules/react/index.js': react,
    },
    imports: [
      ['index.html', 'src/main.js'],
      ['src/main.js', 'src/header.js'],
      ['src/main.js', 'node_modules/react/index.js'],
      ['src/header.js', 'src/utils/index.js'],
      ['src/utils/index.js', 'src/utils/chart.js'],
      ['src/utils/chart.js', 'node_modules/chart.js/dist/chart.js'],
      ['node_modules/chart.js/dist/chart.js', 'node_modules/@kurkle/color/dist/color.esm.js'],
    ],
  });
}

test('dropIfBlocked counts everything only reachable through the blocked imports', () => {
  const map = barrelApp();
  const page = new BuildGraph(map).page(map.entries[0]!);
  const { bytes } = page.dropIfBlocked((_f, t) => t === 'node_modules/chart.js/dist/chart.js');
  assert.equal(bytes, 55_000);
});

test('dropIfBlocked keeps modules another import still reaches', () => {
  const map = barrelApp();
  map.imports.push({ from: 'src/main.js', to: 'node_modules/@kurkle/color/dist/color.esm.js', dynamic: false });
  const page = new BuildGraph(map).page(map.entries[0]!);
  const { bytes } = page.dropIfBlocked((_f, t) => t === 'node_modules/chart.js/dist/chart.js');
  assert.equal(bytes, 50_000);
});

test('a heavy package on first load is flagged with what it pulls in; frameworks are not', () => {
  const report = analyze(barrelApp());
  const eager = report.findings.filter((f) => f.kind === 'eager-package');
  assert.equal(eager.length, 1);
  assert.equal(eager[0]!.package, 'chart.js');
  assert.equal(eager[0]!.savings, 55_000);
  assert.match(eager[0]!.detail, /src\/utils\/chart\.js imports it normally/);
  assert.equal(eager[0]!.hint, 'bloatless why chart.js');
});

test('why prints the chain from the page entry, packages by name', () => {
  const result = why(barrelApp(), 'chart.js');
  assert.equal(result.found, true);
  assert.deepEqual(result.pages[0]!.chain, [
    'index.html',
    'src/main.js',
    'src/header.js',
    'src/utils/index.js',
    'src/utils/chart.js',
    'chart.js',
  ]);
  assert.equal(result.pages[0]!.lazy, false);
});

test('why matches files by the end of their path and reports lazy-only chains', () => {
  const map = makeMap({
    modules: { 'index.html': 0, 'src/main.js': 100, 'src/editor.js': 100 },
    imports: [
      ['index.html', 'src/main.js'],
      ['src/main.js', 'src/editor.js', true],
    ],
    lazyChunk: ['src/editor.js'],
  });
  const result = why(map, 'editor.js');
  assert.equal(result.pages[0]!.lazy, true);
  assert.deepEqual(result.pages[0]!.chain, ['index.html', 'src/main.js', 'src/editor.js (lazy)']);
  assert.equal(why(map, 'nope.js').found, false);
});

test('a lazy load undone by a normal import elsewhere is flagged once, covering its deps', () => {
  const marked = pkg('marked');
  const map = makeMap({
    modules: {
      'index.html': 0,
      'src/main.js': 100,
      'src/settings.js': 100,
      'src/editor.js': 1_000,
      'node_modules/marked/lib/marked.esm.js': 9_000,
    },
    packages: { 'node_modules/marked/lib/marked.esm.js': marked },
    imports: [
      ['index.html', 'src/main.js'],
      ['src/main.js', 'src/editor.js', true],
      ['src/main.js', 'src/settings.js'],
      ['src/settings.js', 'src/editor.js'],
      ['src/editor.js', 'node_modules/marked/lib/marked.esm.js'],
    ],
  });
  const report = analyze(map);
  assert.deepEqual(report.findings.map((f) => f.kind), ['defeated-lazy']);
  const f = report.findings[0]!;
  assert.equal(f.savings, 10_000);
  assert.match(f.detail, /src\/main\.js loads it with import\(\), but src\/settings\.js imports it normally/);
  assert.equal(f.modules, undefined, 'internal module lists stay out of the output');
});

test('findings are ranked by savings, lazy-only ones last', () => {
  const report = analyze(barrelApp());
  const savings = report.findings.filter((f) => !f.lazyOnly).map((f) => f.savings);
  assert.deepEqual(savings, [...savings].sort((a, b) => b - a));
  assert.equal(report.pages[0]!.compressedBytes, 76_800);
});
