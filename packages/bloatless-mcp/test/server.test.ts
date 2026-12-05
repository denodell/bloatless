import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer, TOOLS } from '../src/server.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, '../../../fixtures/vite-app');

test('initialize agrees a protocol version and lists the tools', async () => {
  const server = createServer();
  const init: any = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'bloatless');
  assert.match(init.result.instructions, /call verify/);
  assert.match(init.result.instructions, /apply: true/);

  const unknownVersion: any = await server.handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(unknownVersion.result.protocolVersion, '2025-06-18');

  const list: any = await server.handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t: any) => t.name), ['analyze', 'why', 'explain', 'fix', 'verify']);
  assert.equal(TOOLS.length, 5);
});

test('notifications get no reply, unknown methods get an error', async () => {
  const server = createServer();
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined);
  const res: any = await server.handle({ jsonrpc: '2.0', id: 9, method: 'nope' });
  assert.equal(res.error.code, -32601);
});

test('tool errors come back as results the agent can read', async () => {
  const server = createServer('/definitely/not/here');
  const res: any = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'analyze', arguments: {} } });
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /No package\.json/);
  const missing: any = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'why', arguments: {} } });
  assert.equal(missing.result.isError, true);
});

test('over stdio: analyze, explain and why on the Vite fixture', { skip: !existsSync(join(fixture, 'node_modules')) && 'fixture not installed' }, async () => {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(here, '../src/cli.ts'), fixture], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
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
    for (let i = 0; i < 1200 && !replies.has(id); i++) await new Promise((r) => setTimeout(r, 100));
    return replies.get(id);
  };

  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'analyze', arguments: {} } });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'explain', arguments: { finding: 'chart.js' } } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'why', arguments: { target: 'chart.js' } } });
  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'fix', arguments: { finding: 'lodash' } } });

  try {
  const analyze = await waitFor(2);
  assert.equal(analyze.result.isError, false);
  assert.match(analyze.result.content[0].text, /chart\.js adds/);
  assert.ok(analyze.result.structuredContent.findings.length >= 4);

  const explain = await waitFor(3);
  assert.match(explain.result.content[0].text, /src\/utils\/chart\.js/);
  assert.match(explain.result.content[0].text, /bloatless verify/);
  assert.deepEqual(explain.result.structuredContent.importers, ['src/utils/chart.js']);

  const why = await waitFor(4);
  assert.match(why.result.content[0].text, /src\/utils\/index\.js/);

  const fix = await waitFor(5);
  assert.equal(fix.result.structuredContent.kind, 'codemod');
  assert.match(fix.result.content[0].text, /\+import \{ capitalize \} from 'lodash-es';/);
  assert.match(fix.result.content[0].text, /apply: true/);

  } finally {
    // Never leave the server running if an assertion fails.
    child.stdin.end();
    const exited = new Promise((r) => child.on('exit', r));
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(timer);
  }
});
