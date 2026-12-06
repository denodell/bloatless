import { defeatedLazyLoads, eagerPackages } from './checks/lazy.ts';
import { BuildGraph } from './graph.ts';
import type { Finding, ModuleMap, Report } from './types.ts';
import { VERSION } from './version.ts';

/** Find what's on each page's first load that doesn't need to be, and rank it by savings. */
export function analyze(map: ModuleMap): Report {
  const graph = new BuildGraph(map);
  const pages = map.entries.map((e) => graph.page(e));
  const findings = rank(dedupe(merge(pages.flatMap((p) => [...defeatedLazyLoads(p), ...eagerPackages(p)]))));

  for (const f of findings) delete f.modules;

  return {
    bloatless: VERSION,
    bundler: map.bundler,
    bundlerVersion: map.bundlerVersion,
    pages: pages
      .map((p) => ({ name: p.name, compressedBytes: p.compressedBytes, rawBytes: p.rawBytes }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    findings,
    hasImportGraph: map.hasImportGraph,
    notes: map.notes,
  };
}

/** The same finding on several pages becomes one, with the biggest saving and every page listed. */
function merge(findings: Finding[]): Finding[] {
  const byKey = new Map<string, { best: Finding; pages: Map<string, number> }>();
  for (const f of findings) {
    const cur = byKey.get(f.key);
    if (!cur) {
      byKey.set(f.key, { best: f, pages: new Map(f.pages.map((p) => [p, f.savings])) });
      continue;
    }
    for (const p of f.pages) cur.pages.set(p, Math.max(cur.pages.get(p) ?? 0, f.savings));
    if (f.savings > cur.best.savings) cur.best = f;
  }
  return [...byKey.values()].map(({ best, pages }) => ({
    ...best,
    pages: [...pages.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p),
  }));
}

/** A package that's only on first load because of a broken lazy load is part of that finding. */
function dedupe(findings: Finding[]): Finding[] {
  const covered = new Set(findings.filter((f) => f.kind === 'defeated-lazy').flatMap((f) => f.modules ?? []));
  const defeated = new Set(findings.filter((f) => f.kind === 'defeated-lazy' && f.package).map((f) => f.package));
  return findings.filter(
    (f) => f.kind !== 'eager-package' || !(defeated.has(f.package) || (f.modules ?? []).every((id) => covered.has(id))),
  );
}

/** First-load findings first, biggest saving first. Lazy-only findings after. */
function rank(findings: Finding[]): Finding[] {
  return findings.sort((a, b) => {
    if (Boolean(a.lazyOnly) !== Boolean(b.lazyOnly)) return a.lazyOnly ? 1 : -1;
    return b.savings - a.savings || a.key.localeCompare(b.key);
  });
}
