import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '../src/cli.ts');
const fixture = join(here, '../../../fixtures/vite-app');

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
