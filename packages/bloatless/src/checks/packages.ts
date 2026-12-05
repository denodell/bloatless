import type { BuildGraph, Page } from '../graph.ts';
import { compressedShares } from '../graph.ts';
import { kb } from '../format.ts';
import type { Finding, PackageRef } from '../types.ts';
import { replacementFor } from './replacements.ts';
import { isPolyfill } from './extra.ts';

export const MIN_PACKAGE_BYTES = 1_000;
export const MIN_COMMONJS_BYTES = 5_000;

export interface PackageContext {
  graph: BuildGraph;
  pages: Page[];
  /** Names in the project's own package.json. Advice about other packages isn't actionable. */
  directDeps: Set<string>;
  packageManager: string;
}

interface PackageUse {
  pkg: PackageRef;
  /** Compressed bytes on each page's first load. */
  byPage: Map<string, number>;
  lazyBytes: number;
  importedByApp: boolean;
}

function packageUse(ctx: PackageContext): Map<string, PackageUse> {
  const uses = new Map<string, PackageUse>();
  const get = (pkg: PackageRef) => {
    let u = uses.get(pkg.dir);
    if (!u) {
      u = { pkg, byPage: new Map(), lazyBytes: 0, importedByApp: false };
      uses.set(pkg.dir, u);
    }
    return u;
  };
  for (const page of ctx.pages) {
    for (const [id, bytes] of page.shares) {
      const pkg = ctx.graph.modules.get(id)?.package;
      if (!pkg) continue;
      const u = get(pkg);
      u.byPage.set(page.name, (u.byPage.get(page.name) ?? 0) + bytes);
    }
  }
  for (const [id, bytes] of compressedShares(ctx.graph.lazyChunks())) {
    const pkg = ctx.graph.modules.get(id)?.package;
    if (pkg) get(pkg).lazyBytes += bytes;
  }
  for (const e of ctx.graph.map.imports) {
    if (e.from.includes('node_modules/')) continue;
    const pkg = ctx.graph.modules.get(e.to)?.package;
    if (pkg) get(pkg).importedByApp = true;
  }
  return uses;
}

/** Biggest first-load figure and the pages in order, or the lazy figure if no page loads it up front. */
function weigh(u: PackageUse): { savings: number; pages: string[]; lazyOnly: boolean } {
  const pages = [...u.byPage.entries()].filter(([, b]) => b > 0).sort((a, b) => b[1] - a[1]);
  if (pages.length > 0) return { savings: pages[0]![1], pages: pages.map(([p]) => p), lazyOnly: false };
  return { savings: u.lazyBytes, pages: [], lazyOnly: true };
}

function isActionable(u: PackageUse, ctx: PackageContext): boolean {
  return ctx.directDeps.has(u.pkg.name) || (ctx.graph.map.hasImportGraph && u.importedByApp);
}

/** Heavy packages with lighter options, and CommonJS packages that ship whole. */
export function packageFindings(ctx: PackageContext): Finding[] {
  const findings: Finding[] = [];
  const seenNames = new Set<string>();
  for (const u of packageUse(ctx).values()) {
    if (!isActionable(u, ctx) || seenNames.has(u.pkg.name) || isPolyfill(u.pkg.name)) continue;
    const { savings, pages, lazyOnly } = weigh(u);
    const name = u.pkg.name;
    const advice = replacementFor(name);
    const where = lazyOnly ? ' (in lazily loaded code)' : '';

    if (u.pkg.commonjsOnly && savings >= MIN_COMMONJS_BYTES) {
      seenNames.add(name);
      const esm = ESM_BUILDS[name];
      const fixParts = [
        esm
          ? `Switch to ${esm}, or import single functions (for example ${name}/debounce).`
          : 'Look for an ES module version, or a lighter package that covers the parts you use.',
      ];
      if (advice) fixParts.push(`e18e suggests ${advice.options}.`);
      findings.push({
        kind: 'commonjs',
        key: `commonjs:${u.pkg.dir}`,
        package: name,
        title: `${name} can't be trimmed, so all ${kb(savings)} of it ships${where}`,
        detail: `It's only published as CommonJS, so the bundler has to include the whole package even if you use one function.`,
        fix: fixParts.join(' '),
        savings,
        pages,
        lazyOnly,
        url: advice?.url,
      });
      continue;
    }

    if (advice && savings >= MIN_PACKAGE_BYTES) {
      seenNames.add(name);
      findings.push({
        kind: 'replaceable',
        key: `replaceable:${name}`,
        package: name,
        title: `${name} has a lighter replacement${where}`,
        detail: `It adds ${kb(savings)}. The e18e community lists smaller or built-in options that do the same job.`,
        fix: `Swap it for ${advice.options}.`,
        savings,
        pages,
        lazyOnly,
        url: advice.url,
      });
    }
  }
  return findings;
}

/** Packages known to publish a separate ES module build under another name. */
const ESM_BUILDS: Record<string, string> = {
  lodash: 'lodash-es',
  underscore: 'underscore/modules',
  'lodash.debounce': 'lodash-es/debounce',
  'lodash.throttle': 'lodash-es/throttle',
};

/** The same package bundled more than once. */
export function duplicatePackages(ctx: PackageContext): Finding[] {
  const byName = new Map<string, PackageUse[]>();
  for (const u of packageUse(ctx).values()) {
    const list = byName.get(u.pkg.name) ?? [];
    list.push(u);
    byName.set(u.pkg.name, list);
  }

  const findings: Finding[] = [];
  for (const [name, copies] of byName) {
    if (copies.length < 2) continue;

    // Work out the saving per page: everything except the biggest copy.
    const perPage = new Map<string, number>();
    for (const page of ctx.pages) {
      const sizes = copies.map((c) => c.byPage.get(page.name) ?? 0).filter((b) => b > 0);
      if (sizes.length < 2) continue;
      perPage.set(page.name, sizes.reduce((a, b) => a + b, 0) - Math.max(...sizes));
    }
    let savings: number;
    let pages: string[];
    let lazyOnly = false;
    if (perPage.size > 0) {
      const sorted = [...perPage.entries()].sort((a, b) => b[1] - a[1]);
      savings = sorted[0]![1];
      pages = sorted.map(([p]) => p);
    } else {
      const sizes = copies.map((c) => c.lazyBytes + [...c.byPage.values()].reduce((a, b) => a + b, 0));
      savings = sizes.reduce((a, b) => a + b, 0) - Math.max(...sizes);
      pages = [];
      lazyOnly = true;
    }
    if (savings < MIN_PACKAGE_BYTES) continue;

    const versions = [...new Set(copies.map((c) => c.pkg.version))].sort(compareVersions);
    const count = copies.length === 2 ? 'Two' : String(copies.length);
    const sameVersion = versions.length === 1;
    const pm = ctx.packageManager;
    findings.push({
      kind: 'duplicate',
      key: `duplicate:${name}`,
      package: name,
      title: sameVersion
        ? `${count} copies of ${name} ${versions[0]} ship`
        : `${count} copies of ${name} ship (${versions.join(', ')})`,
      detail: sameVersion
        ? `The same version is installed in ${copies.length} places, and the bundler includes each one.`
        : `Different parts of your app depend on different versions, and the bundler includes each one.`,
      fix: sameVersion
        ? `Run "${pm} dedupe" so only one copy is installed.`
        : `Line the versions up so one copy is enough: run "${pm} dedupe", or force one version with ${pm === 'npm' ? '"overrides"' : pm === 'yarn' ? '"resolutions"' : '"pnpm.overrides"'} in package.json.`,
      savings,
      pages,
      lazyOnly,
      hint: pm === 'npm' ? `npm ls ${name}` : `${pm} why ${name}`,
    });
  }
  return findings;
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map(Number);
  const pb = b.split(/[.-]/).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Number.isNaN(d) ? a.localeCompare(b) : d;
  }
  return 0;
}
