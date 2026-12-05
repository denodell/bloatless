import { BuildGraph } from './graph.ts';
import { kb } from './format.ts';
import type { ModuleMap } from './types.ts';

export interface WhyResult {
  target: string;
  found: boolean;
  pages: {
    page: string;
    /** Steps from the page's entry to the target. */
    chain: string[];
    /** True when the chain only works through a lazy import(). */
    lazy: boolean;
    /** Compressed bytes of the target on this page's first load. */
    bytes: number;
  }[];
}

/** Match a package name exactly, or a file by the end of its path. */
function matcher(map: ModuleMap, target: string): ((id: string) => boolean) | undefined {
  const byId = new Map(map.modules.map((m) => [m.id, m]));
  const t = target.replace(/^\.\//, '');
  const isPackage = map.modules.some((m) => m.package?.name === t);
  if (isPackage) return (id) => byId.get(id)?.package?.name === t;
  const files = map.modules.filter((m) => m.id === t || m.id.endsWith('/' + t));
  if (files.length === 0) return undefined;
  const ids = new Set(files.map((m) => m.id));
  return (id) => ids.has(id);
}

export function why(map: ModuleMap, target: string): WhyResult {
  const match = matcher(map, target);
  if (!match) return { target, found: false, pages: [] };

  const graph = new BuildGraph(map);
  const pages: WhyResult['pages'] = [];
  for (const entry of map.entries) {
    const page = graph.page(entry);
    if (!page.hasGraph) continue;
    let bytes = 0;
    for (const [id, b] of page.shares) if (match(id)) bytes += b;
    const direct = page.path(match);
    if (direct) {
      pages.push({ page: page.name, chain: shorten(direct.chain, graph), lazy: false, bytes });
      continue;
    }
    const viaLazy = page.path(match, true);
    if (viaLazy) {
      const chain = shorten(viaLazy.chain, graph).map((step, i) => (viaLazy.dynamicAt.has(i) ? `${step} (lazy)` : step));
      pages.push({ page: page.name, chain, lazy: true, bytes });
    }
  }
  return { target, found: true, pages };
}

/**
 * Inside node_modules people think in packages, not files: show each package
 * once, by name, and stop at the first file of the target package.
 */
function shorten(chain: string[], graph: BuildGraph): string[] {
  const out: string[] = [];
  let lastPkg: string | undefined;
  for (const id of chain) {
    const pkg = graph.modules.get(id)?.package;
    if (pkg) {
      if (pkg.dir !== lastPkg) out.push(pkg.name);
      lastPkg = pkg.dir;
    } else {
      out.push(id);
      lastPkg = undefined;
    }
  }
  return out;
}

export function formatWhy(result: WhyResult): string {
  if (!result.found) return `Nothing called "${result.target}" is in the build. Check the spelling, or try a file path.`;
  if (result.pages.length === 0) return `${result.target} is in the build, but no page imports it.`;
  const lines: string[] = [];
  for (const p of result.pages) {
    const how = p.lazy ? 'loads it lazily' : `loads it up front (${kb(p.bytes)})`;
    lines.push(`${p.page} ${how}:`);
    lines.push('  ' + p.chain.join('\n    -> '));
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}
