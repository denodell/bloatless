import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { STAYFAST } from '../src/brand.ts';
import { workflowFiles } from '../src/workflows.ts';
import { git, stayfast, makeApp, setApp } from './app.ts';

/** The base app, then a commit that makes / heavier, takes /about over its budget and adds lodash. */
function regressedApp() {
  const dir = makeApp();
  const base = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  setApp(dir, 'page / 3500\npage /about 3000\nextra chart\nextra moment\nextra lodash\n');
  git(dir, 'commit', '-qam', 'heavier');
  return { dir, base, head: git(dir, 'rev-parse', 'HEAD').stdout.trim() };
}

test('issues plans one issue per regression, with its brief, and posts nothing without a token', async () => {
  const { dir, base, head } = regressedApp();
  const run = await stayfast(['issues', '--json', dir]);
  assert.equal(run.code, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.base.sha, base, 'HEAD~1 is the last good commit on a manual run');
  assert.equal(result.head.sha, head);
  assert.match(result.note, /GITHUB_TOKEN or GITHUB_REPOSITORY is missing/);
  assert.deepEqual(
    result.issues.map((i: any) => [i.key, i.title]),
    [
      ['metric:weight:bytes:/', 'Page weight on / got worse by 500 B'],
      ['metric:weight:bytes:/about', 'Page weight on /about went over its 2.5 KB budget'],
    ],
  );
  const [home, about] = result.issues;
  assert.match(home.body, new RegExp(`^Page weight on / got worse by 500 B, between ${base.slice(0, 7)}\\.\\.\\.${head.slice(0, 7)}\\.`));
  assert.match(home.body, /\| page weight on `\/` \| 3\.0 KB \| 3\.5 KB \| \+500 B \| 5\.0 KB \|/);
  assert.match(home.body, /## What changed\n\n### lodash is loaded on every page\n\nlodash adds weight to every page\.\n\n```\nMeasured on 2 pages\.\n```\n\n\*\*Files to change\*\*\n\n- `src\/app\.txt:2`/);
  assert.match(home.body, /## Check a fix\n\nMake the change on a branch, then run `npx stayfast verify`\./);
  assert.match(home.body, new RegExp(`\`npx stayfast verify --base ${base}\` on main compares main with the last good commit`));
  assert.match(home.body, /<!-- stayfast-issue: metric:weight:bytes:\/ -->$/);
  assert.doesNotMatch(about.body, /## What changed/, 'lodash is in the issue for its own page');

  const text = await stayfast(['issues', dir]);
  assert.match(text.stdout, new RegExp(`^Stayfast issues · ${head.slice(0, 7)} against ${base.slice(0, 7)}\n\nWould open  Page weight on / got worse`));
});

test('a new finding on a page that got no worse is an issue of its own, and no change opens none', async () => {
  const { dir, head } = regressedApp();
  setApp(dir, 'page / 3500\npage /about 3000\nextra chart\nextra moment\nextra lodash\nextra dayjs\n');
  git(dir, 'commit', '-qam', 'dayjs');
  const result = JSON.parse((await stayfast(['issues', '--json', '--base', head, dir])).stdout);
  assert.deepEqual(result.issues.map((i: any) => i.key), ['finding:weight:extra:dayjs']);
  assert.equal(result.issues[0].title, 'dayjs is loaded on every page');
  assert.match(result.issues[0].body, new RegExp(`^New between ${head.slice(0, 7)}\\.\\.\\.[0-9a-f]{7}\\. The last good commit is ${head}\\.\n\n### dayjs is loaded`));

  const quiet = await stayfast(['issues', '--base', 'HEAD', dir]);
  assert.match(quiet.stdout, /Nothing got worse, so there's nothing to open\./);
});

test('issues opens what isn\'t already open, labels it, and finds it again next time', async () => {
  const { dir, base } = regressedApp();
  const opened: { title: string; body: string; html_url: string }[] = [];
  const calls: string[] = [];
  const labels = new Set<string>();
  const api = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls.push(`${req.method} ${req.url}`);
      res.setHeader('content-type', 'application/json');
      if (req.url!.startsWith('/repos/den/locked/')) return res.writeHead(403).end('{}');
      if (req.url!.startsWith('/repos/den/app/issues?')) {
        assert.match(req.url!, /[?&]labels=stayfast&/);
        const ours = [{ name: 'stayfast' }];
        const existing = { body: 'Earlier\n<!-- stayfast-issue: metric:weight:bytes:/about -->', html_url: 'https://github.test/issues/1', labels: ours };
        const pr = { body: '<!-- stayfast-issue: metric:weight:bytes:/ -->', html_url: 'https://github.test/pull/2', pull_request: {}, labels: ours };
        const pasted = { body: '<!-- stayfast-issue: metric:weight:bytes:/ -->', html_url: 'https://github.test/issues/9', labels: [] };
        return res.end(JSON.stringify([existing, pr, pasted, { body: null, html_url: 'x', labels: ours }, ...opened]));
      }
      const label = /^\/repos\/den\/app\/labels\/(.+)$/.exec(req.url!);
      if (label) return labels.has(decodeURIComponent(label[1]!)) ? res.end('{}') : res.writeHead(404).end('{}');
      if (req.url === '/repos/den/app/labels') {
        labels.add(JSON.parse(body).name);
        return res.end('{}');
      }
      if (req.method === 'POST' && req.url === '/repos/den/app/issues') {
        const issue = JSON.parse(body);
        assert.deepEqual(issue.labels, ['stayfast:investigate', 'stayfast']);
        opened.push({ ...issue, labels: issue.labels.map((name: string) => ({ name })), html_url: `https://github.test/issues/${opened.length + 3}` });
        return res.end(JSON.stringify(opened.at(-1)));
      }
      res.writeHead(500).end('{}');
    });
  });
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
  const env = (repo = 'den/app') => ({ GITHUB_TOKEN: 't', GITHUB_REPOSITORY: repo, GITHUB_API_URL: `http://127.0.0.1:${(api.address() as { port: number }).port}`, GITHUB_SERVER_URL: 'https://github.test' });
  try {
    const first = await stayfast(['issues', dir], env());
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /Opened  Page weight on \/ got worse by 500 B\n {2}https:\/\/github\.test\/issues\/3\nAlready open  Page weight on \/about went over its 2\.5 KB budget\n {2}https:\/\/github\.test\/issues\/1/);
    assert.match(first.stderr, /Opening an issue: Page weight on \/ got worse/);
    assert.equal(opened.length, 1);
    assert.match(opened[0]!.body, new RegExp(`between \\[${base.slice(0, 7)}\\.\\.\\.[0-9a-f]{7}\\]\\(https://github\\.test/den/app/compare/${base}\\.\\.\\.[0-9a-f]{40}\\)`));
    assert.deepEqual([...labels], ['stayfast:investigate', 'stayfast'], 'both labels are created when the repo has neither');

    const second = await stayfast(['issues', dir], env());
    assert.match(second.stdout, /Already open  Page weight on \/ got worse/);
    assert.equal(opened.length, 1, 'nothing is opened twice');

    const locked = await stayfast(['issues', dir], env('den/locked'));
    assert.equal(locked.code, 1);
    assert.match(locked.stderr, /returned 403\. The workflow needs "issues: write" permission\./);
  } finally {
    api.close();
  }
});

test('the last good commit comes from the push, or from a day ago on a schedule', async () => {
  const { dir, base } = regressedApp();
  const event = join(tmpdir(), `stayfast-push-${process.pid}.json`);
  try {
    // A push of the base commit alone: nothing changed between before and after.
    writeFileSync(event, JSON.stringify({ before: git(dir, 'rev-parse', 'HEAD').stdout.trim() }));
    assert.equal(JSON.parse((await stayfast(['issues', '--json', dir], { GITHUB_EVENT_PATH: event })).stdout).issues.length, 0);

    writeFileSync(event, JSON.stringify({ before: '0'.repeat(40) }));
    assert.equal(JSON.parse((await stayfast(['issues', '--json', dir], { GITHUB_EVENT_PATH: event })).stdout).base.sha, base, 'a new branch falls back to HEAD~1');

    writeFileSync(event, 'not json');
    assert.equal(JSON.parse((await stayfast(['issues', '--json', dir], { GITHUB_EVENT_PATH: event })).stdout).base.sha, base);
  } finally {
    rmSync(event, { force: true });
  }

  // A back-dated copy of the base commit, then two more on top, so a day ago is two commits back.
  const old = '2026-01-01T00:00:00Z';
  const dated = (cwd: string, ...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, env: { ...process.env, GIT_COMMITTER_DATE: old, GIT_AUTHOR_DATE: old } });
  dated(dir, 'checkout', '-q', base);
  dated(dir, 'commit', '-q', '--amend', '--no-edit');
  const oldBase = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  setApp(dir, 'page / 3500\npage /about 2000\nextra chart\nextra moment\n');
  git(dir, 'commit', '-qam', 'heavier home');
  setApp(dir, 'page / 3500\npage /about 2000\nextra chart\nextra moment\nextra lodash\n');
  git(dir, 'commit', '-qam', 'lodash');
  const nightly = JSON.parse((await stayfast(['issues', '--json', dir], { GITHUB_EVENT_NAME: 'schedule' })).stdout);
  assert.equal(nightly.base.sha, oldBase);
  assert.deepEqual(nightly.issues.map((i: any) => i.key), ['metric:weight:bytes:/']);
});

test('issues needs an earlier commit to compare with', async () => {
  const dir = makeApp();
  const run = await stayfast(['issues', dir]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /There's no earlier commit to compare with\. Give one with --base\./);
  rmSync(join(dir, '.git'), { recursive: true, force: true });
  assert.match((await stayfast(['issues', dir])).stderr, /stayfast issues compares this commit with an earlier one/);
});

test('workflows writes the four-state loop, keeps edited files, and replaces them with --force', async () => {
  const dir = makeApp();
  const first = await stayfast(['workflows', dir]);
  assert.equal(first.code, 0, first.stderr);
  const paths = ['.github/workflows/perf.yml', '.github/workflows/perf-alert.yml', '.github/workflows/perf-agent.yml', '.github/workflows/perf-merged.yml', '.github/perf/investigate.md', '.github/perf/fix.md', '.github/perf/review.md', '.github/perf/verify.md'];
  for (const p of paths) assert.ok(existsSync(join(dir, p)), p);
  assert.match(first.stdout, /^Wrote {2}\.github\/workflows\/perf\.yml/);
  assert.match(first.stdout, /PERF_BOT_TOKEN/);

  const agent = readFileSync(join(dir, '.github/workflows/perf-agent.yml'), 'utf8');
  assert.match(agent, /if: contains\(fromJSON\('\["stayfast:investigate","stayfast:fix","stayfast:review","stayfast:verify"\]'\), github\.event\.label\.name\)/);
  assert.match(agent, /"args":\["stayfast","mcp"\]/);
  assert.match(agent, /--allowedTools 'Read,Edit,Write,Glob,Grep,mcp__perf__check,mcp__perf__explain,mcp__perf__verify,mcp__perf__review,Bash\(git:\*\),Bash\(gh:\*\)'/);
  assert.match(readFileSync(join(dir, '.github/workflows/perf.yml'), 'utf8'), /run: npx stayfast issues \$\{\{ github\.event_name == 'schedule' && '--nightly' \|\| '' \}\}/);

  writeFileSync(join(dir, '.github/perf/fix.md'), 'my own prompt\n');
  const again = await stayfast(['workflows', dir]);
  assert.match(again.stdout, /Kept {3}\.github\/perf\/fix\.md/);
  assert.match(again.stdout, /Run stayfast workflows --force to replace them\./);
  assert.equal(readFileSync(join(dir, '.github/perf/fix.md'), 'utf8'), 'my own prompt\n');
  await stayfast(['workflows', '--force', dir]);
  assert.match(readFileSync(join(dir, '.github/perf/fix.md'), 'utf8'), /^# Fix a performance problem/);
});

test('a runtime\'s own commands become agent tools in the workflow', () => {
  const files = workflowFiles({ brand: { ...STAYFAST, command: 'bloatless' }, tagline: '', commands: [{ name: 'why', usage: '', title: '', description: '', run: async () => ({ text: '' }) }] });
  assert.match(files['.github/workflows/perf-agent.yml']!, /mcp__perf__review,mcp__perf__why,Bash/);
  assert.match(files['.github/workflows/perf.yml']!, /npx bloatless ci --comment/);
});

test('alert turns an outside event into issues through plugins with fromEvent', async () => {
  const dir = makeApp();
  const event = join(tmpdir(), `stayfast-dispatch-${process.pid}.json`);
  try {
    assert.match((await stayfast(['alert', dir])).stderr, /stayfast alert reads an event from a file\. Give one with --event, or run it in a repository_dispatch workflow\./);
    writeFileSync(event, '{ broken');
    assert.match((await stayfast(['alert', '--event', event, dir])).stderr, /Couldn't read the event in .*: /);
    writeFileSync(event, JSON.stringify({ client_payload: { page: '/cart' } }));
    assert.match((await stayfast(['alert', dir], { GITHUB_EVENT_PATH: event })).stderr, /No plugin in the config reads events\. Add one with fromEvent, such as the real-user plugin\./);

    writeFileSync(
      join(dir, 'stayfast.config.mjs'),
      `export default { plugins: [{ id: 'field', name: 'Field', metrics: [], needs: {}, async fromEvent(e) {
        return e.page ? [{ id: 'slow:' + e.page, title: e.page + ' is slow for real users', subject: { kind: 'page', key: e.page, label: e.page }, source: 'field', summary: 'People wait.', ...(e.fix ? { fix: 'Load less.' } : {}) }] : [];
      } }] };\n`,
    );
    const run = await stayfast(['alert', '--json', dir], { GITHUB_EVENT_PATH: event });
    assert.equal(run.code, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.issues[0].key, 'field:field:slow:/cart', 'the repository_dispatch payload is read from client_payload');
    assert.match(result.issues[0].body, /^People wait\.\n\n## Check a fix\n\nThis came from real users, so no check in the suite covers it yet\./);
    assert.match(result.issues[0].body, /<!-- stayfast-issue: field:field:slow:\/cart -->$/);
    assert.match(result.note, /GITHUB_TOKEN or GITHUB_REPOSITORY is missing/);

    writeFileSync(event, JSON.stringify({ client_payload: { other: 1 }, page: '/home', fix: true }));
    const direct = await stayfast(['alert', `--event=${event}`, dir]);
    assert.match(direct.stdout, /^Stayfast alert\n\nWould open {2}\/home is slow for real users/, 'a file given with --event is the payload itself');
    const body = JSON.parse((await stayfast(['alert', '--json', '--event', event, dir])).stdout).issues[0].body;
    assert.match(body, /\*\*Where to start:\*\* Load less\./);

    writeFileSync(event, JSON.stringify({}));
    assert.match((await stayfast(['alert', '--event', event, dir])).stdout, /The event named no problem to open an issue for\./);
    assert.match((await stayfast(['alert', '--event'])).stderr, /--event needs a file/);
  } finally {
    rmSync(event, { force: true });
  }
});
