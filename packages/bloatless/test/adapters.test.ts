import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isCommonJsOnly, normalizeId, packageFor, pageNameFromHtml } from '../src/adapters/shared.ts';
import { initialScripts, sourceToId, sourcemapAdapter } from '../src/adapters/sourcemap.ts';
import { bytesPerSource, decodeVlq } from '../src/adapters/vlq.ts';
import { resourceFromIdentifier } from '../src/adapters/webpack.ts';

test('normalizeId strips null bytes, queries and the project root', () => {
  assert.equal(normalizeId('\0/project/node_modules/lodash/lodash.js?commonjs-module', '/project'), 'node_modules/lodash/lodash.js');
  assert.equal(normalizeId('/project/src/main.ts', '/project'), 'src/main.ts');
  assert.equal(normalizeId('./src/a.js', '/project'), 'src/a.js');
});

test('packageFor reads name, version and module format from the installed package', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-'));
  mkdirSync(join(root, 'node_modules/@scope/thing'), { recursive: true });
  writeFileSync(join(root, 'node_modules/@scope/thing/package.json'), JSON.stringify({ name: '@scope/thing', version: '2.1.0', main: 'index.js' }));
  const ref = packageFor('node_modules/@scope/thing/lib/x.js', root);
  assert.deepEqual(ref, { name: '@scope/thing', version: '2.1.0', dir: 'node_modules/@scope/thing', commonjsOnly: true });
  assert.equal(packageFor('src/app.js', root), undefined);
});

test('packageFor uses the innermost node_modules, so nested copies stay apart', () => {
  const ref = packageFor('node_modules/a/node_modules/lodash/lodash.js', '/nowhere');
  assert.equal(ref?.dir, 'node_modules/a/node_modules/lodash');
  assert.equal(ref?.name, 'lodash');
});

test('isCommonJsOnly spots packages with no ES module build', () => {
  assert.equal(isCommonJsOnly({ main: 'lodash.js' }), true);
  assert.equal(isCommonJsOnly({ main: 'index.js', module: 'index.mjs' }), false);
  assert.equal(isCommonJsOnly({ type: 'module' }), false);
  assert.equal(isCommonJsOnly({ exports: { '.': { import: './a.mjs', require: './a.cjs' } } }), false);
  assert.equal(isCommonJsOnly({ exports: { '.': { require: './a.cjs', default: './a.js' } } }), true);
  assert.equal(isCommonJsOnly({ 'jsnext:main': 'dist/moment.js' }), false);
});

test('pageNameFromHtml turns HTML files into routes', () => {
  assert.equal(pageNameFromHtml('index.html'), '/');
  assert.equal(pageNameFromHtml('about/index.html'), '/about/');
  assert.equal(pageNameFromHtml('contact.html'), '/contact');
});

test('resourceFromIdentifier strips loaders, type prefixes and context details', () => {
  assert.equal(resourceFromIdentifier('/p/node_modules/babel-loader/lib/index.js!/p/src/a.js'), '/p/src/a.js');
  assert.equal(resourceFromIdentifier('javascript/esm|/p/src/a.mjs'), '/p/src/a.mjs');
  assert.equal(resourceFromIdentifier('/p/node_modules/moment/locale|sync|/^\\.\\/.*$/'), '/p/node_modules/moment/locale');
});

test('decodeVlq reads base64 VLQ segments', () => {
  assert.deepEqual(decodeVlq('AAAA'), [0, 0, 0, 0]);
  assert.deepEqual(decodeVlq('AACA'), [0, 0, 1, 0]);
  assert.deepEqual(decodeVlq('D'), [-1]);
  assert.deepEqual(decodeVlq('gB'), [16]);
});

test('bytesPerSource gives each segment the characters up to the next one', () => {
  // Line 0: columns 0-4 from source 0, columns 5+ from source 1.
  const code = 'aaaaabbbbbbb';
  const totals = bytesPerSource(code, { sources: ['a.js', 'b.js'], mappings: 'AAAA,KCAA' });
  assert.equal(totals.get(0), 5);
  assert.equal(totals.get(1), 7);
});

test('sourceToId resolves webpack:// sources against the project, others against the map', () => {
  assert.equal(sourceToId('webpack://app/./src/a.js', undefined, '/p/dist', '/p'), 'src/a.js');
  assert.equal(sourceToId('webpack://app/./node_modules/x/i.js?abc', undefined, '/p/dist', '/p'), 'node_modules/x/i.js');
  assert.equal(sourceToId('../src/a.ts', undefined, '/p/dist', '/p'), 'src/a.ts');
});

test('initialScripts finds script tags and modulepreloads', () => {
  const html = '<script type="module" src="/assets/index.js"></script><link rel="modulepreload" href="/assets/vendor.js">';
  assert.deepEqual(initialScripts(html), ['assets/index.js', 'assets/vendor.js']);
});

test('sourcemapAdapter reads sizes from source maps and pages from HTML', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-'));
  const out = join(root, 'dist');
  mkdirSync(join(out, 'assets'), { recursive: true });
  writeFileSync(join(out, 'index.html'), '<script type="module" src="/assets/index.js"></script>');
  writeFileSync(join(out, 'assets/index.js'), 'aaaaabbbbbbb\n//# sourceMappingURL=index.js.map');
  writeFileSync(join(out, 'assets/lazy.js'), 'ccc\n//# sourceMappingURL=lazy.js.map');
  writeFileSync(join(out, 'assets/index.js.map'), JSON.stringify({ version: 3, sources: ['../../src/a.js', '../../node_modules/b/i.js'], mappings: 'AAAA,KCAA' }));
  writeFileSync(join(out, 'assets/lazy.js.map'), JSON.stringify({ version: 3, sources: ['../../src/c.js'], mappings: 'AAAA' }));
  const map = sourcemapAdapter(root, out);
  assert.equal(map.hasImportGraph, false);
  assert.deepEqual(map.entries, [{ name: '/', modules: [], initialChunks: ['assets/index.js'] }]);
  const index = map.chunks.find((c) => c.file === 'assets/index.js')!;
  assert.deepEqual(index.moduleBytes, { 'src/a.js': 5, 'node_modules/b/i.js': 7 });
});

test('sourcemapAdapter explains what to do when there are no source maps', () => {
  const root = mkdtempSync(join(tmpdir(), 'bloatless-'));
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'dist/app.js'), 'console.log(1)');
  assert.throws(() => sourcemapAdapter(root, join(root, 'dist')), /Turn on source maps/);
});
