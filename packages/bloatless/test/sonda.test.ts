import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { findSondaReport, sondaAdapter } from '../src/adapters/sonda.ts';
import { analyze } from '../src/analyze.ts';
import { addImportsFromSource } from '../src/adapters/source-imports.ts';
import { mkdirSync } from 'node:fs';

// A Vite-style report: index.html loads main, which imports a shared vendor file and lazily loads the editor.
const report = {
  metadata: { version: '0.14.0', integration: 'vite', brotli: true },
  resources: [
    { kind: 'asset', name: 'dist/assets/index.js', type: 'script', uncompressed: 3000, brotli: 1000 },
    { kind: 'asset', name: 'dist/assets/vendor.js', type: 'script', uncompressed: 9000, brotli: 3000 },
    { kind: 'asset', name: 'dist/assets/editor.js', type: 'script', uncompressed: 6000, brotli: 2000 },
    { kind: 'chunk', name: 'src/main.js', type: 'script', uncompressed: 3000, parent: 'dist/assets/index.js' },
    { kind: 'chunk', name: 'node_modules/big/index.js', type: 'script', uncompressed: 9000, parent: 'dist/assets/vendor.js' },
    { kind: 'chunk', name: 'src/editor.js', type: 'script', uncompressed: 1000, parent: 'dist/assets/editor.js' },
    { kind: 'chunk', name: 'node_modules/md/index.js', type: 'script', uncompressed: 5000, parent: 'dist/assets/editor.js' },
  ],
  connections: [
    { kind: 'entrypoint', source: 'dist/assets/index.js', target: 'index.html' },
    { kind: 'entrypoint', source: 'dist/assets/editor.js', target: 'src/editor.js' },
    { kind: 'import', source: 'index.html', target: 'src/main.js' },
    { kind: 'import', source: 'src/main.js', target: 'node_modules/big/index.js' },
    { kind: 'dynamic-import', source: 'src/main.js', target: 'src/editor.js' },
    { kind: 'import', source: 'src/editor.js', target: 'node_modules/md/index.js' },
  ],
};

function project() {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-sonda-'));
  writeFileSync(join(root, 'report.json'), JSON.stringify(report));
  return root;
}

test('the Sonda adapter reads pages, files and lazy imports from a report', () => {
  const root = project();
  const map = sondaAdapter(root, join(root, 'report.json'));
  assert.equal(map.bundler, 'vite');
  assert.deepEqual(map.entries.map((e) => [e.name, e.initialChunks.sort()]), [['/', ['dist/assets/index.js', 'dist/assets/vendor.js']]]);
  assert.ok(map.imports.some((e) => e.from === 'src/main.js' && e.to === 'src/editor.js' && e.dynamic));
  const vendor = map.chunks.find((c) => c.file === 'dist/assets/vendor.js')!;
  assert.equal(vendor.compressedBytes, 3000);
  assert.equal(vendor.moduleBytes['node_modules/big/index.js'], 9000);
});

test('a page made from a Sonda report counts only what loads up front', () => {
  const root = project();
  const result = analyze(sondaAdapter(root, join(root, 'report.json')));
  assert.deepEqual(result.pages, [{ name: '/', compressedBytes: 4000, rawBytes: 12000 }]);
});

test('findSondaReport picks the client report when Next.js writes one per environment', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-sonda-'));
  for (const f of ['sonda_nodejs_0.json', 'sonda_client_0.json', 'sonda_edge_0.json']) writeFileSync(join(root, f), '{}');
  assert.match(findSondaReport(root, '.')!, /sonda_client_0\.json$/);
  assert.equal(findSondaReport(root, 'missing'), undefined);
});

test('reports from Sonda 0.14.0 and older come with a note about known Sonda bugs', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-sonda-'));
  const write = (integration: string, version: string) => {
    writeFileSync(join(root, 'r.json'), JSON.stringify({ ...report, metadata: { ...report.metadata, integration, version } }));
    return sondaAdapter(root, join(root, 'r.json')).notes;
  };
  assert.match(write('esbuild', '0.14.0')[0]!, /shared chunks/);
  assert.equal(write('angular', '0.13.2').length, 1);
  assert.deepEqual(write('esbuild', '0.14.1'), []);
  assert.deepEqual(write('webpack', '0.14.0'), []);
});

test('imports a report left out are read back from the source files', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-src-'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'node_modules/lib/dist'), { recursive: true });
  writeFileSync(join(root, 'node_modules/lib/package.json'), JSON.stringify({ name: 'lib', module: 'dist/lib.mjs' }));
  writeFileSync(
    join(root, 'src/main.ts'),
    [
      "import { a } from './a.js';",
      "import lib from 'lib';",
      "// import nope from './commented-out';",
      "document.onclick = () => import('./lazy');",
      "const notShipped = require('./missing');",
    ].join('\n'),
  );
  const ids = ['src/main.ts', 'src/a.ts', 'src/lazy.ts', 'src/commented-out.ts', 'node_modules/lib/dist/lib.mjs'];
  const imports = [{ from: 'src/main.ts', to: 'src/a.ts', dynamic: false }];
  const added = addImportsFromSource(root, ids, imports, new Map());
  assert.equal(added, 2);
  assert.deepEqual(imports.slice(1), [
    { from: 'src/main.ts', to: 'node_modules/lib/dist/lib.mjs', dynamic: false },
    { from: 'src/main.ts', to: 'src/lazy.ts', dynamic: true },
  ]);
});
