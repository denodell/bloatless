import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ChunkNode, EntryNode, ImportEdge, ModuleMap, ModuleNode } from '../types.ts';
import { addImportsFromSource } from './source-imports.ts';
import { findInlineData, measureFile, moduleNode, normalizeId, pageNameFromHtml } from './shared.ts';

// Reads Sonda's JSON report (https://sonda.dev/features/json-report) for frameworks bloatless can't build itself.

interface SondaReport {
  metadata: { version: string; integration: string; brotli?: boolean; gzip?: boolean };
  resources: {
    kind: 'filesystem' | 'sourcemap' | 'asset' | 'chunk';
    name: string;
    type: string;
    uncompressed: number;
    gzip?: number;
    brotli?: number;
    parent?: string | string[] | null;
  }[];
  connections: { kind: 'entrypoint' | 'import' | 'require' | 'dynamic-import' | 'sourcemap'; source: string; target: string; original?: string | null }[];
}

/** The newest Sonda JSON report in a folder, or the file itself. Next.js writes one per environment; the client one is measured. */
export function findSondaReport(root: string, path: string, since = 0): string | undefined {
  const abs = resolve(root, path);
  if (!existsSync(abs)) return undefined;
  if (statSync(abs).isFile()) return abs;
  const reports = readdirSync(abs)
    .filter((f) => f.endsWith('.json'))
    .map((f) => join(abs, f))
    .filter((f) => statSync(f).mtimeMs >= since)
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return reports.find((f) => /client/.test(f)) ?? reports.find((f) => !/(server|nodejs|edge)/.test(f)) ?? reports[0];
}

export function sondaAdapter(root: string, reportPath: string): ModuleMap {
  let report: SondaReport;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'));
  } catch (err) {
    throw new Error(`Couldn't read the Sonda report ${reportPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(report.resources) || !Array.isArray(report.connections)) {
    throw new Error(`${reportPath} doesn't look like a Sonda JSON report. Set format: 'json' in Sonda's options.`);
  }

  // Sonda's paths are relative to the folder the build ran in, which is the project root.
  const id = (name: string) => normalizeId(resolve(root, name), root);
  const modules = new Map<string, ModuleNode>();
  const add = (name: string) => {
    const i = id(name);
    if (!modules.has(i)) modules.set(i, moduleNode(i, root));
    return i;
  };

  const assets = report.resources.filter((r) => r.kind === 'asset' && r.type === 'script');
  const assetNames = new Set(assets.map((a) => a.name));
  for (const r of report.resources) if (r.kind === 'filesystem') add(r.name);

  const imports: ImportEdge[] = [];
  const seen = new Set<string>();
  for (const c of report.connections) {
    if (c.kind !== 'import' && c.kind !== 'require' && c.kind !== 'dynamic-import') continue;
    if (assetNames.has(c.source) || assetNames.has(c.target)) continue;
    const from = add(c.source);
    const to = add(c.target);
    const dynamic = c.kind === 'dynamic-import';
    const key = `${from}\n${to}\n${dynamic}`;
    if (from === to || seen.has(key)) continue;
    seen.add(key);
    imports.push({ from, to, dynamic });
  }

  const original = new Map<string, string>();
  for (const c of report.connections) if (c.kind === 'import' && c.original) original.set(c.original, id(c.target));
  addImportsFromSource(root, [...modules.keys()], imports, original);

  const chunks: ChunkNode[] = assets.map((a) => {
    const moduleBytes: Record<string, number> = {};
    for (const r of report.resources) {
      if (r.kind !== 'chunk') continue;
      const parents = Array.isArray(r.parent) ? r.parent : [r.parent];
      if (parents.includes(a.name)) moduleBytes[add(r.name)] = (moduleBytes[add(r.name)] ?? 0) + r.uncompressed;
    }
    const onDisk = resolve(root, a.name);
    // Sonda only measures brotli when its brotli option is set.
    const measured = a.brotli ? { rawBytes: a.uncompressed, compressedBytes: a.brotli } : existsSync(onDisk) ? measureFile(onDisk) : { rawBytes: a.uncompressed, compressedBytes: a.gzip ?? a.uncompressed };
    const inlineData = existsSync(onDisk) ? findInlineData(readFileSync(onDisk, 'utf8')) : [];
    return { file: a.name, moduleBytes, ...measured, ...(inlineData.length ? { inlineData } : {}) };
  });

  // Sonda marks lazy chunks as entry points too.
  const lazyTargets = new Set(imports.filter((e) => e.dynamic).map((e) => e.to));
  const staticOut = new Map<string, string[]>();
  for (const e of imports) if (!e.dynamic) staticOut.set(e.from, [...(staticOut.get(e.from) ?? []), e.to]);
  const chunkOf = new Map<string, string[]>();
  for (const c of chunks) for (const m of Object.keys(c.moduleBytes)) chunkOf.set(m, [...(chunkOf.get(m) ?? []), c.file]);

  const entries: EntryNode[] = [];
  for (const c of report.connections) {
    if (c.kind !== 'entrypoint' || !assetNames.has(c.source)) continue;
    const target = id(c.target);
    if (lazyTargets.has(target)) continue;
    const entryChunk = chunks.find((ch) => ch.file === c.source)!;
    let starts = imports.filter((e) => e.from === target && !e.dynamic).map((e) => e.to);
    if (starts.length === 0) starts = target in entryChunk.moduleBytes ? [target] : rootsOf(entryChunk, imports);
    const reach = new Set(starts);
    const queue = [...starts];
    while (queue.length) for (const to of staticOut.get(queue.pop()!) ?? []) if (!reach.has(to)) (reach.add(to), queue.push(to));
    const initial = new Set([c.source]);
    for (const m of reach) for (const f of chunkOf.get(m) ?? []) initial.add(f);
    entries.push({ name: pageName(c.source, target), modules: starts, initialChunks: [...initial] });
  }
  if (entries.length === 0) throw new Error('The Sonda report has no entry points.');

  const htmlDir = assets.map((a) => resolve(root, a.name)).map((p) => findUp(dirname(p), 'index.html', root)).find(Boolean);
  return {
    version: 1,
    bundler: report.metadata?.integration ?? 'unknown',
    root,
    modules: [...modules.values()],
    imports,
    chunks,
    entries,
    hasImportGraph: imports.length > 0,
    notes: knownIssueNotes(report.metadata),
    ...(htmlDir ? { outDir: htmlDir } : {}),
  };
}

// Known Sonda bugs. Sonda 0.14.1 hasn't been released yet, so 0.14.0 and older are treated as affected.
const KNOWN_ISSUES: { integrations: string[]; text: string }[] = [
  {
    integrations: ['esbuild', 'angular'],
    text: 'leaves shared chunks out of {integration} reports, so page sizes may be low. Sizes of the files it includes are still accurate.',
  },
];

function knownIssueNotes(metadata: SondaReport['metadata'] | undefined): string[] {
  if (!metadata) return [];
  const [major = 0, minor = 0, patch = 0] = String(metadata.version).split('.').map((n) => parseInt(n, 10) || 0);
  if (major > 0 || minor > 14 || (minor === 14 && patch > 0)) return [];
  return KNOWN_ISSUES.filter((i) => i.integrations.includes(metadata.integration)).map(
    (i) => `Sonda ${metadata.version} ${i.text.replace('{integration}', metadata.integration)}`,
  );
}

/** "/" for index.html, or the entry's name from its file, such as main from dist/main.3f2a.js. */
function pageName(file: string, target: string): string {
  if (/\.html?$/.test(target)) return pageNameFromHtml(target.replace(/^(?:.*\/)?(?:src|public|app)\//, ''));
  const base = file.split('/').pop()!.split('.')[0]!.replace(/-[A-Z0-9]{8}$/, '');
  return /^\d+$/.test(base) ? target : base;
}

/** Modules in a chunk that nothing else in the chunk imports: where the code starts. */
function rootsOf(chunk: ChunkNode, imports: ImportEdge[]): string[] {
  const inChunk = new Set(Object.keys(chunk.moduleBytes));
  const imported = new Set(imports.filter((e) => inChunk.has(e.from) && inChunk.has(e.to)).map((e) => e.to));
  return [...inChunk].filter((m) => !imported.has(m) && !m.includes('node_modules/'));
}

function findUp(dir: string, file: string, stop: string): string | undefined {
  for (let d = dir; d.startsWith(stop); d = dirname(d)) {
    if (existsSync(join(d, file))) return d;
    if (d === stop) break;
  }
  return undefined;
}
