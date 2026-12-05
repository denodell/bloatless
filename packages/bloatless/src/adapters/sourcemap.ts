import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { EntryNode, ModuleMap, ModuleNode } from '../types.ts';
import { chunkFromFile, moduleNode, normalizeId } from './shared.ts';
import { bytesPerSource } from './vlq.ts';

export { bytesPerSource, decodeVlq } from './vlq.ts';

/** Turn a source path from a map into a project-relative module id. */
export function sourceToId(source: string, sourceRoot: string | undefined, mapDir: string, root: string): string {
  if (source.startsWith('webpack://')) {
    const rel = source.replace(/^webpack:\/\/[^/]*\//, '').replace(/^\.\//, '').split('?')[0]!;
    return normalizeId(rel.startsWith('/') ? rel : resolve(root, rel), root);
  }
  let s = source.replace(/^\/?\.\//, '');
  if (/^[a-z]+:\/\//i.test(s) && !s.startsWith('file://')) return normalizeId(s.replace(/^[a-z]+:\/\//i, ''), root);
  if (s.startsWith('file://')) return normalizeId(s, root);
  const base = sourceRoot ? resolve(mapDir, sourceRoot) : mapDir;
  const abs = s.startsWith('/') && existsSync(s) ? s : resolve(base, s);
  return normalizeId(abs, root);
}

function walkJs(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...walkJs(p, base));
    else if (/\.[mc]?js$/.test(name)) out.push(relative(base, p).split(sep).join('/'));
  }
  return out;
}

/** Scripts and modulepreloads an HTML page loads straight away. */
export function initialScripts(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) out.push(m[1]!);
  for (const m of html.matchAll(/<link\b[^>]*\brel=["']modulepreload["'][^>]*>/gi)) {
    const href = /href=["']([^"']+)["']/i.exec(m[0]);
    if (href) out.push(href[1]!);
  }
  return out.map((s) => s.replace(/^\.?\//, '').split('?')[0]!);
}

/**
 * The fallback for any bundler: read the source maps next to the output files.
 * It knows which source each byte came from, but not who imports what.
 */
export function sourcemapAdapter(root: string, outDir: string): ModuleMap {
  if (!existsSync(outDir)) throw new Error(`Couldn't find the build output folder: ${outDir}`);
  const files = walkJs(outDir);
  if (files.length === 0) throw new Error(`No JavaScript files in ${relative(root, outDir) || outDir}.`);

  const modules = new Map<string, ModuleNode>();
  let withMaps = 0;
  const chunks = files.map((file) => {
    const abs = join(outDir, file);
    const code = readFileSync(abs, 'utf8');
    const bytes: Record<string, number> = {};
    const mapPath = findMap(abs, code);
    if (mapPath) {
      withMaps++;
      const map = JSON.parse(readFileSync(mapPath, 'utf8'));
      const totals = bytesPerSource(code, map);
      for (const [idx, n] of totals) {
        const src = map.sources?.[idx];
        if (typeof src !== 'string') continue;
        const id = sourceToId(src, map.sourceRoot, dirname(mapPath), root);
        if (!modules.has(id)) modules.set(id, moduleNode(id, root));
        bytes[id] = (bytes[id] ?? 0) + n;
      }
    } else {
      const id = `(no source map) ${file}`;
      modules.set(id, { id });
      bytes[id] = Buffer.byteLength(code);
    }
    return chunkFromFile(outDir, file, bytes);
  });

  if (withMaps === 0) {
    throw new Error(
      'Your build has no source maps, so bloatless can\'t tell what is inside each file. Turn on source maps for production builds and try again.',
    );
  }

  const entries: EntryNode[] = [];
  for (const html of files.length ? findHtml(outDir) : []) {
    const scripts = initialScripts(readFileSync(join(outDir, html), 'utf8')).filter((s) => files.includes(s));
    if (scripts.length === 0) continue;
    const name = html === 'index.html' ? '/' : '/' + html.replace(/(index)?\.html$/, '');
    entries.push({ name, modules: [], initialChunks: scripts });
  }
  const notes = ['No import graph (source maps only), so `why` and the lazy-loading checks are off.'];
  if (entries.length === 0) {
    entries.push({ name: 'all JavaScript', modules: [], initialChunks: files });
    notes.push('No HTML page found, so every file counts as first load.');
  }

  return {
    version: 1,
    bundler: 'source maps',
    root,
    modules: [...modules.values()],
    imports: [],
    chunks,
    entries,
    hasImportGraph: false,
    notes,
  };
}

function findMap(abs: string, code: string): string | undefined {
  const comment = /\/\/[#@] sourceMappingURL=([^\s'"]+)\s*$/m.exec(code);
  if (comment && !comment[1]!.startsWith('data:')) {
    const p = resolve(dirname(abs), comment[1]!);
    if (existsSync(p)) return p;
  }
  return existsSync(abs + '.map') ? abs + '.map' : undefined;
}

function findHtml(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...findHtml(p, base));
    else if (name.endsWith('.html')) out.push(relative(base, p).split(sep).join('/'));
  }
  return out;
}
