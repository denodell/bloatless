import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Journey, MeasureContext } from 'stayfast';
import { briefOf, findingOf, jankless, SETUP, sourceFile, valuesOf } from '../src/plugin.ts';
import type { JanklessResult } from '../src/result.ts';

const fixture = (mode: string): JanklessResult => JSON.parse(readFileSync(join(import.meta.dirname, `fixtures/result-${mode}.json`), 'utf8'));
const journey: Journey = { name: 'Render rows', page: '/', steps: [{ action: 'click', selector: '#go' }] };
const subject = { kind: 'interaction' as const, key: 'Render rows', label: 'Render rows' };

function project(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'stayfast-jankless-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test('a result becomes one value per metric, with dropped frames from full mode', () => {
  assert.deepEqual(valuesOf(fixture('quick'), subject), [
    { metric: 'inputToPaint', subject, samples: [208] },
    { metric: 'longFrames', subject, samples: [1] },
  ]);
  assert.deepEqual(
    valuesOf(fixture('full'), subject).map((v) => [v.metric, v.samples[0]]),
    [['inputToPaint', 216], ['longFrames', 1], ['droppedFrames', 85.7]],
  );
  const fast = { ...fixture('quick'), input: { interactions: 0, p95ToPaintMs: null, byTarget: [] }, longFrames: null };
  assert.deepEqual(valuesOf(fast, subject), [{ metric: 'inputToPaint', subject, samples: [0] }], 'nothing slow enough to report is 0 ms');
  assert.deepEqual(valuesOf({ ...fast, input: null }, subject), [], "a measurement Jankless couldn't take is left out");
});

test('a long frame is a finding that names the handler behind it', () => {
  const f = findingOf(fixture('quick'), journey, project())!;
  assert.equal(f.id, 'jank:Render rows');
  assert.equal(f.title, '"Render rows" has a 201 ms long frame');
  assert.equal(
    f.summary,
    'The click on button#go takes 208 ms to paint, over the 200 ms that INP counts as good. Most of the blocking is in the BUTTON#go.onclick handler in /app.js, 150 ms per run past the 50 ms frame budget.',
  );
  assert.equal(f.fix, undefined, 'no fix to suggest without a source file');

  const root = project({ 'app.js': '' });
  assert.equal(findingOf(fixture('quick'), journey, root)!.fix, 'Break up the work in the BUTTON#go.onclick handler (app.js), or move what can wait until after the next paint.');

  const many = fixture('full');
  many.longFrames!.count = 3;
  many.longFrames!.topScripts = [];
  assert.equal(findingOf(many, journey, root)!.title, '"Render rows" has 3 long frames, the longest 204 ms');
  assert.equal(findingOf(many, journey, root)!.fix, 'Break up the work in renderRows (app.js:1), or move what can wait until after the next paint.', 'the CPU profile names the function');
});

test('a slow paint with no long frame is a finding too, and a fast journey is not', () => {
  const slow = fixture('quick');
  slow.longFrames = { count: 0, totalBlockingMs: 0, worstMs: null, topScripts: [] };
  assert.equal(findingOf(slow, journey, project())!.title, '"Render rows" takes 208 ms to paint');

  slow.input!.p95ToPaintMs = 120;
  slow.input!.byTarget = [];
  assert.equal(findingOf(slow, journey, project()), undefined);
  slow.input!.p95ToPaintMs = 240;
  assert.equal(findingOf(slow, journey, project())!.summary, 'Measured in Chrome with the CPU slowed 4x.');
});

test('the brief lists the scripts, the hot functions and the files to change', () => {
  const root = project({ 'app.js': '' });
  const result = fixture('full');
  const finding = findingOf(result, journey, root)!;
  const brief = briefOf(result, finding, root, '"Render rows": measured.\n  long frames 1\n');
  assert.equal(brief.title, finding.title);
  assert.deepEqual(brief.steps, [
    'Open app.js and find the BUTTON#go.onclick handler, which ran 181 ms during the click on button#go, 153 ms of it past the 50 ms frame budget.',
    'renderRows in app.js:1 spent 93 ms of its own time on the CPU, 176 ms with what it calls.',
    'now spent 82 ms of its own time on the CPU, 82 ms with what it calls.',
    "Do less before the next paint after the click on button#go: render only what's on screen, avoid repeating work, or yield to the browser between chunks with scheduler.yield() so it can paint.",
  ]);
  assert.deepEqual(brief.files, [{ path: 'app.js' }]);
  assert.deepEqual(brief.check, { journey: 'Render rows', metric: 'inputToPaint', subject: 'Render rows' });
  assert.equal(brief.detail, 'long frames 1');

  const bare = briefOf({ ...result, longFrames: null, profile: null, input: null }, finding, project());
  assert.deepEqual(bare.steps, ["Do less before the next paint: render only what's on screen, avoid repeating work, or yield to the browser between chunks with scheduler.yield() so it can paint."]);
  assert.equal(bare.detail, undefined);
});

test('source map paths become project files when the file is there', () => {
  const root = project({ 'src/list.ts': '', 'app.js': '' });
  assert.equal(sourceFile('webpack://app/./src/list.ts', root), 'src/list.ts');
  assert.equal(sourceFile('../src/list.ts?v=2', root), 'src/list.ts');
  assert.equal(sourceFile('/src/list.ts', root), 'src/list.ts');
  assert.equal(sourceFile('http://127.0.0.1:4173/app.js', root), 'app.js', 'an unbuilt app is served from the project');
  assert.equal(sourceFile('http://127.0.0.1:4173/assets/index-abc.js', root), undefined, 'a built file is not a source file');
  assert.equal(sourceFile('', root), undefined);
});

/** A project with stand-ins for Jankless and its Chrome adapter installed, so measure runs without Chrome. */
function withFakeJankless(results: Record<string, JanklessResult | 'throw'>): string {
  const root = project({
    'node_modules/jankless/package.json': JSON.stringify({ name: 'jankless', exports: { './adhoc': { import: './adhoc.mjs' } } }),
    'node_modules/jankless/adhoc.mjs': `import { mkdirSync, writeFileSync } from 'node:fs';
const results = ${JSON.stringify(results)};
export async function measureAdhoc(request, hooks) {
  globalThis.janklessCalls = [...(globalThis.janklessCalls ?? []), { request, adapter: hooks.adapter }];
  const result = results[request.label];
  if (result === 'throw') throw new Error('Timed out waiting for #missing\\nat line 2');
  mkdirSync(request.dir + '/results', { recursive: true });
  const resultFile = request.dir + '/results/' + request.label.replace(/\\W+/g, '-') + '.json';
  writeFileSync(resultFile, JSON.stringify(result));
  return { result, text: '"' + request.label + '": measured.\\n  long frames ' + (result.longFrames?.count ?? 0), resultFile };
}`,
    'node_modules/chrome-jankless/package.json': JSON.stringify({ name: 'chrome-jankless', exports: { '.': './index.mjs' } }),
    'node_modules/chrome-jankless/index.mjs': 'export const chromeAdapter = (options) => ({ name: "chrome-jankless", options });',
  });
  return root;
}

function context(root: string, journeys: Journey[]): MeasureContext & { messages: string[] } {
  const messages: string[] = [];
  return { root, version: { role: 'candidate' }, url: 'http://127.0.0.1:4173', journeys, runs: 5, cacheDir: join(root, 'cache'), status: (m) => messages.push(m), messages };
}

test('measure runs each journey through Jankless and explain reads the saved result', async () => {
  const fast = { ...fixture('quick'), input: { interactions: 0, p95ToPaintMs: null, byTarget: [] }, longFrames: { count: 0, totalBlockingMs: 0, worstMs: null, topScripts: [] } };
  const root = withFakeJankless({ 'Render rows': fixture('quick'), Search: fast, Broken: 'throw' });
  const plugin = jankless({ mode: 'full', runs: 3, cpuThrottling: 6, budgets: [{ metric: 'longFrames', subject: '*', max: 0 }] });
  assert.deepEqual(plugin.metrics.map((m) => m.id), ['inputToPaint', 'longFrames', 'droppedFrames']);
  assert.doesNotThrow(() => plugin.preflight!(root));

  const ctx = context(root, [journey, { name: 'Search', page: '/search?q=a', steps: [{ action: 'type', selector: '#q', text: 'shoes' }] }, { ...journey, name: 'Broken' }]);
  const m = await plugin.measure!(ctx);
  const calls = (globalThis as any).janklessCalls;
  assert.deepEqual(calls[1].request, { url: 'http://127.0.0.1:4173/search?q=a', steps: [{ action: 'type', selector: '#q', text: 'shoes' }], label: 'Search', baseline: 'off', runs: 3, dir: join(root, 'cache/jankless'), mode: 'full', cpuThrottling: 6 });
  assert.equal(calls[0].adapter.name, 'chrome-jankless');
  assert.deepEqual(ctx.messages, ['Measuring "Render rows" with Jankless', 'Measuring "Search" with Jankless', 'Measuring "Broken" with Jankless']);
  assert.deepEqual(m.values.map((v) => `${v.subject.key} ${v.metric} ${v.samples[0]}`), ['Render rows inputToPaint 208', 'Render rows longFrames 1', 'Search inputToPaint 0', 'Search longFrames 0']);
  assert.deepEqual(m.findings.map((f) => f.id), ['jank:Render rows']);
  assert.deepEqual(m.notes, ['Jankless couldn\'t measure "Broken": Timed out waiting for #missing']);
  assert.equal(m.artifacts!.length, 2);

  const brief = await plugin.explain!(m.findings[0]!, ctx);
  assert.equal(brief!.detail, 'long frames 1');
  assert.equal(await plugin.explain!({ ...m.findings[0]!, subject: { ...subject, key: 'Nope' } }, ctx), undefined);
  assert.equal(await plugin.explain!(m.findings[0]!, { ...ctx, cacheDir: join(root, 'elsewhere') }), undefined);

  const quick = jankless();
  assert.deepEqual(quick.metrics.map((m) => m.id), ['inputToPaint', 'longFrames']);
  assert.deepEqual((await quick.measure!(context(root, []))).notes, ['No journeys to measure. Add journeys to the config, and Jankless measures each one.']);
  (globalThis as any).janklessCalls = [];
  await quick.measure!(context(root, [journey]));
  assert.deepEqual(Object.keys((globalThis as any).janklessCalls[0].request), ['url', 'steps', 'label', 'baseline', 'runs', 'dir'], 'options left unset are Jankless defaults');
});

test('without Jankless installed, the plugin says how to install it', async () => {
  const root = project({ 'package.json': '{}' });
  assert.throws(() => jankless().preflight!(root), { message: SETUP });
  await assert.rejects(jankless().measure!(context(root, [journey])), { message: SETUP });
});
