import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { STAYFAST } from '../src/brand.ts';
import { parseTestCounts, runTests, runTypes } from '../src/checks-run.ts';
import { defineConfig, loadConfig, parseJourneys } from '../src/config.ts';
import { help, parseArgs } from '../src/main.ts';
import { detectProject } from '../src/project.ts';
import { formatDelta, formatValue, median, parseSize } from '../src/units.ts';
import { findSite, runBuild } from '../src/versions.ts';

test('parseSize understands bytes, KB and MB', () => {
  assert.equal(parseSize(150000), 150000);
  assert.equal(parseSize('150 KB'), 150000);
  assert.equal(parseSize('1.5mb'), 1_500_000);
  assert.equal(parseSize('lots'), undefined);
  assert.equal(parseSize(-1), undefined);
});

test('values print in their own units', () => {
  assert.equal(formatValue(57_000, 'bytes'), '57 KB');
  assert.equal(formatValue(812.4, 'ms'), '812 ms');
  assert.equal(formatValue(0.1234, 'score'), '0.123');
  assert.equal(formatValue(12.34, '%'), '12.3%');
  assert.equal(formatValue(1.234, 'count/pass'), '1.23/pass');
  assert.equal(formatValue(41.6, 'count'), '42');
  assert.equal(formatDelta(-3000, 'bytes'), '-3.0 KB');
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([1, 2, 3, 4]), 2.5);
});

test('parseTestCounts reads common test runner summaries', () => {
  assert.deepEqual(parseTestCounts(' Test Files  3 passed (3)\n      Tests  2 failed | 212 passed (214)\n'), { passed: 212, failed: 2 });
  assert.deepEqual(parseTestCounts('Tests:       1 failed, 213 passed, 214 total'), { passed: 213, failed: 1 });
  assert.deepEqual(parseTestCounts('# tests 28\n# pass 28\n# fail 0'), { passed: 28, failed: 0 });
  assert.deepEqual(parseTestCounts('  28 passing (2s)\n  1 failing'), { passed: 28, failed: 1 });
  assert.deepEqual(parseTestCounts('nothing here'), {});
});

test('journeys use Jankless steps, and bad ones explain what they should be', () => {
  const [j] = parseJourneys([{ name: 'Open', page: '/x', steps: [{ action: 'click', selector: '#a' }, { action: 'wait', ms: 10 }], waitFor: '.done', loop: true }]);
  assert.deepEqual(j, { name: 'Open', page: '/x', steps: [{ action: 'click', selector: '#a' }, { action: 'wait', ms: 10 }], waitFor: '.done', loop: true });
  assert.throws(() => parseJourneys([{ name: 'Old', steps: [{ click: '#a' }] }]), /should be one of \{ "action": "click"/);
  assert.throws(() => parseJourneys([{ steps: [] }]), /needs a "name"/);
});

test('loadConfig prefers stayfast.config.mjs, then the preset, and needs a plugin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stayfast-config-'));
  writeFileSync(join(dir, 'package.json'), '{"name":"app"}');
  const project = detectProject(dir);
  await assert.rejects(loadConfig(project), /No stayfast\.config\.ts/);
  const fromPreset = await loadConfig(project, () => ({ plugins: [{ id: 'p', name: 'P', metrics: [], needs: {} }] }));
  assert.equal(fromPreset.plugins[0]!.id, 'p');
  assert.equal(fromPreset.reference, 'fresh');
  writeFileSync(join(dir, 'stayfast.config.mjs'), "export default { reference: 'stored', plugins: [{ id: 'file', name: 'F', metrics: [], needs: {} }] };");
  const fromFile = await loadConfig(project, () => ({ plugins: [] }));
  assert.equal(fromFile.plugins[0]!.id, 'file');
  assert.equal(fromFile.reference, 'stored');
});

test('parseArgs handles commands, targets, folders and flags', () => {
  const runtime = { brand: STAYFAST, tagline: 't', commands: [{ name: 'why', usage: 'why <name>', title: 'Why', description: 'd', target: { name: 'package', description: 'a package', example: 'chart.js' }, run: async () => ({ text: '' }) }] };
  assert.deepEqual(parseArgs(['verify', 'app', '--no-tests', '--base', 'main'], runtime), { command: 'verify', folder: 'app', all: false, json: false, noCache: false, nightly: false, tests: false, base: 'main' });
  assert.equal((parseArgs(['explain', '2'], runtime) as any).target, '2');
  assert.equal((parseArgs(['why', 'chart.js', 'web'], runtime) as any).folder, 'web');
  assert.equal((parseArgs(['review', '1'], runtime) as any).target, '1');
  assert.equal((parseArgs(['review', 'app'], runtime) as any).folder, 'app');
  assert.equal((parseArgs(['some/app'], runtime) as any).folder, 'some/app');
  assert.throws(() => parseArgs(['why'], runtime), /for example: stayfast why chart\.js/);
  assert.throws(() => parseArgs(['fix', '1'], runtime), /fix was removed/);
  assert.throws(() => parseArgs(['--wat'], runtime), /Unknown option --wat/);
  assert.match(help(runtime), /stayfast why <name>/);
});

test('the type check uses a typecheck script, or tsc when there is a tsconfig.json, and says why it skipped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stayfast-types-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
  assert.deepEqual(runTests(detectProject(dir)), { status: 'skipped', note: 'No "test" script in package.json.' });
  assert.deepEqual(runTypes(detectProject(dir)), { status: 'skipped', note: 'No tsconfig.json.' });
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ['*.ts'] }));
  assert.deepEqual(runTypes(detectProject(dir)), { status: 'skipped', note: "TypeScript isn't installed." });
  mkdirSync(join(dir, 'node_modules'));
  symlinkSync(join(import.meta.dirname, '../../../node_modules/typescript'), join(dir, 'node_modules/typescript'), 'dir');
  writeFileSync(join(dir, 'a.ts'), 'export const n: number = 1;\n');
  assert.deepEqual(runTypes(detectProject(dir)), { status: 'passed', command: 'tsc --noEmit' });
  writeFileSync(join(dir, 'a.ts'), 'export const n: number = "one";\n');
  const failed = runTypes(detectProject(dir));
  assert.equal(failed.status, 'failed');
  assert.match(failed.note!, /TS2322/);
});

test('a build needs a command, and the built pages are found or configured', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stayfast-build-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app' }));
  const config = { app: {}, reference: 'fresh' as const, journeys: [], plugins: [] };
  assert.throws(() => runBuild(detectProject(dir), config), /No "build" script in package\.json, and no app\.build in the config/);
  mkdirSync(join(dir, 'public'));
  writeFileSync(join(dir, 'public/index.html'), '');
  assert.equal(findSite(detectProject(dir), { ...config, app: { dir: 'public' } }, 0), join(dir, 'public'));
  assert.equal(findSite(detectProject(dir), { ...config, app: { dir: 'missing' } }, 0), undefined);
  assert.equal(findSite(detectProject(dir), config, 0), undefined);
  assert.equal(defineConfig(config), config);
});
