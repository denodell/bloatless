import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { MeasureContext } from 'stayfast';
import { briefOf, filesOf, findingsOf, pageLoad, plain, slug, typicalReport, valuesOf } from '../src/plugin.ts';
import type { Report } from '../src/lhr.ts';

const report = (): Report => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/lhr.json'), 'utf8'));
const subject = { kind: 'page' as const, key: '/', label: '/' };

function project(files: string[] = []): string {
  const root = mkdtempSync(join(tmpdir(), 'stayfast-lighthouse-'));
  for (const f of files) {
    mkdirSync(join(root, f, '..'), { recursive: true });
    writeFileSync(join(root, f), '');
  }
  return root;
}

function withLcp(lcp: number): Report {
  const r = report();
  r.audits['largest-contentful-paint']!.numericValue = lcp;
  return r;
}

test('each run is a sample of LCP, CLS and TBT, and the run with the median LCP is the typical one', () => {
  const runs = [withLcp(3900), withLcp(3500), withLcp(4800)];
  const values = valuesOf(runs, subject);
  assert.deepEqual(values.map((v) => v.metric), ['lcp', 'cls', 'tbt']);
  assert.deepEqual(values[0]!.samples, [3900, 3500, 4800]);
  assert.deepEqual(values[2]!.samples, [404, 404, 404]);
  assert.equal(typicalReport(runs), runs[0]);
  const partial = report();
  delete partial.audits['cumulative-layout-shift'];
  assert.deepEqual(valuesOf([partial], subject).map((v) => v.metric), ['lcp', 'tbt'], "a metric Lighthouse couldn't measure is left out");
});

test('failing insights and diagnostics with a saving become findings, and server settings are left out', () => {
  const root = project(['node_modules/chart.js/dist/chart.js']);
  const findings = findingsOf(report(), '/', root);
  assert.deepEqual(findings.map((f) => f.id), ['legacy-javascript-insight:/', 'unused-javascript:/']);
  const unused = findings[1]!;
  assert.equal(unused.title, 'Reduce unused JavaScript on /');
  assert.deepEqual(unused.estimate, { metric: 'lcp', change: -1650 });
  assert.equal(unused.summary, 'It could save 344 KB. Lighthouse estimates fixing it would make the largest contentful paint 1650 ms sooner.');
  assert.equal(unused.fix, 'Reduce unused JavaScript and defer loading scripts until they are required to decrease bytes consumed by network activity. Start with node_modules/chart.js/dist/chart.js.');
  assert.equal(findings[0]!.fix!.endsWith('Start with'), false);

  const several = report();
  several.audits['unused-javascript']!.metricSavings = { LCP: 300, TBT: 120, CLS: 0.08 };
  assert.match(findingsOf(several, '/', root)[1]!.summary, /make the cumulative layout shift 0\.08 lower, largest contentful paint 300 ms sooner and total blocking time 120 ms sooner\.$/);
  assert.deepEqual(findingsOf(several, '/', root)[1]!.estimate, { metric: 'cls', change: -0.08 }, 'the biggest saving for its noise floor leads');

  const quiet = report();
  quiet.audits['unused-javascript']!.details!.overallSavingsBytes = undefined;
  quiet.audits['unused-javascript']!.metricSavings = { TBT: 60 };
  assert.equal(findingsOf(quiet, '/', root)[1]!.summary, 'Lighthouse estimates fixing it would make the total blocking time 60 ms sooner.');
  quiet.audits['unused-javascript']!.score = 0.95;
  quiet.audits['legacy-javascript-insight']!.score = null;
  quiet.categories.performance.auditRefs.push({ id: 'missing-audit', group: 'insights' });
  assert.deepEqual(findingsOf(quiet, '/', root), []);
});

test('the brief lists the scripts with the most to save, the files behind them and the guide', () => {
  const root = project(['node_modules/chart.js/dist/chart.js', 'node_modules/lodash/lodash.js']);
  const r = report();
  const finding = findingsOf(r, '/', root)[1]!;
  const brief = briefOf(r.audits['unused-javascript']!, finding, root);
  assert.equal(brief.steps[0], plain(r.audits['unused-javascript']!.description));
  assert.match(brief.steps[1]!, /^\/assets\/index-o5F7tvT0\.js: 344 KB to save, mostly from node_modules\/chart\.js\/dist\/chart\.js, node_modules\/lodash\/lodash\.js, node_modules\/moment\/dist\/moment\.js\.$/);
  assert.deepEqual(brief.files, [{ path: 'node_modules/chart.js/dist/chart.js' }, { path: 'node_modules/lodash/lodash.js' }]);
  assert.deepEqual(brief.check, { metric: 'lcp', subject: '/' });
  assert.match(brief.detail!, /^Lighthouse's guide: https:\/\/developer\.chrome\.com\//);

  const legacy = briefOf(r.audits['legacy-javascript-insight']!, { ...finding, estimate: undefined }, project(['node_modules/core-js/modules/es.array.at.js']));
  assert.deepEqual(legacy.files, [{ path: 'node_modules/core-js/modules/es.array.at.js', line: 9 }], 'a source map location gives the line');
  assert.equal(legacy.check!.metric, 'lcp');
  assert.match(legacy.steps[1]!, /: 31 KB to save, mostly from node_modules\/core-js\/modules\/es\.array\.at\.js, /);

  const bare = briefOf({ ...r.audits['unused-javascript']!, description: 'Plain words.', details: { type: 'table', items: [{ url: 'http://x/app.js', wastedMs: 120 }, { url: 'http://x/b.js' }, {}] } }, finding, project(['app.js']));
  assert.deepEqual(bare.steps, ['Plain words.', '/app.js: 120 ms to save.', '/b.js.']);
  assert.deepEqual(bare.files, [{ path: 'app.js' }], 'an unbuilt app is served from the project');
  assert.equal(bare.detail, undefined);
});

test('descriptions lose their Markdown, and pages get file names', () => {
  assert.equal(plain('Use `defer` on [scripts](https://a.test). [Learn more about it](https://b.test).'), 'Use defer on scripts.');
  assert.equal(slug('/'), '_');
  assert.equal(slug('/catalog?page=2'), '_catalog_page_2');
  assert.deepEqual(filesOf({ ...report().audits['unused-javascript']!, details: undefined }, project()), []);
});

test('options set the pages, budgets and metrics, and explain needs a saved report', async () => {
  const plugin = pageLoad({ budgets: { lcp: 2500, cls: 0.1 } });
  assert.deepEqual(plugin.metrics.map((m) => m.id), ['lcp', 'cls', 'tbt']);
  assert.deepEqual(plugin.budgets, [
    { metric: 'lcp', subject: '*', max: 2500 },
    { metric: 'cls', subject: '*', max: 0.1 },
  ]);
  assert.equal(pageLoad().budgets, undefined);

  const root = project();
  const ctx: MeasureContext = { root, version: { role: 'candidate' }, journeys: [], runs: 1, cacheDir: join(root, 'cache'), status: () => {} };
  const finding = findingsOf(report(), '/', root)[1]!;
  assert.equal(await plugin.explain!(finding, ctx), undefined);
  mkdirSync(join(root, 'cache/lighthouse'), { recursive: true });
  writeFileSync(join(root, 'cache/lighthouse/_.json'), JSON.stringify(report()));
  assert.equal((await plugin.explain!(finding, ctx))!.title, 'Reduce unused JavaScript on /');
  assert.equal(await plugin.explain!({ ...finding, id: 'gone-audit:/' }, ctx), undefined);
});
