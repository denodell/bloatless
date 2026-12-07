import type { Brand } from './brand.ts';
import type { StayfastConfig } from './config.ts';
import type { Brief, Finding, MeasurementPlugin } from './contract.ts';
import { numberedFindings } from './receipt.ts';
import type { VersionMeasurement } from './versions.ts';

export interface Explanation {
  n: number;
  plugin: string;
  finding: Finding;
  brief: Brief;
}

/** A finding by its number in the list, its id, or words from its title. */
export function findFinding(measurement: VersionMeasurement, plugins: MeasurementPlugin[], target: string) {
  const all = numberedFindings(measurement, plugins);
  const n = Number(target);
  if (Number.isInteger(n) && n > 0) return all.find((f) => f.n === n);
  const t = target.toLowerCase();
  return all.find((f) => f.finding.id === target) ?? all.find((f) => f.finding.title.toLowerCase().includes(t));
}

export async function explainFinding(
  root: string,
  brand: Brand,
  config: StayfastConfig,
  measurement: VersionMeasurement,
  plugins: MeasurementPlugin[],
  target: string,
): Promise<Explanation | undefined> {
  const hit = findFinding(measurement, plugins, target);
  if (!hit) return undefined;
  const fallback: Brief = { title: hit.finding.title, steps: [hit.finding.fix ?? hit.finding.summary], files: [] };
  const brief = hit.plugin.explain
    ? ((await hit.plugin.explain(hit.finding, {
        root,
        version: { role: 'candidate' },
        journeys: config.journeys,
        runs: 1,
        cacheDir: measurement.dirs?.[hit.plugin.id] ?? root,
        status: () => {},
      })) ?? fallback)
    : fallback;
  const steps = [...brief.steps];
  if (!steps.some((s) => s.includes(`${brand.command} verify`))) {
    steps.push(`Run ${brand.command} verify to check the change made things better and the tests, type check and pages still pass.`);
  }
  return { n: hit.n, plugin: hit.plugin.id, finding: hit.finding, brief: { ...brief, steps } };
}

export function formatExplanation(x: Explanation): string {
  const out = [`Finding ${x.n}: ${x.finding.title}`, '', x.finding.summary];
  if (x.brief.detail) out.push('', x.brief.detail);
  if (x.brief.files.length) {
    out.push('', 'Files to change:');
    for (const f of x.brief.files) out.push(`  ${f.path}${f.line ? `:${f.line}` : ''}`);
  }
  out.push('', 'Steps:');
  x.brief.steps.forEach((s, i) => out.push(`  ${i + 1}. ${s}`));
  return out.join('\n');
}
