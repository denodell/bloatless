import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { STAYFAST } from '../src/brand.ts';
import { serve } from '../src/browser.ts';
import { createServer, toolsFor } from '../src/mcp.ts';
import type { Runtime } from '../src/runtime.ts';

const runtime: Runtime = {
  brand: STAYFAST,
  tagline: 'Compare two versions.',
  preset: () => ({ plugins: [{ id: 'p', name: 'P', metrics: [], needs: {} }] }),
  commands: [{ name: 'why', usage: 'why <x>', title: 'Why', description: 'Why it is there.', target: { name: 'thing', description: 'A thing.', example: 'x' }, run: async ({ target }) => ({ text: `because ${target}` }) }],
};

test('initialize agrees a protocol version, and the tools include review and preset commands', async () => {
  const server = createServer(runtime);
  const init: any = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'stayfast');
  assert.match(init.result.instructions, /call review/);
  const old: any = await server.handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(old.result.protocolVersion, '2025-06-18');
  const list: any = await server.handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t: any) => t.name), ['check', 'explain', 'verify', 'review', 'why']);
  assert.deepEqual(toolsFor(runtime).at(-1)!.inputSchema.required, ['target']);
});

test('notifications get no reply, unknown methods get an error, and tool errors come back as results', async () => {
  const server = createServer(runtime, '/definitely/not/here');
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined);
  const nope: any = await server.handle({ jsonrpc: '2.0', id: 9, method: 'nope' });
  assert.equal(nope.error.code, -32601);
  const res: any = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'check', arguments: {} } });
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /No package\.json/);
});

test('a preset command runs as a tool and checks its argument', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stayfast-mcp-'));
  writeFileSync(join(dir, 'package.json'), '{"name":"app"}');
  const server = createServer(runtime, dir);
  const missing: any = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'why', arguments: {} } });
  assert.equal(missing.result.isError, true);
  const ok: any = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'why', arguments: { target: 'it' } } });
  assert.equal(ok.result.content[0].text, 'because it');
});

test('serve returns files, falls back to index.html for routes, and 404s missing assets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stayfast-serve-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), '<h1>home</h1>');
  writeFileSync(join(dir, 'assets', 'a.js'), 'console.log(1)');
  const site = await serve(dir);
  try {
    const get = async (p: string) => {
      const r = await fetch(site.url + p);
      return { status: r.status, type: r.headers.get('content-type'), body: await r.text() };
    };
    assert.deepEqual(await get('/'), { status: 200, type: 'text/html; charset=utf-8', body: '<h1>home</h1>' });
    assert.equal((await get('/assets/a.js')).type, 'text/javascript');
    assert.equal((await get('/settings/profile')).body, '<h1>home</h1>');
    assert.equal((await get('/assets/gone.js')).status, 404);
  } finally {
    await site.close();
  }
  void httpServer;
});
