import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../src/args.ts';
import { formatTerminal, wrap } from '../src/report.ts';
import type { Report } from '../src/types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '../src/cli.ts');
const fixtures = join(here, '../../../fixtures');

test('parseArgs handles commands, folders and flags', () => {
  assert.deepEqual(parseArgs(['why', 'chart.js', 'app', '--json']), {
    command: 'why', target: 'chart.js', folder: 'app', all: false, json: true, noCache: false,
  });
  assert.equal((parseArgs(['--sonda', 'reports']) as any).sonda, 'reports');
  assert.equal((parseArgs(['--sonda=reports']) as any).sonda, 'reports');
  assert.throws(() => parseArgs(['fix', '1']), /removed in 0\.7/);
  assert.equal(parseArgs(['--help']), 'help');
  assert.throws(() => parseArgs(['--nope']), /Unknown option --nope/);
  assert.throws(() => parseArgs(['why']), /Tell me what to look for/);
});

test('wrap breaks text on word boundaries', () => {
  assert.deepEqual(wrap('one two three four', 9), ['one two', 'three', 'four']);
});

test('the terminal report shows sizes, top findings and a next step', () => {
  const report: Report = {
    bloatless: '0.1.0',
    bundler: 'vite',
    bundlerVersion: '7.3.8',
    pages: [{ name: '/', compressedBytes: 120_282, rawBytes: 400_000 }],
    hasImportGraph: true,
    notes: [],
    findings: [1, 2, 3, 4].map((n) => ({
      kind: 'eager-package' as const,
      key: `k${n}`,
      title: `pkg${n} adds ${50 - n} KB to the first load`,
      detail: 'Because.',
      fix: 'Load it lazily.',
      savings: (50 - n) * 1000,
      pages: ['/'],
      hint: `bloatless why pkg${n}`,
    })),
  };
  const out = formatTerminal(report, { width: 80 });
  assert.match(out, /Bloatless · Vite 7\.3\.8 · 1 page/);
  assert.match(out, /\/\s+120 KB/);
  assert.match(out, /saves about/);
  assert.match(out, / 1 {2}pkg1 adds 49 KB/);
  assert.doesNotMatch(out, /pkg4 adds/);
  assert.match(out, /\+ 1 smaller finding \(bloatless --all\)/);
  assert.match(out, /Next: bloatless why pkg1, or ask your agent to fix finding 1/);
  assert.match(formatTerminal(report, { all: true }), /pkg4 adds/);
});

{
  const dir = join(fixtures, 'vite-app');
  const installed = existsSync(join(dir, 'node_modules'));
  test('end to end on the Vite fixture, through Sonda', { skip: !installed && 'run npm install in fixtures/vite-app' }, () => {
    const res = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, '--json', '--no-cache', dir], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    assert.equal(res.status, 0, res.stderr);
    const report: Report = JSON.parse(res.stdout);
    const kinds = new Set(report.findings.map((f) => f.kind));
    assert.equal(report.bundler, 'vite');
    for (const k of ['eager-package', 'defeated-lazy'] as const) {
      assert.ok(kinds.has(k), `expected a ${k} finding, got ${[...kinds].join(', ')}`);
    }
    const chart = report.findings.find((f) => f.package === 'chart.js')!;
    assert.ok(chart.savings > 40_000, `chart.js savings ${chart.savings}`);
    const editor = report.findings.find((f) => f.kind === 'defeated-lazy')!;
    assert.match(editor.title, /src\/editor\.js/);
  });
}
