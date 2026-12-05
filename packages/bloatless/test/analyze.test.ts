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
  const report = analyze(barrelApp(), { directDeps: new Set(['chart.js', 'react']) });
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
  const report = analyze(map, { directDeps: new Set(['marked']) });
  assert.deepEqual(report.findings.map((f) => f.kind), ['defeated-lazy']);
  const f = report.findings[0]!;
  assert.equal(f.savings, 10_000);
  assert.match(f.detail, /src\/main\.js loads it with import\(\), but src\/settings\.js imports it normally/);
  assert.equal(f.modules, undefined, 'internal module lists stay out of the output');
});

test('a replaceable package that is also on first load becomes one finding with both fixes', () => {
  const moment = pkg('moment', '2.30.1');
  const map = makeMap({
    modules: { 'index.html': 0, 'src/main.js': 100, 'node_modules/moment/moment.js': 20_000 },
    packages: { 'node_modules/moment/moment.js': moment },
    imports: [
      ['index.html', 'src/main.js'],
      ['src/main.js', 'node_modules/moment/moment.js'],
    ],
  });
  const report = analyze(map, { directDeps: new Set(['moment']) });
  assert.equal(report.findings.length, 1);
  const f = report.findings[0]!;
  assert.equal(f.kind, 'replaceable');
  assert.match(f.fix, /day\.js, date-fns, luxon/);
  assert.match(f.fix, /load it with import\(\)/);
  assert.equal(f.url, 'https://e18e.dev/docs/replacements/moment');
});

test('CommonJS-only packages say the whole package ships, with an ES module alternative', () => {
  const lodash = pkg('lodash', '4.17.21', { commonjsOnly: true });
  const map = makeMap({
    modules: { 'index.html': 0, 'src/main.js': 100, 'node_modules/lodash/lodash.js': 6_000 },
    packages: { 'node_modules/lodash/lodash.js': lodash },
    imports: [
      ['index.html', 'src/main.js'],
      ['src/main.js', 'node_modules/lodash/lodash.js'],
    ],
  });
  const [f] = analyze(map, { directDeps: new Set(['lodash']) }).findings;
  assert.equal(f!.kind, 'commonjs');
  assert.match(f!.fix, /lodash-es/);
});

test('duplicate packages report the bytes of every copy but the biggest', () => {
  const v2 = pkg('date-fns', '2.30.0', { dir: 'node_modules/date-fns-v2' });
  const v3 = pkg('date-fns', '3.6.0');
  const map = makeMap({
    modules: {
      'index.html': 0,
      'src/main.js': 100,
      'node_modules/date-fns-v2/index.js': 3_000,
      'node_modules/date-fns/index.js': 5_000,
    },
    packages: { 'node_modules/date-fns-v2/index.js': v2, 'node_modules/date-fns/index.js': v3 },
    imports: [
      ['index.html', 'src/main.js'],
      ['src/main.js', 'node_modules/date-fns-v2/index.js'],
      ['src/main.js', 'node_modules/date-fns/index.js'],
    ],
  });
  const dup = analyze(map, { directDeps: new Set(['date-fns']), packageManager: 'pnpm' }).findings.find((f) => f.kind === 'duplicate')!;
  assert.equal(dup.title, 'Two copies of date-fns ship (2.30.0, 3.6.0)');
  assert.equal(dup.savings, 3_000);
  assert.match(dup.fix, /pnpm dedupe/);
  assert.equal(dup.hint, 'pnpm why date-fns');
});

test('packages only pulled in by other packages are not flagged as replaceable', () => {
  const objectAssign = pkg('object-assign');
  const map = makeMap({
    modules: { 'index.html': 0, 'src/main.js': 100, 'node_modules/x/index.js': 100, 'node_modules/object-assign/index.js': 5_000 },
    packages: { 'node_modules/x/index.js': pkg('x'), 'node_modules/object-assign/index.js': objectAssign },
    imports: [
      ['index.html', 'src/main.js'],
      ['src/main.js', 'node_modules/x/index.js'],
      ['node_modules/x/index.js', 'node_modules/object-assign/index.js'],
    ],
  });
  const kinds = analyze(map, { directDeps: new Set(['x']) }).findings.map((f) => f.kind);
  assert.ok(!kinds.includes('replaceable'));
});

test('findings are ranked by savings, lazy-only ones last', () => {
  const report = analyze(barrelApp(), { directDeps: new Set(['chart.js']) });
  const savings = report.findings.filter((f) => !f.lazyOnly).map((f) => f.savings);
  assert.deepEqual(savings, [...savings].sort((a, b) => b - a));
  assert.equal(report.pages[0]!.compressedBytes, 76_800);
});
