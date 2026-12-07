import assert from 'node:assert/strict';
import { test } from 'node:test';
import { STAYFAST } from '../src/brand.ts';
import { formatMarkdown, reasonFrom } from '../src/ci.ts';
import { compareVersions } from '../src/compare.ts';
import type { MeasurementPlugin } from '../src/contract.ts';
import { decide } from '../src/verify.ts';
import type { VersionMeasurement } from '../src/versions.ts';

const plugin: MeasurementPlugin = {
  id: 'p',
  name: 'P',
  metrics: [{ id: 'size', name: 'first-load JavaScript', unit: 'bytes', better: 'lower', noise: { floor: 200, maxIncreasePercent: 0.5 } }],
  needs: {},
  budgets: [{ metric: 'size', subject: '/', max: 100_000 }],
};
const version = (values: Record<string, number>, findings: string[] = []): VersionMeasurement => ({
  results: {
    p: {
      values: Object.entries(values).map(([key, v]) => ({ metric: 'size', subject: { kind: 'page', key, label: key }, samples: [v] })),
      findings: findings.map((id) => ({ id, title: `${id} adds 10 KB to the first load`, subject: { kind: 'page', key: '/', label: '/' }, source: 'lab', summary: '' })),
    },
  },
  dirs: {},
});
const skip = { status: 'skipped' as const };

test('reasonFrom reads a line named after the tool from the pull request description', () => {
  assert.equal(reasonFrom(STAYFAST, 'Adds charts.\n\nStayfast: the dashboard needs it right away\n'), 'the dashboard needs it right away');
  assert.equal(reasonFrom({ ...STAYFAST, name: 'Bloatless' }, 'bloatless:  worth it'), 'worth it');
  assert.equal(reasonFrom(STAYFAST, 'No reason here'), undefined);
});

test('the comment lists only what changed, budgets, and new and fixed findings', () => {
  const result = decide(
    { ref: 'abc', sha: 'abc1234' },
    compareVersions(version({ '/': 90_000, '/same': 5000 }, ['old']), version({ '/': 120_000, '/same': 5000 }, ['new']), [plugin]),
    [plugin],
    skip,
    skip,
  );
  const md = formatMarkdown(STAYFAST, result);
  assert.ok(md.startsWith('<!-- stayfast -->'));
  assert.match(md, /\| first-load JavaScript \| `\/` \| 90 KB \| 120 KB \| \+30 KB \| \*\*over 100 KB\*\* \|/);
  assert.doesNotMatch(md, /`\/same`/);
  assert.match(md, /1 other measurement didn't change/);
  assert.match(md, /went over its 100 KB budget/);
  assert.match(md, /starts with `Stayfast:`/);
  assert.match(md, /\*\*New in this pull request\*\*\n- new adds/);
  assert.match(md, /\*\*Fixed in this pull request\*\*\n- old adds/);
  assert.match(formatMarkdown(STAYFAST, result, 'worth it'), /Allowed by the pull request description: “worth it”/);
});
