import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '../src/cli.ts');
const mcp = join(here, '../src/mcp-cli.ts');
const fixture = join(here, '../../../fixtures/vite-app');
const installed = existsSync(join(fixture, 'node_modules'));

const run = (...args: string[]) =>
  spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args], { encoding: 'utf8', timeout: 180_000 });

test('check, why and explain on the Vite fixture, through Sonda', { skip: !installed && 'run npm install in fixtures/vite-app' }, () => {
  const res = run('--json', '--no-cache', fixture);
  assert.equal(res.status, 0, res.stderr);
  const measured = JSON.parse(res.stdout);
  const bundle = measured.results.bundle;
  const page = bundle.values.find((v: any) => v.subject.key === '/');
  assert.equal(page.metric, 'firstLoad');
  assert.ok(page.samples[0] > 100_000, `first load ${page.samples[0]}`);
  const ids: string[] = bundle.findings.map((f: any) => f.id);
  assert.ok(ids.includes('eager-package:node_modules/chart.js'), ids.join(', '));
  assert.ok(ids.some((id) => id.startsWith('defeated-lazy:')), ids.join(', '));
  const chart = bundle.findings.find((f: any) => f.id === 'eager-package:node_modules/chart.js');
  assert.ok(chart.estimate.change < -40_000, `chart.js estimate ${chart.estimate.change}`);

  const text = run(fixture);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /First-load JavaScript|first-load JavaScript/);
  assert.match(text.stdout, /chart\.js adds \d+ KB to the first load/);
  assert.match(text.stdout, /Next: bloatless explain 1/);

  const why = run('why', 'chart.js', fixture);
  assert.equal(why.status, 0, why.stderr);
  assert.match(why.stdout, /src\/utils\/index\.js\n\s+-> src\/utils\/chart\.js\n\s+-> chart\.js/);

  const explain = run('explain', '1', fixture);
  assert.equal(explain.status, 0, explain.stderr);
  assert.match(explain.stdout, /Files to change:\n\s+src\/utils\/chart\.js/);
  assert.match(explain.stdout, /Run bloatless verify/);
});

test('over stdio: the MCP server checks, explains and answers why on the Vite fixture', { skip: !installed && 'fixture not installed' }, async () => {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', mcp, fixture], { stdio: ['pipe', 'pipe', 'pipe'] });
  const replies = new Map<number, any>();
  let buffer = '';
  child.stdout.on('data', (d) => {
    buffer += d;
    let nl: number;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const msg = JSON.parse(line); // every stdout line must be valid JSON-RPC
      replies.set(msg.id, msg);
    }
  });
  const send = (msg: object) => child.stdin.write(JSON.stringify(msg) + '\n');
  const waitFor = async (id: number) => {
    for (let i = 0; i < 1800 && !replies.has(id); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(replies.has(id), `no reply to ${id}`);
    return replies.get(id);
  };
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    assert.equal((await waitFor(1)).result.serverInfo.name, 'bloatless');
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual((await waitFor(2)).result.tools.map((t: any) => t.name), ['check', 'explain', 'verify', 'review', 'why']);
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'check', arguments: {} } });
    const check = await waitFor(3);
    assert.equal(check.result.isError, false, check.result.content[0].text);
    assert.ok(check.result.structuredContent.findings.some((f: any) => f.id === 'eager-package:node_modules/chart.js'));
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'explain', arguments: { finding: 'chart.js' } } });
    assert.match((await waitFor(4)).result.content[0].text, /src\/utils\/chart\.js/);
    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'why', arguments: { target: 'chart.js' } } });
    assert.match((await waitFor(5)).result.content[0].text, /-> chart\.js/);
  } finally {
    child.kill();
  }
});
