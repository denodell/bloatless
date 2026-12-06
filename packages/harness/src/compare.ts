import type { Budget, Finding, MeasurementPlugin, MetricDef, Subject } from './contract.ts';
import { median } from './units.ts';
import type { VersionMeasurement } from './versions.ts';

export interface MetricChange {
  plugin: string;
  metric: MetricDef;
  subject: Subject;
  before?: number;
  after?: number;
  /** after − before, in the metric's unit. */
  delta: number;
  /** Got worse by more than the metric's noise allows. */
  worse: boolean;
  /** Got better by more than the metric's noise allows. */
  better: boolean;
  budget?: number;
  /** This change took it over budget, or it grew while already over. */
  overBudget: boolean;
  /** Over budget before the change too. */
  wasOver: boolean;
}

export interface FindingChange {
  plugin: string;
  finding: Finding;
}

export interface Comparison {
  metrics: MetricChange[];
  fixed: FindingChange[];
  added: FindingChange[];
}

/** The largest change that still counts as noise, for a value of this size. */
export function allowance(metric: MetricDef, before: number): number {
  if (metric.noise === 'exact') return 0;
  return Math.max(metric.noise.floor, Math.abs(before) * (metric.noise.maxIncreasePercent / 100));
}

export function budgetFor(budgets: Budget[] | undefined, metric: string, subject: string): number | undefined {
  const forMetric = (budgets ?? []).filter((b) => b.metric === metric);
  return (forMetric.find((b) => b.subject === subject) ?? forMetric.find((b) => b.subject === '*'))?.max;
}

/** Compare two versions, plugin by plugin. Kept apart from the builds so it can be unit tested. */
export function compareVersions(before: VersionMeasurement, after: VersionMeasurement, plugins: MeasurementPlugin[]): Comparison {
  const metrics: MetricChange[] = [];
  const fixed: FindingChange[] = [];
  const added: FindingChange[] = [];

  for (const plugin of plugins) {
    const b = before.results[plugin.id];
    const a = after.results[plugin.id];
    if (!b && !a) continue;
    for (const def of plugin.metrics) {
      const valuesOf = (m: typeof b) => {
        const out = new Map<string, { subject: Subject; value: number }>();
        for (const v of m?.values ?? []) if (v.metric === def.id && v.samples.length) out.set(v.subject.key, { subject: v.subject, value: median(v.samples) });
        return out;
      };
      const bv = valuesOf(b);
      const av = valuesOf(a);
      const keys = [...new Set([...bv.keys(), ...av.keys()])].sort();
      for (const key of keys) {
        const subject = (av.get(key) ?? bv.get(key))!.subject;
        const before = bv.get(key)?.value;
        const after = av.get(key)?.value;
        const delta = (after ?? 0) - (before ?? 0);
        const bad = def.better === 'lower' ? delta : -delta;
        const room = before === undefined ? 0 : allowance(def, before);
        const worse = before !== undefined && after !== undefined && bad > room;
        const better = before !== undefined && after !== undefined && -bad > room;
        const budget = budgetFor(plugin.budgets, def.id, key);
        const over = (v: number | undefined) => budget !== undefined && v !== undefined && (def.better === 'lower' ? v > budget : v < budget);
        const wasOver = over(before);
        const overBudget = over(after) && (!wasOver || worse);
        metrics.push({
          plugin: plugin.id,
          metric: def,
          subject,
          ...(before !== undefined ? { before } : {}),
          ...(after !== undefined ? { after } : {}),
          delta,
          worse,
          better,
          ...(budget !== undefined ? { budget } : {}),
          overBudget,
          wasOver,
        });
      }
    }
    const ids = (m: typeof b) => new Map((m?.findings ?? []).map((f) => [f.id, f]));
    const bf = ids(b);
    const af = ids(a);
    for (const [id, f] of bf) if (!af.has(id)) fixed.push({ plugin: plugin.id, finding: f });
    for (const [id, f] of af) if (!bf.has(id)) added.push({ plugin: plugin.id, finding: f });
  }
  return { metrics, fixed, added };
}
