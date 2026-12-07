import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowance, compareVersions } from '../src/compare.ts';
import type { MeasurementPlugin, MetricDef } from '../src/contract.ts';
import { decide } from '../src/verify.ts';
import type { VersionMeasurement } from '../src/versions.ts';

const bytes: MetricDef = { id: 'size', name: 'first-load JavaScript', unit: 'bytes', better: 'lower', noise: { floor: 200, maxIncreasePercent: 0.5 } };
const jank: MetricDef = { id: 'onTime', name: 'frames on time', unit: '%', better: 'higher', noise: { floor: 1, maxIncreasePercent: 5 } };

const plugin = (over: Partial<MeasurementPlugin> = {}): MeasurementPlugin => ({ id: 'p', name: 'P', metrics: [bytes], needs: {}, ...over });

const version = (values: Record<string, number | number[]>, findings: string[] = [], metric = 'size'): VersionMeasurement => ({
  results: {
    p: {
      values: Object.entries(values).map(([key, v]) => ({ metric, subject: { kind: 'page', key, label: key }, samples: Array.isArray(v) ? v : [v] })),
      findings: findings.map((id) => ({ id, title: `${id} title`, subject: { kind: 'page', key: '/', label: '/' }, source: 'lab', summary: '' })),
    },
  },
  dirs: {},
});

const passed = { status: 'passed' as const };
const skipped = { status: 'skipped' as const };
const base = { ref: 'HEAD', sha: 'abc1234def' };

test('allowance uses the floor for small values and the percentage for large ones', () => {
  assert.equal(allowance(bytes, 10_000), 200);
  assert.equal(allowance(bytes, 100_000), 500);
  assert.equal(allowance({ ...bytes, noise: 'exact' }, 100_000), 0);
});

test('a change bigger than the noise is worse or better; one inside it is neither', () => {
  const c = compareVersions(version({ '/': 100_000, '/a': 50_000, '/b': 50_000 }), version({ '/': 100_400, '/a': 49_000, '/b': 51_000 }), [plugin()]);
  const by = Object.fromEntries(c.metrics.map((m) => [m.subject.key, m]));
  assert.equal(by['/']!.worse, false);
  assert.equal(by['/a']!.better, true);
  assert.equal(by['/b']!.worse, true);
});

test('a metric where higher is better counts a drop as worse, using the median of its samples', () => {
  const c = compareVersions(version({ '/': [90, 95, 91] }, [], 'onTime'), version({ '/': [80, 20, 81] }, [], 'onTime'), [plugin({ metrics: [jank] })]);
  assert.equal(c.metrics[0]!.before, 91);
  assert.equal(c.metrics[0]!.after, 80);
  assert.equal(c.metrics[0]!.worse, true);
});

test('budgets fail a value that goes over, or grows while already over, but not one that shrinks', () => {
  const budgets = [{ metric: 'size', subject: '/', max: 100_000 }, { metric: 'size', subject: '*', max: 50_000 }];
  const c = compareVersions(
    version({ '/': 90_000, '/over': 60_000, '/shrinks': 60_000, '/new': 1 }),
    version({ '/': 110_000, '/over': 70_000, '/shrinks': 55_000, '/new': 80_000 }),
    [plugin({ budgets })],
  );
  const by = Object.fromEntries(c.metrics.map((m) => [m.subject.key, m]));
  assert.equal(by['/']!.overBudget, true);
  assert.equal(by['/']!.budget, 100_000);
  assert.deepEqual([by['/over']!.overBudget, by['/over']!.wasOver], [true, true]);
  assert.equal(by['/shrinks']!.overBudget, false);
  assert.equal(by['/new']!.overBudget, true);
});

test('findings that disappear are fixed and ones that appear are new', () => {
  const c = compareVersions(version({ '/': 1000 }, ['a', 'b']), version({ '/': 1000 }, ['b', 'c']), [plugin()]);
  assert.deepEqual(c.fixed.map((f) => f.finding.id), ['a']);
  assert.deepEqual(c.added.map((f) => f.finding.id), ['c']);
});

test('the verdict: smaller and passing is ok, worse or failing is not, and says why', () => {
  const p = [plugin()];
  const good = decide(base, compareVersions(version({ '/': 100_000 }), version({ '/': 60_000 }), p), p, passed, skipped);
  assert.equal(good.ok, true);
  assert.equal(good.improved, true);
  assert.equal(good.verdict, 'Smaller, and nothing broke.');

  const failing = decide(base, compareVersions(version({ '/': 100_000 }), version({ '/': 60_000 }), p), p, { status: 'failed' }, { status: 'failed' });
  assert.equal(failing.ok, false);
  assert.equal(failing.verdict, 'Smaller, but the tests failed and the type check failed.');

  const worse = decide(base, compareVersions(version({ '/': 100_000 }), version({ '/': 120_000 }), p), p, passed, passed);
  assert.match(worse.verdict, /^First-load JavaScript on \/ got worse by 20 KB\.$/);

  const same = decide(base, compareVersions(version({ '/': 100_000 }), version({ '/': 100_000 }), p), p, passed, passed);
  assert.equal(same.verdict, 'No measured change, and nothing broke.');
});

test('pages that only exist on one side are listed without failing', () => {
  const p = [plugin()];
  const r = decide(base, compareVersions(version({ '/': 1000, '/old': 500 }), version({ '/': 1000, '/new': 800 }), p), p, passed, passed);
  assert.equal(r.ok, true);
  assert.deepEqual(r.metrics.map((m) => [m.subject.key, m.before, m.after]), [['/', 1000, 1000], ['/new', undefined, 800], ['/old', 500, undefined]]);
});
