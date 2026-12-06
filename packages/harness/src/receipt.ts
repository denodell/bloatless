import type { Brand } from './brand.ts';
import type { CheckResult } from './checks-run.ts';
import type { MetricChange } from './compare.ts';
import type { Finding, MeasurementPlugin } from './contract.ts';
import { formatDelta, formatValue, median } from './units.ts';
import type { VerifyResult } from './verify.ts';
import type { VersionMeasurement } from './versions.ts';

interface Paint {
  bold(s: string): string;
  dim(s: string): string;
  good(s: string): string;
  bad(s: string): string;
}

function paint(color: boolean): Paint {
  return {
    bold: (s) => (color ? `\x1b[1m${s}\x1b[22m` : s),
    dim: (s) => (color ? `\x1b[2m${s}\x1b[22m` : s),
    good: (s) => (color ? `\x1b[32m${s}\x1b[39m` : s),
    bad: (s) => (color ? `\x1b[31m${s}\x1b[39m` : s),
  };
}

/** Findings from every plugin, numbered in one list, biggest estimated change first within each plugin. */
export function numberedFindings(measurement: VersionMeasurement, plugins: MeasurementPlugin[]): { n: number; plugin: MeasurementPlugin; finding: Finding }[] {
  const out: { n: number; plugin: MeasurementPlugin; finding: Finding }[] = [];
  for (const plugin of plugins) {
    const findings = [...(measurement.results[plugin.id]?.findings ?? [])].sort(
      (a, b) => Math.abs(b.estimate?.change ?? 0) - Math.abs(a.estimate?.change ?? 0),
    );
    for (const finding of findings) out.push({ n: out.length + 1, plugin, finding });
  }
  return out;
}

export function formatCheck(
  brand: Brand,
  measurement: VersionMeasurement,
  plugins: MeasurementPlugin[],
  options: { all?: boolean; color?: boolean } = {},
): string {
  const p = paint(options.color ?? false);
  const out: string[] = [];
  for (const plugin of plugins) {
    const result = measurement.results[plugin.id];
    if (!result) continue;
    out.push(p.bold(plugin.name));
    for (const def of plugin.metrics) {
      const values = result.values.filter((v) => v.metric === def.id);
      if (values.length === 0) continue;
      const width = Math.min(40, Math.max(4, ...values.map((v) => v.subject.label.length)));
      out.push(p.dim(`  ${def.name}`));
      for (const v of values) {
        const budget = plugin.budgets?.find((b) => b.metric === def.id && b.subject === v.subject.key) ?? plugin.budgets?.find((b) => b.metric === def.id && b.subject === '*');
        const value = median(v.samples);
        const over = budget && (def.better === 'lower' ? value > budget.max : value < budget.max);
        const note = budget ? (over ? p.bad(`  over its ${formatValue(budget.max, def.unit)} budget`) : p.dim(`  budget ${formatValue(budget.max, def.unit)}`)) : '';
        out.push(`  ${v.subject.label.padEnd(width)}  ${formatValue(value, def.unit).padStart(8)}${note}`);
      }
    }
    for (const note of result.notes ?? []) out.push(p.dim(`  Note: ${note}`));
    out.push('');
  }

  const findings = numberedFindings(measurement, plugins);
  if (findings.length === 0) {
    out.push(p.good('Nothing to fix.'));
    return out.join('\n');
  }
  const shown = options.all ? findings : findings.slice(0, 3);
  out.push(p.bold('Top findings'));
  for (const { n, plugin, finding } of shown) {
    const est = finding.estimate ? plugin.metrics.find((m) => m.id === finding.estimate!.metric) : undefined;
    const saves = est && finding.estimate ? p.dim(`  ${formatDelta(finding.estimate.change, est.unit)}`) : '';
    out.push(` ${String(n).padStart(2)}  ${finding.title}${saves}`);
    for (const line of wrap(finding.summary, 70)) out.push(`     ${line}`);
    if (finding.fix) for (const [i, line] of wrap(finding.fix, 68).entries()) out.push(`     ${i === 0 ? '-> ' : '   '}${line}`);
  }
  if (!options.all && findings.length > shown.length) out.push('', p.dim(`${findings.length - shown.length} more. Run ${brand.command} --all to see them.`));
  out.push('', p.dim(`Next: ${brand.command} explain 1, or ask your agent to fix finding 1.`));
  return out.join('\n');
}

export function formatVerify(brand: Brand, result: VerifyResult, options: { color?: boolean } = {}): string {
  const p = paint(options.color ?? false);
  const out: string[] = [];
  out.push(p.bold(`${brand.name} verify`) + p.dim(` · against ${result.base.ref} (${result.base.sha.slice(0, 7)})`), '');
  if (result.unchanged) {
    out.push(result.verdict);
    return out.join('\n');
  }

  const groups = new Map<string, MetricChange[]>();
  for (const m of result.metrics) groups.set(`${m.plugin}\n${m.metric.id}`, [...(groups.get(`${m.plugin}\n${m.metric.id}`) ?? []), m]);
  for (const changes of groups.values()) {
    out.push(p.bold(sentenceCase(changes[0]!.metric.name)));
    const width = Math.min(40, Math.max(4, ...changes.map((c) => c.subject.label.length)));
    for (const c of changes) {
      const u = c.metric.unit;
      const before = c.before === undefined ? 'new' : formatValue(c.before, u);
      const after = c.after === undefined ? 'gone' : formatValue(c.after, u);
      const delta = c.before === undefined || c.after === undefined ? '' : formatDelta(c.delta, u);
      const shown = c.better ? p.good(delta) : c.worse ? p.bad(delta) : p.dim(c.delta === 0 ? 'same' : delta);
      const budget =
        c.budget === undefined
          ? ''
          : c.overBudget
            ? p.bad(`  over its ${formatValue(c.budget, u)} budget`)
            : c.wasOver
              ? p.dim(`  over its ${formatValue(c.budget, u)} budget, but no worse than before`)
              : p.dim(`  budget ${formatValue(c.budget, u)}`);
      out.push(`  ${c.subject.label.padEnd(width)}  ${before.padStart(8)} -> ${after.padEnd(8)} ${delta ? shown : ''}${budget}`.trimEnd());
    }
    out.push('');
  }

  if (result.fixed.length) {
    out.push(p.bold('Fixed'));
    for (const f of result.fixed) out.push(p.good(`  ${f.finding.title}`));
    out.push('');
  }
  if (result.added.length) {
    out.push(p.bold('New'));
    for (const f of result.added) out.push(p.bad(`  ${f.finding.title}`));
    out.push('');
  }

  out.push(`Tests   ${describeCheck(result.tests, p)}`);
  out.push(`Types   ${describeCheck(result.types, p)}`);
  const b = result.browser;
  if (b.status === 'skipped') {
    out.push(`Chrome  ${p.dim(`skipped. ${b.note ?? ''}`.trim())}`);
  } else {
    const errors = b.pages.flatMap((pg) => pg.newErrors.map((e) => `${pg.page}: ${e}`));
    out.push(`Chrome  ${errors.length ? p.bad(`${errors.length} new error${errors.length === 1 ? '' : 's'}`) : p.good(`${b.pages.length} page${b.pages.length === 1 ? '' : 's'} loaded with no new errors`)}`);
    for (const e of errors.slice(0, 5)) out.push(p.bad(`        ${e}`));
    for (const i of b.interactions) {
      if (i.error) {
        out.push(`        ${p.bad(`"${i.name}" couldn't run: ${i.error}`)}`);
        continue;
      }
      const timing = `"${i.name}" ${i.afterMs} ms (was ${i.beforeMs} ms, on Fast 3G)`;
      out.push(`        ${i.slower ? p.bad(timing) : p.good(timing)}`);
      if (i.smoothness) {
        const line = `"${i.name}" jank: ${i.smoothness.verdict.replace(/-/g, ' ')}`;
        out.push(`        ${i.smoothness.verdict === 'worse' ? p.bad(line) : p.dim(line)}`);
      }
    }
  }
  for (const [label, check] of [['Tests', result.tests], ['Types', result.types]] as const) {
    if (check.status === 'failed' && check.note) {
      out.push('', p.dim(`${label} output (last lines):`));
      for (const l of check.note.split('\n')) out.push(p.dim(`  ${l}`));
    }
  }
  out.push('', p.bold(result.ok ? p.good(result.verdict) : p.bad(result.verdict)));
  return out.join('\n');
}

function describeCheck(c: CheckResult, p: Paint): string {
  if (c.status === 'skipped') return p.dim(`skipped. ${c.note ?? ''}`.trim());
  const counts =
    c.passed !== undefined ? (c.failed ? `${c.failed} failed, ${c.passed} passed` : `${c.passed} passed`) : c.status === 'passed' ? 'passed' : 'failed';
  const text = `${counts}${c.command ? p.dim(` (${c.command})`) : ''}`;
  return c.status === 'passed' ? p.good(text) : p.bad(text);
}

function sentenceCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines;
}
