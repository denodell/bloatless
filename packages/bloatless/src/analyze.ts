import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defeatedLazyLoads, eagerPackages } from './checks/lazy.ts';
import { duplicatePackages, packageFindings } from './checks/packages.ts';
import { devBuilds, inlineAssets, locales, polyfills, sideEffects } from './checks/extra.ts';
import { BuildGraph } from './graph.ts';
import type { Finding, ModuleMap, Report } from './types.ts';
import { VERSION } from './version.ts';

export interface AnalyzeOptions {
  packageManager?: string;
  directDeps?: Set<string>;
}

export function directDepsOf(root: string): Set<string> {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    return new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
  } catch {
    return new Set();
  }
}

/** Run every check on a module map and rank what comes out. */
export function analyze(map: ModuleMap, options: AnalyzeOptions = {}): Report {
  const graph = new BuildGraph(map);
  const pages = map.entries.map((e) => graph.page(e));

  const perPage = pages.flatMap((p) => [...defeatedLazyLoads(p), ...eagerPackages(p)]);
  const extras = merge(pages.flatMap((p) => [...polyfills(p), ...locales(p), ...devBuilds(p), ...sideEffects(p), ...inlineAssets(p)]));
  const ctx = {
    graph,
    pages,
    directDeps: options.directDeps ?? directDepsOf(map.root),
    packageManager: options.packageManager ?? 'npm',
  };
  const findings = rank(
    [...dedupe(merge(perPage), [...packageFindings(ctx), ...duplicatePackages(ctx)]), ...extras],
  );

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

/**
 * One problem, one finding. A broken lazy load explains why its package is on
 * first load, so it wins over the general "loaded on first load" finding.
 */
function dedupe(lazy: Finding[], packages: Finding[]): Finding[] {
  // A package that's only on first load because of a broken lazy load is part of that finding.
  const coveredByDefeated = new Set(lazy.filter((f) => f.kind === 'defeated-lazy').flatMap((f) => f.modules ?? []));
  lazy = lazy.filter(
    (f) => f.kind !== 'eager-package' || !(f.modules ?? []).every((id) => coveredByDefeated.has(id)),
  );
  const defeated = new Set(lazy.filter((f) => f.kind === 'defeated-lazy' && f.package).map((f) => f.package));
  const eager = new Map(lazy.filter((f) => f.kind === 'eager-package').map((f) => [f.package, f]));

  // A package with a lighter option gets one finding that offers both fixes.
  const merged = packages.map((p) => {
    const e = p.kind !== 'duplicate' ? eager.get(p.package) : undefined;
    if (!e || defeated.has(p.package)) return p;
    eager.delete(p.package);
    return {
      ...p,
      savings: Math.max(p.savings, e.savings),
      pages: p.pages.length ? p.pages : e.pages,
      lazyOnly: false,
      fix: `${p.fix} Or, if it isn't needed for the first screen, load it with import() where it's used.`,
      hint: e.hint,
    };
  });
  const rest = lazy.filter(
    (f) => f.kind !== 'eager-package' || (eager.has(f.package) && !defeated.has(f.package)),
  );
  return [...rest, ...merged];
}

/** First-load findings first, biggest saving first. Lazy-only findings after. */
function rank(findings: Finding[]): Finding[] {
  return findings.sort((a, b) => {
    if (Boolean(a.lazyOnly) !== Boolean(b.lazyOnly)) return a.lazyOnly ? 1 : -1;
    return b.savings - a.savings || a.key.localeCompare(b.key);
  });
}
