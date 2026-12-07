import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { APP, cli, git, stayfast, makeApp, setApp } from './app.ts';
import { spawn } from 'node:child_process';

test('check measures with the plugin, numbers the findings and caches the result', async () => {
  const dir = makeApp();
  const first = await stayfast([dir]);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /^Weight\n {2}page weight\n {2}\/ {9}3\.0 KB {2}budget 5\.0 KB\n {2}\/about {4}2\.0 KB {2}budget 2\.5 KB/);
  assert.match(first.stdout, /render time\n {2}\/ +40 ms/);
  assert.match(first.stdout, /Note: These numbers are made up for testing\./);
  assert.match(first.stdout, /Top findings\n {2}1 {2}moment is loaded on every page {2}-2\.0 KB\n {5}moment adds weight to every page\.\n {5}-> Load moment only where it is used\./);
  assert.doesNotMatch(first.stdout, /Soak/, 'nightly plugins wait for --nightly');
  assert.doesNotMatch(first.stdout, /building/, 'build logs go to stderr');
  assert.match(first.stdout, /Next: stayfast explain 1/);

  const cached = JSON.parse((await stayfast(['--json', dir])).stdout);
  assert.equal(cached.fromCache, true);
  assert.deepEqual(Object.keys(cached.results), ['weight']);
  const [folder] = readdirSync(join(dir, 'node_modules/.cache/stayfast'));
  const saved = readdirSync(join(dir, 'node_modules/.cache/stayfast', folder!));
  assert.ok(saved.some((f) => f.startsWith('base-')), 'a clean checkout is saved as the reference');

  const nightly = await stayfast(['--nightly', '--no-cache', dir]);
  assert.match(nightly.stdout, /Soak\n {2}DOM nodes\n {2}an hour of use +120/);

  setApp(dir, 'page / 6000\npage /about 2000\nextra a\nextra b\nextra c\nextra d\n');
  const many = await stayfast([dir]);
  assert.match(many.stdout, /over its 5\.0 KB budget/);
  assert.match(many.stdout, /1 more\. Run stayfast --all to see them\./);
  assert.match((await stayfast(['--all', dir])).stdout, / 4 {2}a is loaded/);

  setApp(dir, 'page / 100\n');
  assert.match((await stayfast([dir])).stdout, /Nothing to fix\./);
});

test('explain finds a finding by number, id or title and adds the verify step', async () => {
  const dir = makeApp();
  const byNumber = await stayfast(['explain', '1', dir]);
  assert.equal(byNumber.code, 0, byNumber.stderr);
  assert.equal(
    byNumber.stdout,
    [
      'Finding 1: moment is loaded on every page',
      '',
      'moment adds weight to every page.',
      '',
      'Measured on 2 pages.',
      '',
      'Files to change:',
      '  src/app.txt:2',
      '  build.mjs',
      '',
      'Steps:',
      '  1. Remove the line from src/app.txt.',
      '  2. Run stayfast verify to check the change made things better and the tests, type check and pages still pass.',
      '',
    ].join('\n'),
  );
  const byId = JSON.parse((await stayfast(['explain', 'extra:chart', '--json', dir])).stdout);
  assert.equal(byId.n, 2);
  assert.equal((JSON.parse((await stayfast(['explain', 'CHART', '--json', dir])).stdout)).finding.id, 'extra:chart');

  setApp(dir, `${APP}extra plain\n`);
  const fallback = await stayfast(['explain', 'plain', dir]);
  assert.match(fallback.stdout, /Steps:\n {2}1\. Load plain only where it is used\.\n {2}2\. Run stayfast verify/);

  const missing = await stayfast(['explain', '9', dir]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /No finding matches "9"\. Run stayfast --all to list them\./);
});

test('verify passes a fix, fails a regression, and reports tests and types', async () => {
  const dir = makeApp();
  const verify = (...args: string[]) => stayfast(['verify', '--no-browser', ...args, dir]);

  const unchanged = await verify();
  assert.equal(unchanged.code, 0);
  assert.match(unchanged.stdout, /Nothing has changed since your last commit/);

  setApp(dir, 'page / 2000\npage /about 2000\nextra moment\n');
  const fixed = await verify();
  assert.equal(fixed.code, 0, fixed.stderr);
  assert.match(fixed.stdout, /^Stayfast verify · against HEAD \([0-9a-f]{7}\)/);
  assert.match(fixed.stdout, /Page weight\n {2}\/ {9}3\.0 KB -> 2\.0 KB {3}-1\.0 KB {2}budget 5\.0 KB\n {2}\/about {4}2\.0 KB -> 2\.0 KB {3}same {2}budget 2\.5 KB/);
  assert.match(fixed.stdout, /Fixed\n {2}chart is loaded on every page/);
  assert.match(fixed.stdout, /Tests {3}3 passed \(npm test\)\nTypes {3}passed \(npm run typecheck\)\nChrome {2}skipped\. Skipped with --no-browser\./);
  assert.match(fixed.stdout, /\n\nSmaller, and nothing broke\.\n$/);

  setApp(dir, 'page / 6000\npage /about 2000\nextra chart\nextra moment\nextra lodash\n');
  writeFileSync(join(dir, 'src/fail'), '');
  writeFileSync(join(dir, 'src/typefail'), '');
  const worse = await verify('--json');
  assert.equal(worse.code, 1);
  const result = JSON.parse(worse.stdout);
  assert.equal(result.ok, false);
  assert.deepEqual(result.added.map((f: any) => f.finding.id), ['extra:lodash']);
  assert.equal(result.tests.failed, 1);
  assert.equal(result.verdict, 'Page weight on / went over its budget, at 6.0 KB, the tests failed and the type check failed.');

  const text = await verify('--no-tests', '--no-types');
  assert.match(text.stdout, /over its 5\.0 KB budget/);
  assert.match(text.stdout, /New\n {2}lodash is loaded on every page/);
  assert.match(text.stdout, /Tests {3}skipped\. Skipped with --no-tests\./);

  const output = await verify('--no-types');
  assert.match(output.stdout, /Tests {3}1 failed, 2 passed/);
  assert.match(output.stdout, /Tests output \(last lines\):\n[^]*?\n {2}# pass 2\n {2}# fail 1/);
});

test('verify against an older commit builds it in a worktree, and a broken build explains itself', async () => {
  const dir = makeApp();
  const base = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  setApp(dir, 'page / 3000\npage /about 3000\nextra chart\nextra moment\n');
  git(dir, 'commit', '-qam', 'heavier about page');

  const run = await stayfast(['verify', '--no-browser', '--no-tests', '--no-types', '--base', base, dir]);
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.stdout, /against [0-9a-f]{7}/);
  assert.match(run.stdout, /Page weight on \/about went over its budget, at 3\.0 KB\./);
  assert.match(run.stdout, /\/about +2\.0 KB -> 3\.0 KB +\+1\.0 KB {2}over its 2\.5 KB budget/);

  setApp(dir, 'page / 3000\npage /about 4000\n');
  const already = await stayfast(['verify', '--no-browser', '--no-tests', '--no-types', `--base=HEAD`, dir]);
  assert.match(already.stdout, /Page weight on \/about was already over its budget and got worse, at 4\.0 KB/);

  setApp(dir, 'broken\n');
  git(dir, 'commit', '-qam', 'break the build');
  setApp(dir, APP);
  const broken = await stayfast(['verify', '--no-browser', '--no-tests', '--no-types', dir]);
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /Couldn't measure [0-9a-f]{7} to compare against: "node build\.mjs" failed:\nsrc\/app\.txt: broken/);
  assert.match(broken.stderr, /Running stayfast on a clean checkout before you make changes/);

  const missing = await stayfast(['verify', '--base', 'nope', dir]);
  assert.match(missing.stderr, /Couldn't find the commit "nope"\./);
});

test('review writes a prompt with the finding, the risks, the receipt and the change', async () => {
  const dir = makeApp();
  setApp(dir, 'page / 2000\npage /about 2000\nextra chart\n');
  writeFileSync(join(dir, 'src/new.txt'), 'new\n');
  const run = await stayfast(['review', '1', '--no-browser', '--no-tests', '--no-types', '--json', dir]);
  assert.equal(run.code, 0, run.stderr);
  const packet = JSON.parse(run.stdout);
  assert.equal(packet.explanation.finding.id, 'extra:moment');
  assert.deepEqual(packet.notes, ['Check nothing was deleted just to make the number smaller.']);
  assert.match(packet.change, /-extra moment/);
  assert.match(packet.change, /New files not yet added to git:\nsrc\/new\.txt/);
  assert.match(packet.prompt, /## The finding: moment is loaded on every page/);
  assert.match(packet.prompt, /Files: src\/app\.txt:2, build\.mjs/);
  assert.match(packet.prompt, /## Risks to check for this kind of change\n- Check nothing was deleted/);
  assert.match(packet.prompt, /## The verify receipt\n\n```\nStayfast verify/);
  assert.match(packet.prompt, /```diff\n/);

  const plain = await stayfast(['review', '--no-browser', '--no-tests', '--no-types', dir]);
  assert.doesNotMatch(plain.stdout, /## The finding/);

  writeFileSync(join(dir, 'src/big.txt'), 'x'.repeat(70_000));
  git(dir, 'add', 'src/big.txt');
  assert.match((await stayfast(['review', '--no-browser', '--no-tests', '--no-types', dir])).stdout, /cut short at 60000 characters/);

  const missing = await stayfast(['review', '7', '--no-browser', '--no-tests', '--no-types', dir]);
  assert.match(missing.stderr, /No finding "7" in the measurement of [0-9a-f]{7}\./);
  assert.match((await stayfast(['review', '--base', 'nope', dir])).stderr, /Couldn't find the commit "nope"/);
});

test('ci compares a pull request with its base, fails without a reason and keeps one comment', async () => {
  const dir = makeApp();
  const base = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  setApp(dir, 'page / 6000\npage /about 2000\nextra chart\n');
  git(dir, 'commit', '-qam', 'heavier');

  const comments: { id: number; body: string }[] = [];
  const calls: string[] = [];
  const api = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls.push(`${req.method} ${req.url}`);
      res.setHeader('content-type', 'application/json');
      if (req.url!.includes('/repos/den/forbidden/')) return res.writeHead(403).end('{}');
      if (req.method === 'GET') return res.end(JSON.stringify([{ id: 1, body: 'someone else' }, ...comments]));
      const text = JSON.parse(body).body;
      if (req.method === 'POST') comments.push({ id: 99, body: text });
      else comments[0]!.body = text;
      res.end(JSON.stringify({ html_url: `https://github.test/c/${comments.length}` }));
    });
  });
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  const event = join(tmpdir(), `stayfast-event-${process.pid}.json`);
  const summary = join(tmpdir(), `stayfast-summary-${process.pid}.md`);
  const env = (body: string, repo = 'den/app') => {
    writeFileSync(event, JSON.stringify({ pull_request: { number: 7, base: { sha: base }, body } }));
    return { GITHUB_EVENT_PATH: event, GITHUB_STEP_SUMMARY: summary, GITHUB_TOKEN: 't', GITHUB_REPOSITORY: repo, GITHUB_API_URL: `${url}/` };
  };
  try {
    const failing = await stayfast(['ci', '--comment', dir], env('Adds weight.'));
    assert.equal(failing.code, 1, failing.stderr);
    assert.match(failing.stdout, /went over its 5\.0 KB budget/);
    assert.match(failing.stdout, /\*\*Fixed in this pull request\*\*\n- moment is loaded/);
    assert.match(failing.stderr, /Comment: https:\/\/github\.test\/c\/1/);
    assert.match(readFileSync(summary, 'utf8'), /^<!-- stayfast -->/);

    const allowed = await stayfast(['ci', '--comment', '--json', dir], env('Adds weight.\nStayfast: the chart is the product'));
    assert.equal(allowed.code, 0, allowed.stderr);
    assert.equal(JSON.parse(allowed.stdout).reason, 'the chart is the product');
    assert.equal(comments.length, 1, 'the second run updates the first comment');
    assert.match(comments[0]!.body, /Allowed by the pull request description/);
    assert.deepEqual(calls.filter((c) => !c.startsWith('GET')), ['POST /repos/den/app/issues/7/comments', 'PATCH /repos/den/app/issues/comments/99']);

    const forbidden = await stayfast(['ci', '--comment', dir], env('x', 'den/forbidden'));
    assert.match(forbidden.stderr, /returned 403\. The workflow needs "pull-requests: write" permission\./);

    const noToken = await stayfast(['ci', '--comment', dir], { ...env('x'), GITHUB_TOKEN: '' });
    assert.match(noToken.stderr, /Skipping the comment: GITHUB_TOKEN or GITHUB_REPOSITORY is missing/);

    const push = await stayfast(['ci', dir]);
    assert.equal(push.code, 1);
    assert.match(push.stdout, /\| Measurement \| Page \| Now \| Budget \|/);
    assert.match(push.stdout, /\| page weight \| `\/` \| 6\.0 KB \| \*\*over 5\.0 KB\*\* \|/);
    assert.match(push.stdout, /\| page weight \| `\/about` \| 2\.0 KB \| 2\.5 KB \|/);

    writeFileSync(event, 'not json');
    assert.equal((await stayfast(['ci', dir], { GITHUB_EVENT_PATH: event })).code, 1, 'a broken event file is treated as a push');

    const unknown = await stayfast(['ci', '--base', 'f'.repeat(40), dir]);
    assert.match(unknown.stderr, /Couldn't fetch the base commit fffffff/);
  } finally {
    api.close();
    rmSync(event, { force: true });
    rmSync(summary, { force: true });
  }
});

test('the command line explains bad input', async () => {
  const dir = makeApp();
  assert.match((await stayfast(['--help'])).stdout, /stayfast verify \[folder\]/);
  assert.match((await stayfast(['--version'])).stdout, /^\d+\.\d+\.\d+\n$/);
  const unknown = await stayfast(['--bogus']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown option --bogus/);
  assert.match((await stayfast(['/nowhere/at/all'])).stderr, /No package\.json in \/nowhere\/at\/all/);

  rmSync(join(dir, '.git'), { recursive: true, force: true });
  assert.match((await stayfast(['verify', dir])).stderr, /needs a git repository/);
  assert.match((await stayfast(['review', dir])).stderr, /review needs a git repository/);

  writeFileSync(join(dir, 'stayfast.config.mjs'), 'export default { plugins: [] }\n');
  assert.match((await stayfast([dir])).stderr, /The config has no plugins/);
  writeFileSync(join(dir, 'stayfast.config.mjs'), 'throw new Error("typo")\n');
  assert.match((await stayfast([dir])).stderr, /Couldn't load .*stayfast\.config\.mjs: typo/);
  rmSync(join(dir, 'stayfast.config.mjs'));
  assert.match((await stayfast([dir])).stderr, /No stayfast\.config\.ts in/);
  assert.ok(!existsSync(join(dir, 'dist')), 'nothing was built');
});

const modules = join(import.meta.dirname, '../../../fixtures/vite-app/node_modules');
const chrome = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].some(existsSync);

test('verify in Chrome: journeys are timed, and new page errors and slower journeys fail', { skip: !(chrome && existsSync(join(modules, 'puppeteer-core'))) && 'puppeteer-core or Chrome not installed' }, async () => {
  const journeys = [
    {
      name: 'Search and open',
      steps: [
        { action: 'hover', selector: '#go' },
        { action: 'type', selector: '#q', text: 'shoes' },
        { action: 'type', text: '!' },
        { action: 'press', key: 'Tab' },
        { action: 'wait', ms: 10 },
        { action: 'click', selector: '#go' },
      ],
      waitFor: '#done',
    },
    { name: 'Missing button', steps: [{ action: 'click', selector: '#nope' }] },
    { name: 'Capped', steps: [{ action: 'click', selector: '#go' }], waitFor: '#done', maxMs: 100 },
  ];
  const dir = makeApp({ journeys, modules });
  setApp(dir, `${APP}delay 1500\nerror\n`);
  const run = await stayfast(['verify', '--no-tests', '--no-types', dir]);
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.stdout, /Chrome {2}2 new errors\n {8}\/: Uncaught error: boom\n {8}\/about: Uncaught error: boom/);
  assert.match(run.stdout, /"Search and open" \d+ ms \(was \d+ ms, on Fast 3G\)/);
  assert.match(run.stdout, /"Missing button" couldn't run: /);
  assert.match(run.stdout, /A page has new errors in Chrome, "Search and open" now takes \d+ ms on a slow connection, up from \d+ ms, "Missing button" couldn't run and "Capped" now takes/);

  setApp(dir, `${APP}extra x\n`);
  const fine = await stayfast(['verify', '--no-tests', '--no-types', '--json', dir]);
  const result = JSON.parse(fine.stdout);
  assert.deepEqual(result.browser.pages, [{ page: '/', newErrors: [] }, { page: '/about', newErrors: [] }]);
  assert.equal(result.browser.interactions.length, 3);
});

test('verify skips Chrome when puppeteer-core is missing', async () => {
  const dir = makeApp();
  setApp(dir, `${APP}extra x\n`);
  const run = await stayfast(['verify', '--no-tests', '--no-types', dir]);
  assert.match(run.stdout, /Chrome {2}skipped\. Install puppeteer-core as a dev dependency/);
});

test('the MCP server runs the tools over stdio and keeps build logs off stdout', async () => {
  const dir = makeApp();
  setApp(dir, 'page / 2000\npage /about 2000\nextra moment\n');
  const call = (id: number, name: string, args: object = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'ping' },
    call(3, 'check', { all: true }),
    call(4, 'explain'),
    call(5, 'explain', { finding: 9 }),
    call(6, 'explain', { finding: 1 }),
    call(7, 'verify', { tests: false, types: false, browser: false }),
    call(8, 'review', { finding: 'extra:moment' }),
    call(9, 'nope'),
    call(10, 'verify', { base: 'nope', nightly: true }),
    call(14, 'review', { base: 'HEAD', nightly: true }),
    { jsonrpc: '2.0', id: 11, method: 'resources/list' },
    [{ jsonrpc: '2.0', id: 12, method: 'ping' }, { id: 13 }],
  ].map((m) => JSON.stringify(m));
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, 'mcp', dir], { env: { ...process.env, NO_COLOR: '1' } });
  let stdout = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stdin.end([...lines, 'not json', ''].join('\n'));
  await new Promise((r) => child.on('close', r));
  const replies = stdout.trim().split('\n').map((l) => JSON.parse(l));
  const by = (id: number | null) => replies.find((r) => r.id === id);
  assert.equal(replies.length, 15, stdout);
  assert.match(by(14).result.content[0].text, /## The verify receipt/);
  assert.deepEqual(by(2).result, {});
  assert.match(by(3).result.content[0].text, /Top findings/);
  assert.equal(by(3).result.structuredContent.findings.length, 1);
  assert.equal(by(4).result.isError, true);
  assert.match(by(5).result.content[0].text, /No finding matches "9"\. Call check to list them\./);
  assert.match(by(6).result.content[0].text, /^Finding 1: moment/);
  assert.equal(by(7).result.structuredContent.improved, true);
  assert.match(by(8).result.content[0].text, /## The finding: moment is loaded/);
  assert.equal(by(9).error.code, -32602);
  assert.match(by(10).result.content[0].text, /Couldn't find the commit "nope"/);
  assert.equal(by(11).error.code, -32601);
  assert.deepEqual(by(12).result, {});
  assert.equal(by(13).error.code, -32600);
  assert.equal(by(null).error.message, 'Parse error');
});

test('a plugin that needs the running app explains how to point at the built pages', async () => {
  const dir = makeApp();
  writeFileSync(
    join(dir, 'stayfast.config.mjs'),
    "export default { app: { build: 'node build.mjs', dir: 'nowhere' }, plugins: [{ id: 'live', name: 'Live', metrics: [], needs: { app: true }, measure: () => ({ values: [], findings: [] }) }] };\n",
  );
  const run = await stayfast([dir]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /A plugin needs the running app, but the build has no index\.html to serve\. Set app\.dir/);
});

test('apps that share a node_modules folder keep their own built pages', async () => {
  const shared = mkdtempSync(join(tmpdir(), 'stayfast-shared-'));
  const [a, b] = [makeApp(), makeApp()];
  for (const dir of [a, b]) symlinkSync(shared, join(dir, 'node_modules'), 'dir');
  setApp(a, `${APP}delay 111\n`);
  setApp(b, `${APP}delay 222\n`);
  const site = async (dir: string) => readFileSync(join(JSON.parse((await stayfast(['--json', dir])).stdout).site, 'index.html'), 'utf8');
  assert.match(await site(a), /111/);
  assert.match(await site(b), /222/);
  assert.match(await site(a), /111/, "measuring b didn't overwrite the pages measured for a");
});
