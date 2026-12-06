import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { ImportEdge } from '../types.ts';
import { mask } from '../mask.ts';

const SOURCE = /\.(?:[mc]?[jt]sx?|vue|svelte)$/;
const IMPORT = /\b(?:import|export)\s*(?:type\s+)?(?:[\w*{}\s,$]+\s+from\s*)?(['"])([^'"\n]+)\1|\bimport\s*\(\s*(['"])([^'"\n]+)\3\s*\)|\brequire\s*\(\s*(['"])([^'"\n]+)\5\s*\)/g;
const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '/index.ts', '/index.tsx', '/index.js', '/index.jsx', '/index.mjs'];

/**
 * Adds imports a report left out by reading the app's own source files. Sonda's webpack
 * reports drop imports from modules webpack concatenated (filipsobol/sonda#358).
 * Only source outside node_modules is read, and only imports that resolve to a module
 * already in the report are added, so nothing that didn't ship gets counted.
 */
export function addImportsFromSource(root: string, moduleIds: string[], imports: ImportEdge[], original: Map<string, string>): number {
  const ids = new Set(moduleIds);
  const byPackage = new Map<string, string[]>();
  for (const id of moduleIds) {
    const pkg = packageDir(id);
    if (pkg) byPackage.set(pkg, [...(byPackage.get(pkg) ?? []), id]);
  }
  const have = new Set(imports.map((e) => `${e.from}\n${e.to}\n${e.dynamic}`));
  let added = 0;

  for (const from of moduleIds) {
    if (from.includes('node_modules/') || !SOURCE.test(from)) continue;
    const file = join(root, from);
    if (!existsSync(file)) continue;
    const code = mask(readFileSync(file, 'utf8'), { strings: false });
    for (const m of code.matchAll(IMPORT)) {
      const spec = m[2] ?? m[4] ?? m[6]!;
      const dynamic = m[4] !== undefined;
      const to = resolveSpec(spec, from, ids, byPackage, original, root);
      if (!to || to === from) continue;
      const key = `${from}\n${to}\n${dynamic}`;
      if (have.has(key)) continue;
      have.add(key);
      imports.push({ from, to, dynamic });
      added++;
    }
  }
  return added;
}

function resolveSpec(spec: string, from: string, ids: Set<string>, byPackage: Map<string, string[]>, original: Map<string, string>, root: string): string | undefined {
  const clean = spec.replace(/\?.*$/, '');
  if (clean.startsWith('.')) {
    const base = posix.normalize(posix.join(posix.dirname(from), clean));
    for (const ext of EXTENSIONS) if (ids.has(base + ext)) return base + ext;
    // TypeScript lets './a.js' mean './a.ts'.
    for (const ext of ['.ts', '.tsx']) if (ids.has(base.replace(/\.js$/, ext))) return base.replace(/\.js$/, ext);
    return undefined;
  }
  // Another module in the report imported the same specifier, so Sonda knows where it goes.
  const known = original.get(clean);
  if (known && ids.has(known)) return known;

  const name = clean.startsWith('@') ? clean.split('/').slice(0, 2).join('/') : clean.split('/')[0]!;
  const sub = clean.slice(name.length);
  const candidates = [...byPackage.entries()].filter(([dir]) => dir.endsWith(`node_modules/${name}`)).sort(([a], [b]) => a.length - b.length);
  for (const [dir, modules] of candidates) {
    const inPackage = new Set(modules);
    const pick = (path: string) => EXTENSIONS.map((e) => posix.normalize(path + e)).find((p) => inPackage.has(p));
    if (sub) {
      const found = pick(`${dir}${sub}`);
      if (found) return found;
      continue;
    }
    const entry = packageEntries(join(root, dir)).map((e) => pick(posix.join(dir, e))).find(Boolean);
    if (entry) return entry;
  }
  return undefined;
}

function packageDir(id: string): string | undefined {
  const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(id);
  return m?.[1];
}

function packageEntries(dir: string): string[] {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const dot = typeof pkg.exports === 'string' ? pkg.exports : pkg.exports?.['.'];
    const fromExports = typeof dot === 'string' ? [dot] : dot ? [dot.browser, dot.import, dot.module, dot.default, dot.require].flat().map((v: any) => (typeof v === 'object' ? v?.default : v)) : [];
    return [...fromExports, pkg.module, pkg.browser && typeof pkg.browser === 'string' ? pkg.browser : undefined, pkg.main, 'index.js']
      .filter((e): e is string => typeof e === 'string')
      .map((e) => e.replace(/^\.\//, ''));
  } catch {
    return ['index.js'];
  }
}
