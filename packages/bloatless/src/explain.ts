import type { Finding, ModuleMap, Report } from './types.ts';
import { why, type WhyResult } from './why.ts';

export interface Explanation {
  number: number;
  finding: Finding;
  /** Import chains that bring the package or file into each page, when the map has an import graph. */
  chains?: WhyResult;
  /** Files in the app that import the package or file directly. These are usually where the change goes. */
  importers: string[];
  /** What to do, in order, ending with verify. */
  steps: string[];
}

/** Find a finding by its number in the report (1-based), its key, or its package name. */
export function findFinding(report: Report, ref: string | number): { finding: Finding; number: number } | undefined {
  const asNumber = typeof ref === 'number' ? ref : /^\d+$/.test(ref) ? Number(ref) : undefined;
  if (asNumber !== undefined) {
    const f = report.findings[asNumber - 1];
    return f ? { finding: f, number: asNumber } : undefined;
  }
  const i = report.findings.findIndex((f) => f.key === ref || f.package === ref);
  return i === -1 ? undefined : { finding: report.findings[i]!, number: i + 1 };
}

/** Everything an agent or a person needs to fix one finding. */
export function explain(map: ModuleMap, report: Report, ref: string | number): Explanation | undefined {
  const found = findFinding(report, ref);
  if (!found) return undefined;
  const { finding, number } = found;

  const target = targetOf(finding);
  const chains = map.hasImportGraph && target ? why(map, target) : undefined;
  const importers = target ? directImporters(map, finding) : [];
  const files = importers.length ? importers.join(', ') : 'the files that import it';

  let steps: string[];
  switch (finding.kind) {
    case 'eager-package': {
      steps = [
        `Open ${files} and work out when the code that uses ${finding.package} first runs.`,
        'If it only runs after a user interaction or on another route, replace the static import with import() at that point.',
      ];
      const barrel = chains?.pages.flatMap((p) => p.chain.slice(1)).find((step) => /(^|\/)index\.[mc]?[jt]sx?$/.test(step));
      if (barrel) {
        steps.push(
          `The import chain goes through ${barrel}. If that's a barrel file that re-exports ${importers[0] ?? 'it'}, import what you need from the specific module instead, so the barrel stops pulling ${finding.package} into pages that don't use it.`,
        );
      }
      break;
    }
    case 'defeated-lazy':
      steps = [
        `Find the normal import of ${target} in ${files}.`,
        'Change it to import() where the code is used, or move the small part it needs into its own module so the rest can stay lazy.',
      ];
      break;
    case 'replaceable':
    case 'commonjs':
      steps = [
        `${finding.fix.split(' Or, if')[0]}`,
        `Update each place that imports ${finding.package}: ${files}.`,
        `If nothing imports ${finding.package} any more, remove it from package.json and reinstall.`,
      ];
      break;
    case 'duplicate':
      steps = [
        `Run "${finding.hint}" to see which packages depend on each version.`,
        finding.fix,
        `Reinstall, then check that only one copy of ${finding.package} is left.`,
      ];
      break;
    default:
      steps = [finding.fix];
  }
  steps.push('Run bloatless verify to confirm the page got smaller and the tests and type check still pass.');

  return { number, finding, chains, importers, steps };
}

function targetOf(f: Finding): string | undefined {
  if (f.kind === 'defeated-lazy') return f.key.slice('defeated-lazy:'.length);
  return f.package;
}

/** App files (not packages) that import the finding's package or file. */
function directImporters(map: ModuleMap, f: Finding): string[] {
  const byId = new Map(map.modules.map((m) => [m.id, m]));
  const matches =
    f.kind === 'defeated-lazy'
      ? (id: string) => id === f.key.slice('defeated-lazy:'.length)
      : (id: string) => byId.get(id)?.package?.name === f.package;
  const out = new Set<string>();
  for (const e of map.imports) {
    if (!matches(e.to) || matches(e.from) || e.from.includes('node_modules/')) continue;
    if (f.kind === 'defeated-lazy' && e.dynamic) continue;
    out.add(e.from);
  }
  return [...out].sort();
}

export function formatExplanation(x: Explanation): string {
  const lines = [`Finding ${x.number}: ${x.finding.title}`, '', x.finding.detail, ''];
  if (x.chains?.pages.length) {
    lines.push('How it gets in:');
    for (const p of x.chains.pages) lines.push(`  ${p.page}: ${p.chain.join(' -> ')}`);
    lines.push('');
  }
  lines.push('Steps:');
  x.steps.forEach((s, i) => lines.push(`  ${i + 1}. ${s}`));
  if (x.finding.url) lines.push('', `More: ${x.finding.url}`);
  return lines.join('\n');
}
