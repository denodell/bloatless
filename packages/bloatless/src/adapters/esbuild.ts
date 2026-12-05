import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { EntryNode, ImportEdge, ModuleMap, ModuleNode } from '../types.ts';
import { chunkFromFile, moduleNode, normalizeId } from './shared.ts';

interface Metafile {
  inputs: Record<string, { bytes: number; imports?: { path: string; kind: string; external?: boolean }[] }>;
  outputs: Record<
    string,
    {
      bytes: number;
      entryPoint?: string;
      inputs: Record<string, { bytesInOutput: number }>;
      imports?: { path: string; kind: string; external?: boolean }[];
    }
  >;
}

/**
 * esbuild has no config file bloatless could drive, but its metafile
 * (`metafile: true`, written to disk) describes the build fully, with each
 * input's bytes after minifying. Paths in it are relative to the folder
 * esbuild ran in, which is usually the project root.
 */
export function esbuildAdapter(root: string, metafilePath: string, workingDir = root): ModuleMap {
  let meta: Metafile;
  try {
    meta = JSON.parse(readFileSync(metafilePath, 'utf8'));
  } catch (err) {
    throw new Error(`Couldn't read the esbuild metafile ${metafilePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!meta.inputs || !meta.outputs) throw new Error(`${metafilePath} doesn't look like an esbuild metafile.`);

  const id = (p: string) => normalizeId(resolve(workingDir, p.replace(/^[a-z-]+:/, '')), root);
  const modules = new Map<string, ModuleNode>();
  const add = (p: string) => {
    const i = id(p);
    if (!modules.has(i)) modules.set(i, moduleNode(i, root));
    return i;
  };

  const imports: ImportEdge[] = [];
  for (const [path, input] of Object.entries(meta.inputs)) {
    const from = add(path);
    for (const imp of input.imports ?? []) {
      if (imp.external) continue;
      const to = add(imp.path);
      if (to !== from) imports.push({ from, to, dynamic: imp.kind === 'dynamic-import' });
    }
  }

  const jsOutputs = Object.entries(meta.outputs).filter(([p]) => /\.[mc]?js$/.test(p));
  const chunks = jsOutputs.map(([path, out]) => {
    const bytes: Record<string, number> = {};
    for (const [input, { bytesInOutput }] of Object.entries(out.inputs)) {
      if (bytesInOutput > 0) bytes[add(input)] = bytesInOutput;
    }
    return chunkFromFile(workingDir, path, bytes);
  });

  const outputs = new Map(jsOutputs);
  // With code splitting, esbuild marks lazily loaded chunks as entry points too. Those aren't pages.
  const lazyTargets = new Set(imports.filter((e) => e.dynamic).map((e) => e.to));
  const entries: EntryNode[] = [];
  for (const [path, out] of jsOutputs) {
    if (!out.entryPoint || lazyTargets.has(id(out.entryPoint))) continue;
    const initial = new Set<string>();
    const walk = (p: string) => {
      if (initial.has(p) || !outputs.has(p)) return;
      initial.add(p);
      for (const imp of outputs.get(p)!.imports ?? []) if (imp.kind === 'import-statement' && !imp.external) walk(imp.path);
    };
    walk(path);
    const name = out.entryPoint.replace(/^.*\//, '').replace(/\.[mc]?[jt]sx?$/, '');
    entries.push({ name, modules: [add(out.entryPoint)], initialChunks: [...initial] });
  }
  if (entries.length === 0) throw new Error('The esbuild metafile has no entry points.');

  return {
    version: 1,
    bundler: 'esbuild',
    root,
    modules: [...modules.values()],
    imports,
    chunks,
    entries,
    hasImportGraph: true,
    notes: [],
  };
}
