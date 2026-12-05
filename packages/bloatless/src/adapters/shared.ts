import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, constants } from 'node:zlib';
import type { ChunkNode, ModuleNode, PackageRef } from '../types.ts';
import { bytesPerSource } from './vlq.ts';

const realNodeModules = new Map<string, string | undefined>();

/**
 * When node_modules is a symlink, as it is in the worktree verify builds,
 * bundlers report real paths outside the project. Map those back so module
 * ids match between builds.
 */
function nodeModulesTarget(root: string): string | undefined {
  if (!realNodeModules.has(root)) {
    let target: string | undefined;
    try {
      const link = join(root, 'node_modules');
      const real = realpathSync(link);
      target = real !== resolve(link) ? real : undefined;
    } catch {
      target = undefined;
    }
    realNodeModules.set(root, target);
  }
  return realNodeModules.get(root);
}

/** Turn any bundler's module id into a stable path relative to the project root. */
export function normalizeId(rawId: string, root: string): string {
  let id = rawId.replace(/^\0+/, '');
  const q = id.indexOf('?');
  if (q !== -1) id = id.slice(0, q);
  if (id.startsWith('file://')) id = new URL(id).pathname;
  if (isAbsolute(id)) {
    const target = nodeModulesTarget(root);
    if (target && (id === target || id.startsWith(target + sep))) {
      id = 'node_modules' + id.slice(target.length);
    } else {
      id = relative(root, id);
    }
  }
  id = id.split(sep).join('/');
  if (id.startsWith('./')) id = id.slice(2);
  return id;
}

const packageCache = new Map<string, PackageRef | undefined>();

/** Find which installed package a module path belongs to, if any. */
export function packageFor(id: string, root: string): PackageRef | undefined {
  const marker = 'node_modules/';
  const at = id.lastIndexOf(marker);
  if (at === -1) return undefined;
  const rest = id.slice(at + marker.length).split('/');
  const nameParts = rest[0]?.startsWith('@') ? rest.slice(0, 2) : rest.slice(0, 1);
  if (nameParts.length === 0 || !nameParts[0]) return undefined;
  const dir = id.slice(0, at + marker.length) + nameParts.join('/');
  if (packageCache.has(dir + '|' + root)) return packageCache.get(dir + '|' + root);
  let ref: PackageRef | undefined = {
    name: nameParts.join('/'),
    version: 'unknown',
    dir,
    commonjsOnly: false,
  };
  const pkgPath = resolve(root, dir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      ref = {
        name: typeof pkg.name === 'string' ? pkg.name : ref.name,
        version: typeof pkg.version === 'string' ? pkg.version : 'unknown',
        dir,
        commonjsOnly: isCommonJsOnly(pkg),
      };
    } catch {
      // Keep the name from the path.
    }
  }
  packageCache.set(dir + '|' + root, ref);
  return ref;
}

/** A package is CommonJS-only when nothing in its package.json points at an ES module build. */
export function isCommonJsOnly(pkg: Record<string, unknown>): boolean {
  if (pkg.type === 'module') return false;
  if (typeof pkg.module === 'string') return false;
  if (typeof pkg['jsnext:main'] === 'string') return false;
  if (pkg.exports !== undefined && hasImportCondition(pkg.exports)) return false;
  const main = typeof pkg.main === 'string' ? pkg.main : 'index.js';
  if (main.endsWith('.mjs')) return false;
  return true;
}

function hasImportCondition(exp: unknown): boolean {
  if (typeof exp === 'string') return exp.endsWith('.mjs');
  if (Array.isArray(exp)) return exp.some(hasImportCondition);
  if (exp && typeof exp === 'object') {
    for (const [k, v] of Object.entries(exp)) {
      if (k === 'import' || k === 'module') return true;
      if (hasImportCondition(v)) return true;
    }
  }
  return false;
}

export function moduleNode(id: string, root: string): ModuleNode {
  const pkg = packageFor(id, root);
  return pkg ? { id, package: pkg } : { id };
}

/** Measure an output file the way a server would send it: brotli, max quality. */
export function measureFile(path: string): { rawBytes: number; compressedBytes: number } {
  const buf = readFileSync(path);
  const compressed = brotliCompressSync(buf, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: 11,
      [constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
    },
  });
  return { rawBytes: buf.length, compressedBytes: compressed.length };
}

export function chunkFromFile(outDir: string, file: string, moduleBytes: Record<string, number>): ChunkNode {
  const sizes = measureFile(join(outDir, file));
  const inlineData = findInlineData(readFileSync(join(outDir, file), 'utf8'));
  return { file, moduleBytes, ...sizes, ...(inlineData.length ? { inlineData } : {}) };
}

/** Images, fonts and other files inlined as base64 data: URLs, 750 bytes or more. */
export function findInlineData(code: string): NonNullable<ChunkNode['inlineData']> {
  const out: NonNullable<ChunkNode['inlineData']> = [];
  for (const m of code.matchAll(/data:([\w.+-]+\/[\w.+-]+)(?:;[\w=.-]+)*;base64,([A-Za-z0-9+/]{1000,}={0,2})/g)) {
    const raw = Buffer.from(m[0]);
    out.push({ mime: m[1]!, rawBytes: raw.length, compressedBytes: brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length });
  }
  return out;
}

/**
 * Bundlers report each module's size before minifying, which skews the split:
 * a heavily commented package looks far bigger than it ships. When the build
 * wrote a source map, count each module's minified bytes from it instead.
 */
export function refineWithSourcemap(
  outDir: string,
  file: string,
  moduleBytes: Record<string, number>,
  toId: (source: string, mapDir: string) => string,
  /** Modules the source map may add even though the bundler didn't list them in this chunk. */
  known?: (id: string) => boolean,
): Record<string, number> {
  const abs = join(outDir, file);
  const mapPath = abs + '.map';
  if (!existsSync(mapPath)) return moduleBytes;
  let map: { sources?: string[]; mappings?: string };
  try {
    map = JSON.parse(readFileSync(mapPath, 'utf8'));
  } catch {
    return moduleBytes;
  }
  if (!map.sources || typeof map.mappings !== 'string') return moduleBytes;
  const code = readFileSync(abs, 'utf8');
  const perSource = bytesPerSource(code, { sources: map.sources, mappings: map.mappings });

  const minified: Record<string, number> = {};
  let attributed = 0;
  for (const [idx, n] of perSource) {
    const src = map.sources[idx];
    if (typeof src !== 'string') continue;
    const id = toId(src, dirname(mapPath));
    if (!(id in moduleBytes) && !known?.(id)) continue;
    minified[id] = (minified[id] ?? 0) + n;
    attributed += n;
  }
  if (attributed === 0) return moduleBytes;

  // Modules the map doesn't mention (helpers, runtime) share what's left, by their original size.
  const missing = Object.keys(moduleBytes).filter((id) => !(id in minified));
  const leftover = Math.max(0, code.length - attributed);
  const missingTotal = missing.reduce((a, id) => a + (moduleBytes[id] ?? 0), 0);
  for (const id of missing) {
    minified[id] = missingTotal > 0 ? (leftover * (moduleBytes[id] ?? 0)) / missingTotal : 0;
  }
  return minified;
}

/** Find a package installed for the project, walking up node_modules folders. */
export function findInstalledPackage(root: string, name: string): string | undefined {
  let dir = resolve(root);
  for (;;) {
    const candidate = join(dir, 'node_modules', name, 'package.json');
    if (existsSync(candidate)) return dirname(candidate);
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Import a package the way the project itself would, ESM-only packages included. */
export async function importFromProject(root: string, name: string): Promise<{ mod: any; version: string }> {
  const dir = findInstalledPackage(root, name);
  if (!dir) throw new Error(`Couldn't find ${name} in node_modules. Install your dependencies and try again.`);
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const entry = pickEntry(pkg.exports) ?? pkg.module ?? pkg.main ?? 'index.js';
  const mod = await import(pathToFileURL(join(dir, entry)).href);
  return { mod, version: pkg.version };
}

function pickEntry(exp: unknown): string | undefined {
  if (typeof exp === 'string') return exp;
  if (!exp || typeof exp !== 'object') return undefined;
  const obj = exp as Record<string, unknown>;
  const dot = '.' in obj ? obj['.'] : obj;
  if (typeof dot === 'string') return dot;
  if (!dot || typeof dot !== 'object') return undefined;
  for (const cond of ['node', 'import', 'module', 'default', 'require']) {
    const v = (dot as Record<string, unknown>)[cond];
    const picked = typeof v === 'string' ? v : pickEntry(v);
    if (picked) return picked;
  }
  return undefined;
}

export function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Name a page after its HTML file: index.html -> "/", about/index.html -> "/about/". */
export function pageNameFromHtml(htmlId: string): string {
  let p = htmlId.replace(/^\/+/, '');
  if (p === 'index.html') return '/';
  if (p.endsWith('/index.html')) return '/' + p.slice(0, -'index.html'.length);
  if (p.endsWith('.html')) p = p.slice(0, -'.html'.length);
  return '/' + p;
}
