import type { Page } from '../graph.ts';
import { kb, list } from '../format.ts';
import type { Finding } from '../types.ts';

/** Packages a page needs to run at all. Flagging these as "load lazily" would be noise. */
const FRAMEWORK = [
  /^react$/, /^react-dom$/, /^scheduler$/, /^preact$/, /^vue$/, /^@vue\//, /^svelte$/,
  /^solid-js$/, /^@angular\//, /^zone\.js$/, /^lit$/, /^lit-html$/, /^lit-element$/, /^@lit\//,
  /^react-router(-dom)?$/, /^@remix-run\//, /^@tanstack\/react-router$/, /^vue-router$/,
  /^tslib$/, /^@babel\/runtime/, /^regenerator-runtime$/, /^@swc\/helpers$/, /^core-js/,
];

export const MIN_EAGER_BYTES = 8_000;
export const MIN_DEFEATED_BYTES = 1_000;

const isApp = (id: string) => !id.includes('node_modules/');

/**
 * "Loaded on first load": a package app code imports normally, which a page
 * downloads before it can run. The saving is everything that would leave the
 * first download if those imports became lazy, the package's own deps included.
 */
export function eagerPackages(page: Page): Finding[] {
  if (!page.hasGraph) return [];
  const { graph } = page;
  const reach = page.reach();

  const dirs = new Map<string, { name: string; modules: Set<string> }>();
  for (const id of page.shares.keys()) {
    const pkg = graph.modules.get(id)?.package;
    if (!pkg || !reach.has(id)) continue;
    const entry = dirs.get(pkg.dir) ?? { name: pkg.name, modules: new Set() };
    entry.modules.add(id);
    dirs.set(pkg.dir, entry);
  }

  // Packages installed more than once need their version to tell them apart.
  const dirsPerName = new Map<string, Set<string>>();
  for (const m of graph.modules.values()) {
    if (!m.package) continue;
    const set = dirsPerName.get(m.package.name) ?? new Set();
    set.add(m.package.dir);
    dirsPerName.set(m.package.name, set);
  }

  const findings: Finding[] = [];
  for (const [dir, { name, modules }] of dirs) {
    if (FRAMEWORK.some((re) => re.test(name))) continue;
    const importers = new Set<string>();
    for (const id of modules) {
      for (const from of graph.staticIn.get(id) ?? []) {
        if (isApp(from) && reach.has(from)) importers.add(from);
      }
    }
    if (importers.size === 0) continue;

    const inside = (id: string) => id.startsWith(dir + '/');
    const { bytes, modules: dropped } = page.dropIfBlocked((from, to) => inside(to) && !inside(from));
    if (bytes < MIN_EAGER_BYTES) continue;

    const version = [...modules].map((id) => graph.modules.get(id)?.package?.version)[0];
    const shown = (dirsPerName.get(name)?.size ?? 1) > 1 && version ? `${name} ${version}` : name;
    const who = [...importers].sort();
    findings.push({
      kind: 'eager-package',
      key: `eager-package:${dir}`,
      package: name,
      title: `${shown} adds ${kb(bytes)} to the first load`,
      detail: `${list(who)} ${who.length === 1 ? 'imports' : 'import'} it normally, so the page downloads it before it can run.`,
      fix: `If it isn't needed for the first screen, load it with import() where it's used. That takes it, and everything it pulls in, out of the first download.`,
      savings: bytes,
      pages: [page.name],
      hint: `bloatless why ${name}`,
      modules: dropped,
    });
  }
  return findings;
}

/**
 * "Lazy load that isn't": something is loaded with import() in one place but
 * imported normally somewhere else, so it ends up in the first download anyway.
 */
export function defeatedLazyLoads(page: Page): Finding[] {
  if (!page.hasGraph) return [];
  const { graph } = page;
  const reach = page.reach();
  const findings: Finding[] = [];

  for (const [to, lazyImporters] of graph.dynamicIn) {
    if (!reach.has(to) || !page.shares.has(to)) continue;
    const { bytes, modules: dropped } = page.dropIfBlocked((_from, t) => t === to);
    if (bytes < MIN_DEFEATED_BYTES) continue;

    const pkg = graph.modules.get(to)?.package;
    const name = pkg?.name ?? to;
    const normal = (graph.staticIn.get(to) ?? []).filter((f) => reach.has(f)).sort();
    const lazy = [...new Set(lazyImporters)].sort();
    findings.push({
      kind: 'defeated-lazy',
      key: `defeated-lazy:${to}`,
      package: pkg?.name,
      title: `${name} is meant to load lazily, but ships in the first load`,
      detail: `${list(lazy)} ${lazy.length === 1 ? 'loads' : 'load'} it with import(), but ${list(normal)} ${normal.length === 1 ? 'imports' : 'import'} it normally, so the lazy load does nothing.`,
      fix: `Change the normal import in ${list(normal)} to import(), or move the small part it needs into its own module.`,
      savings: bytes,
      pages: [page.name],
      hint: `bloatless why ${pkg ? pkg.name : to}`,
      modules: dropped,
    });
  }
  return findings;
}
