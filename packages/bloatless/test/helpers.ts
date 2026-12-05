import type { ChunkNode, ModuleMap, ModuleNode, PackageRef } from '../src/types.ts';

export function pkg(name: string, version = '1.0.0', extra: Partial<PackageRef> = {}): PackageRef {
  return { name, version, dir: `node_modules/${name}`, commonjsOnly: false, ...extra };
}

/**
 * Build a small module map by hand. `modules` maps id -> uncompressed bytes,
 * and every module lands in one chunk whose compressed size equals its raw size,
 * so expected savings are easy to read off.
 */
export function makeMap(opts: {
  modules: Record<string, number>;
  packages?: Record<string, PackageRef>;
  imports: [from: string, to: string, dynamic?: boolean][];
  entry?: string;
  lazyChunk?: string[];
}): ModuleMap {
  const entry = opts.entry ?? 'index.html';
  const lazy = new Set(opts.lazyChunk ?? []);
  const modules: ModuleNode[] = Object.keys(opts.modules).map((id) => {
    const p = opts.packages?.[id];
    return p ? { id, package: p } : { id };
  });
  const chunk = (file: string, ids: string[]): ChunkNode => {
    const moduleBytes = Object.fromEntries(ids.map((id) => [id, opts.modules[id] ?? 0]));
    const total = ids.reduce((a, id) => a + (opts.modules[id] ?? 0), 0);
    return { file, moduleBytes, rawBytes: total, compressedBytes: total };
  };
  const ids = Object.keys(opts.modules);
  const chunks = [chunk('main.js', ids.filter((id) => !lazy.has(id)))];
  if (lazy.size) chunks.push(chunk('lazy.js', [...lazy]));
  return {
    version: 1,
    bundler: 'test',
    root: '/project',
    modules,
    imports: opts.imports.map(([from, to, dynamic]) => ({ from, to, dynamic: Boolean(dynamic) })),
    chunks,
    entries: [{ name: '/', modules: [entry], initialChunks: ['main.js'] }],
    hasImportGraph: true,
    notes: [],
  };
}
