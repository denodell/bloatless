import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const here = import.meta.dirname;
const cli = join(here, '../../stayfast/src/cli.ts');
const plugin = join(here, '../src/index.ts');

function stayfast(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) =>
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', ...env } }, (err, stdout, stderr) =>
      done({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    ),
  );
}

test('a repository_dispatch alert becomes one issue per problem, and the next alert finds it open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stayfast-web-vitals-e2e-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'shop', private: true, type: 'module' }));
  writeFileSync(join(dir, 'stayfast.config.mjs'), `import { realUsers } from ${JSON.stringify(plugin)};\nexport default { plugins: [realUsers()] };\n`);
  const event = join(dir, 'event.json');
  writeFileSync(
    event,
    JSON.stringify({
      action: 'perf-alert',
      client_payload: {
        alerts: [
          { metric: 'INP', page: '/catalog', value: 412, previous: 180, release: 'v1.4.2', attribution: { interactionTarget: 'button.filter', interactionType: 'pointer', inputDelay: 40, processingDuration: 290, presentationDelay: 82 } },
          { metric: 'CLS', page: '/product', value: 0.24, attribution: { largestShiftTarget: 'div.banner', loadState: 'complete' } },
        ],
      },
    }),
  );

  const opened: { title: string; body: string; labels: string[] }[] = [];
  const api = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url!.startsWith('/repos/den/shop/issues?')) return res.end(JSON.stringify(opened.map((o, i) => ({ body: o.body, labels: o.labels.map((name) => ({ name })), html_url: `https://github.test/issues/${i + 1}` }))));
      if (req.url!.startsWith('/repos/den/shop/labels/')) return res.end('{}');
      opened.push(JSON.parse(body));
      res.end(JSON.stringify({ html_url: `https://github.test/issues/${opened.length}` }));
    });
  });
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
  const env = { GITHUB_EVENT_PATH: event, GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'den/shop', GITHUB_API_URL: `http://127.0.0.1:${(api.address() as { port: number }).port}` };
  try {
    const run = await stayfast(['alert', dir], env);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /Opened {2}INP on \/catalog went from 180 ms to 412 ms for real users\n {2}https:\/\/github\.test\/issues\/1\nOpened {2}CLS on \/product is 0\.24 for real users/);
    assert.deepEqual(opened[0]!.labels, ['stayfast:investigate', 'stayfast']);
    assert.match(opened[0]!.body, /^Measured on v1\.4\.2, at the 75th percentile\. The slow interactions are clicks and taps on button\.filter\./);
    assert.match(opened[0]!.body, /\*\*Where to start:\*\* Break up the work in the event handlers for button\.filter/);
    assert.match(opened[0]!.body, /<!-- stayfast-issue: field:realUsers:INP:\/catalog:button\.filter -->$/);

    const again = await stayfast(['alert', dir], env);
    assert.match(again.stdout, /Already open {2}INP on \/catalog/);
    assert.equal(opened.length, 2);

    writeFileSync(event, JSON.stringify({ client_payload: { metric: 'FID', page: '/', value: 1 } }));
    const bad = await stayfast(['alert', dir], env);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /"FID" isn't a metric this plugin reads/);
  } finally {
    api.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
