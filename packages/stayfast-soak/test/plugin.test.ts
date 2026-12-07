import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Journey, MeasureContext } from 'stayfast';
import type { Page } from '@playwright/test';
import type { SoakResult } from 'playwright-soak-test';
import { briefOf, findingOf, leakPerPass, pick, runSteps, slug, soak, valuesOf } from '../src/plugin.ts';

const saved = () => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/leak.json'), 'utf8')) as { result: SoakResult; report: string };
const leak = () => saved().result;
const journey: Journey = { name: 'Open and close the drawer', page: '/', loop: true, steps: [{ action: 'click', selector: '#open' }, { action: 'click', selector: '#close' }] };
const subject = { kind: 'flow' as const, key: journey.name, label: journey.name };

function project(files: string[] = []): string {
  const root = mkdtempSync(join(tmpdir(), 'stayfast-soak-'));
  for (const f of files) {
    mkdirSync(join(root, f, '..'), { recursive: true });
    writeFileSync(join(root, f), '');
  }
  return root;
}

test('only growth that keeps going counts as a leak', () => {
  const r = leak();
  assert.equal(leakPerPass(r, 'nodes'), 21);
  assert.equal(leakPerPass(r, 'listeners'), 1);
  assert.deepEqual(valuesOf(r, subject), [
    { metric: 'nodesPerPass', subject, samples: [21] },
    { metric: 'listenersPerPass', subject, samples: [1] },
  ]);
  r.failures[0]!.trend.shape = 'step';
  r.failures[1]!.trend.shape = 'settled';
  assert.deepEqual(valuesOf(r, subject).map((v) => v.samples[0]), [0, 0], 'a one-off jump or a cache filling up is not a leak');
  assert.equal(leakPerPass({ ...r, failures: [] }, 'nodes'), 0);
});

test('a leak is a finding that names the outermost element and what keeps it alive', () => {
  const f = findingOf(leak(), journey, project())!;
  assert.equal(f.id, 'leak:Open and close the drawer');
  assert.equal(f.title, '"Open and close the drawer" leaks 21 DOM nodes and 1 event listener a pass');
  assert.equal(
    f.summary,
    'Each time "Open and close the drawer" runs, about 21 DOM nodes and 1 event listener stay in memory. Removed <section> elements grew by 35 over 35 passes, kept alive by onResize().',
  );
  assert.equal(f.fix, 'Remove the onResize() listener when the component goes away.');
  assert.deepEqual(f.estimate, { metric: 'nodesPerPass', change: -21 });
  assert.equal(findingOf({ ...leak(), failures: [] }, journey, project()), undefined);
});

test('the fix depends on how the app holds the element, and points at its file when the snapshot has one', () => {
  const root = project(['src/poll.js']);
  const timer = leak();
  timer.failures = timer.failures.filter((f) => f.metric === 'listeners');
  timer.diagnosis!.detached = [{ className: 'Detached <li>', baseline: 0, after: 35, delta: 35, retainerPath: [{ node: 'Window' }, { node: 'a setInterval callback', kind: 'timer' }, { node: '(anonymous)', kind: 'closure', location: { url: 'http://127.0.0.1:4173/src/poll.js', line: 12, column: 3 } }, { node: '<li>' }] }];
  const f = findingOf(timer, journey, root)!;
  assert.equal(f.title, '"Open and close the drawer" leaks 1 event listener a pass');
  assert.equal(f.summary.split('. ')[0], 'Each time "Open and close the drawer" runs, about 1 event listener stays in memory');
  assert.deepEqual(f.estimate, { metric: 'listenersPerPass', change: -1 });
  assert.equal(f.fix, 'Drop the reference (anonymous)() keeps to the element when the component goes away, in src/poll.js:12.');

  timer.diagnosis!.detached[0]!.retainerPath = [{ node: 'Window' }, { node: 'a setInterval callback', kind: 'timer' }, { node: '<li>' }];
  assert.equal(findingOf(timer, journey, root)!.fix, 'Clear a setInterval callback when the component goes away.');

  timer.diagnosis!.detached[0]!.retainerPath = [{ node: 'Window' }, { node: 'Array' }, { node: '<li>' }];
  assert.equal(findingOf(timer, journey, root)!.fix, undefined, 'nothing the app controls in the chain');

  const objects = leak();
  objects.diagnosis = { detached: [], objects: [{ name: 'AuditEntry', delta: 35 }, { name: 'onTick', kind: 'closure', delta: 35 }] };
  assert.match(findingOf(objects, journey, root)!.summary, / AuditEntry objects grew by 35\.$/);
  delete objects.diagnosis;
  assert.equal(findingOf(objects, journey, root)!.summary, 'Each time "Open and close the drawer" runs, about 21 DOM nodes and 1 event listener stay in memory.');
});

test('the brief walks the retainer chains and keeps the full soak report', () => {
  const root = project(['src/drawer.js']);
  const { result, report } = saved();
  result.diagnosis!.detached[1]!.retainerPath[2]!.location = { url: 'http://127.0.0.1:4173/src/drawer.js', line: 7, column: 3 };
  const finding = findingOf(result, journey, root)!;
  const brief = briefOf(result, finding, root, report);
  assert.equal(brief.steps[0], 'Removed <section> elements grew by 35. One is kept alive by Window → EventListener → onResize .panel → <section class="drawer">.');
  assert.match(brief.steps[1]!, /^Removed <p> elements grew by 350\./);
  assert.match(brief.steps.at(-1)!, /^Find where the journey adds a listener, timer, subscription or cache entry/);
  assert.equal(brief.steps.length, 3, 'object counts are left out when removed elements explain the leak');
  assert.deepEqual(brief.files, [{ path: 'src/drawer.js', line: 7 }]);
  assert.deepEqual(brief.check, { journey: journey.name, metric: 'nodesPerPass', subject: journey.name });
  assert.match(brief.detail!, /^Memory leak detected in "Open and close the drawer"\./);

  const objects = { ...result, diagnosis: { detached: [{ className: 'Detached <div>', baseline: 0, after: 3, delta: 3, retainerPath: [] }], objects: [] } };
  assert.deepEqual(briefOf(objects, { ...finding, estimate: undefined }, root).steps[0], 'Removed <div> elements grew by 3.');
  const noDom = { ...result, diagnosis: { detached: [], objects: [{ name: 'onTick', kind: 'closure' as const, delta: 35 }, { name: 'AuditEntry', delta: 35 }] } };
  const brief2 = briefOf(noDom, { ...finding, estimate: undefined }, root);
  assert.deepEqual(brief2.steps.slice(0, 2), ['onTick() objects grew by 35.', 'AuditEntry objects grew by 35.']);
  assert.equal(brief2.check!.metric, 'nodesPerPass');
  assert.equal(brief2.detail, undefined);
});

test('journeys run with Playwright, step by step', async () => {
  const calls: string[] = [];
  const locator = (selector: string) => ({
    click: async () => calls.push(`click ${selector}`),
    hover: async () => calls.push(`hover ${selector}`),
    pressSequentially: async (text: string) => calls.push(`type ${text} into ${selector}`),
    waitFor: async () => calls.push(`wait for ${selector}`),
  });
  const page = {
    locator,
    keyboard: { type: async (t: string) => calls.push(`type ${t}`), press: async (k: string) => calls.push(`press ${k}`) },
    waitForTimeout: async (ms: number) => calls.push(`wait ${ms}`),
  } as unknown as Page;
  await runSteps(page, {
    name: 'All steps',
    page: '/',
    waitFor: '#done',
    steps: [
      { action: 'hover', selector: '#menu' },
      { action: 'type', selector: '#q', text: 'shoes' },
      { action: 'type', text: '!' },
      { action: 'press', key: 'Escape' },
      { action: 'wait', ms: 5 },
      { action: 'click', selector: '#go' },
    ],
  });
  assert.deepEqual(calls, ['hover #menu', 'type shoes into #q', 'type !', 'press Escape', 'wait 5', 'click #go', 'wait for #done']);
});

test('the plugin soaks loop journeys at night, against a budget of no leaks', async () => {
  const plugin = soak();
  assert.equal(plugin.schedule, 'nightly');
  assert.deepEqual(plugin.needs, { build: true, app: 'static', journeys: 'loop' });
  assert.deepEqual(plugin.budgets!.map((b) => b.max), [0, 0]);
  const other: Journey = { name: 'Search', page: '/', steps: [{ action: 'click', selector: '#q' }] };
  assert.deepEqual(pick([journey, other]), [journey]);
  assert.deepEqual(pick([journey, other], ['Search']), [other]);
  assert.equal(slug('Open & close'), 'Open_close');

  const root = project();
  const ctx: MeasureContext = { root, version: { role: 'candidate' }, journeys: [other], runs: 1, cacheDir: join(root, 'cache'), status: () => {} };
  assert.deepEqual((await plugin.measure!(ctx)).notes, ['No journeys to soak. Mark a journey that ends where it started with loop: true.']);

  const finding = findingOf(leak(), journey, root)!;
  assert.equal(await plugin.explain!(finding, ctx), undefined);
  mkdirSync(join(root, 'cache/soak'), { recursive: true });
  writeFileSync(join(root, 'cache/soak/Open_and_close_the_drawer.json'), JSON.stringify(saved()));
  assert.match((await plugin.explain!(finding, ctx))!.detail!, /Memory leak detected/);
});
