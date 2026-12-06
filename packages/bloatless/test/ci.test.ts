import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMMENT_MARKER, formatMarkdown, reasonFrom } from '../src/ci.ts';
import { loadConfig, parseSize } from '../src/config.ts';
import type { Report } from '../src/types.ts';
import { compare } from '../src/verify.ts';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '../src/cli.ts');
const fixture = join(here, '../../../fixtures/vite-app');

const report = (pages: Record<string, number>, keys: string[] = []): Report => ({
  bloatless: 'test',
  bundler: 'test',
  pages: Object.entries(pages).map(([name, b]) => ({ name, compressedBytes: b, rawBytes: b * 3 })),
  findings: keys.map((key) => ({ kind: 'eager-package', key, title: `${key} adds 10 KB to the first load`, detail: '', fix: '', savings: 10_000, pages: [] })),
  hasImportGraph: true,
  notes: [],
});
const skip = { status: 'skipped' as const };
const base = { ref: 'abc', sha: 'abc1234' };

test('parseSize understands bytes, KB and MB', () => {
  assert.equal(parseSize(150_000), 150_000);
  assert.equal(parseSize('150 KB'), 150_000);
  assert.equal(parseSize('150kb'), 150_000);
  assert.equal(parseSize('1.5 MB'), 1_500_000);
  assert.equal(parseSize('lots'), undefined);
  assert.equal(parseSize(-1), undefined);
});

test('loadConfig reads budgets from package.json and explains bad values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bloatless-config-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ bloatless: { budgets: { '/': '150 KB', '*': 200000 } } }));
  assert.deepEqual(loadConfig(dir), { budgets: { '/': 150_000, '*': 200_000 }, interactions: [] });
  writeFileSync(join(dir, 'bloatless.config.json'), JSON.stringify({ budgets: { '/': 'huge' } }));
  assert.throws(() => loadConfig(dir), /isn't a size bloatless understands/);
});

test('budgets fail when a page goes over, or grows while already over, but not when it shrinks', () => {
  const config = { budgets: { '/': 100_000 } };
  const over = compare(base, report({ '/': 90_000 }), report({ '/': 110_000 }), skip, skip, config);
  assert.equal(over.ok, false);
  assert.deepEqual(over.overBudget, [{ name: '/', size: 110_000, budget: 100_000, wasOver: false }]);
  assert.equal(over.verdict, '/ went over budget.');

  const stillOverButSmaller = compare(base, report({ '/': 130_000 }), report({ '/': 120_000 }), skip, skip, config);
  assert.equal(stillOverButSmaller.ok, true);
  assert.deepEqual(stillOverButSmaller.overBudget, []);

  const grewWhileOver = compare(base, report({ '/': 120_000 }), report({ '/': 125_000 }), skip, skip, config);
  assert.equal(grewWhileOver.overBudget[0]!.wasOver, true);
});

test('reasonFrom reads a "Bloatless:" line from the pull request description', () => {
  assert.equal(reasonFrom('Adds charts.\n\nBloatless: the dashboard needs the chart on first paint\n'), 'the dashboard needs the chart on first paint');
  assert.equal(reasonFrom('No reason here'), undefined);
});

test('the comment lists only changed pages, budgets, and new and fixed findings', () => {
  const config = { budgets: { '/': 100_000 } };
  const r = compare(base, report({ '/': 90_000, '/about': 50_000 }, ['eager:a']), report({ '/': 128_000, '/about': 50_000 }, ['eager:b']), skip, skip, config);
  const md = formatMarkdown(r);
  assert.ok(md.startsWith(COMMENT_MARKER));
  assert.match(md, /\| `\/` \| 90 KB \| 128 KB \| \+38 KB \| \*\*over 100 KB\*\* \|/);
  assert.doesNotMatch(md, /`\/about`/);
  assert.match(md, /1 other page didn't change\./);
  assert.match(md, /\*\*`\/` went over its 100 KB budget\*\*, at 128 KB\./);
  assert.match(md, /starts with `Bloatless:`/);
  assert.match(md, /\*\*New in this pull request\*\*\n- eager:b adds 10 KB/);
  assert.match(md, /\*\*Fixed in this pull request\*\*\n- eager:a adds 10 KB/);
  assert.match(formatMarkdown(r, 'needed for launch'), /Allowed by the pull request description: “needed for launch”/);

  const steady = formatMarkdown(compare(base, report({ '/': 130_000 }), report({ '/': 130_000 }), skip, skip, config));
  assert.match(steady, /`\/` is over its 100 KB budget at 130 KB, but this pull request didn't make it bigger\./);

  const same = formatMarkdown(compare(base, report({ '/': 1000 }), report({ '/': 1000 }), skip, skip));
  assert.match(same, /No change in first-load JavaScript\./);
});

const git = (cwd: string, ...args: string[]) =>
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });

test('ci end to end: a pull request over budget fails and its comment is posted, then updated', { skip: !existsSync(join(fixture, 'node_modules')) && 'fixture not installed' }, async () => {
  // A repo whose base commit fits the budget and whose pull request adds chart.js back to a lighter page.
  const dir = mkdtempSync(join(tmpdir(), 'bloatless-ci-'));
  for (const f of ['index.html', 'package-lock.json', 'vite.config.js', 'src']) cpSync(join(fixture, f), join(dir, f), { recursive: true });
  symlinkSync(join(fixture, 'node_modules'), join(dir, 'node_modules'), 'dir');
  const pkg = JSON.parse(readFileSync(join(fixture, 'package.json'), 'utf8'));
  pkg.bloatless = { budgets: { '/': '120 KB' } };
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n');
  writeFileSync(join(dir, 'src/utils/index.js'), "export * from './date.js';\n");
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  const baseSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  writeFileSync(join(dir, 'src/utils/index.js'), "export * from './date.js';\nexport * from './chart.js';\n");
  git(dir, 'commit', '-qam', 'pr');

  // A fake GitHub API that records what the action sends.
  const requests: { method: string; url: string; body: any }[] = [];
  const comments: any[] = [];
  const server = createServer((req, res) => {
    let data = '';
    req.on('data', (d) => (data += d));
    req.on('end', () => {
      const body = data ? JSON.parse(data) : undefined;
      requests.push({ method: req.method!, url: req.url!, body });
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET') return res.end(JSON.stringify(comments));
      if (req.method === 'POST') {
        const c = { id: 7, body: body.body, html_url: 'https://github.com/o/r/pull/12#issuecomment-7' };
        comments.push(c);
        return res.end(JSON.stringify(c));
      }
      comments[0].body = body.body;
      res.end(JSON.stringify(comments[0]));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;

  const event = join(dir, '..', `event-${Date.now()}.json`);
  const summary = join(dir, '..', `summary-${Date.now()}.md`);
  writeFileSync(summary, '');
  const runCi = async (body: string) => {
    writeFileSync(event, JSON.stringify({ pull_request: { number: 12, base: { sha: baseSha }, body } }));
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, 'ci', '--comment', dir], {
      env: {
        ...process.env,
        GITHUB_EVENT_PATH: event,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_TOKEN: 'test-token',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_API_URL: `http://127.0.0.1:${port}`,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const code = await new Promise<number>((r) => child.on('exit', (c) => r(c ?? 1)));
    return { code, stdout, stderr };
  };

  try {
    const first = await runCi('Adds charts back.');
    assert.equal(first.code, 1, first.stderr);
    assert.match(first.stdout, /went over its 120 KB budget/);
    assert.match(first.stdout, /chart\.js adds/);
    assert.equal(requests.filter((r) => r.method === 'POST').length, 1);
    assert.equal(requests.find((r) => r.method === 'POST')!.url, '/repos/o/r/issues/12/comments');
    assert.match(readFileSync(summary, 'utf8'), /### Bloatless/);

    const second = await runCi('Adds charts back.\n\nBloatless: the dashboard needs the chart right away');
    assert.equal(second.code, 0, second.stderr);
    assert.equal(requests.filter((r) => r.method === 'POST').length, 1, 'the second run updates the comment instead of adding one');
    const patch = requests.find((r) => r.method === 'PATCH')!;
    assert.equal(patch.url, '/repos/o/r/issues/comments/7');
    assert.match(patch.body.body, /Allowed by the pull request description/);
  } finally {
    server.close();
  }
});
