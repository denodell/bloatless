import type { EntryNode, ImportEdge, ModuleMap, ModuleNode } from '../types.ts';
import { chunkFromFile, importFromProject, moduleNode, normalizeId, pageNameFromHtml, refineWithSourcemap } from './shared.ts';
import { sourceToId } from './sourcemap.ts';

interface CapturedChunk {
  file: string;
  isEntry: boolean;
  name: string;
  facade: string | null;
  imports: string[];
  modules: Record<string, number>;
  /** Modules whose exports were all dropped but whose code was kept. */
  kept?: string[];
}

interface CapturedModule {
  id: string;
  importedIds: readonly string[];
  dynamicallyImportedIds: readonly string[];
}

interface Captured {
  chunks: CapturedChunk[];
  modules: CapturedModule[];
}

/**
 * A hidden plugin that records what Rollup (or Rolldown) knows once the bundle
 * is written: every chunk, which modules ended up in it, and who imports what.
 */
export function reporterPlugin(sink: { captured?: Captured }) {
  return {
    name: 'bloatless:reporter',
    enforce: 'post' as const,
    apply: 'build' as const,
    writeBundle(this: any, _options: unknown, bundle: Record<string, any>) {
      const modules: CapturedModule[] = [];
      for (const id of this.getModuleIds()) {
        const info = this.getModuleInfo(id);
        if (!info) continue;
        modules.push({
          id,
          importedIds: info.importedIds ?? [],
          dynamicallyImportedIds: info.dynamicallyImportedIds ?? [],
        });
      }
      const chunks: CapturedChunk[] = [];
      for (const out of Object.values(bundle)) {
        if (out.type !== 'chunk') continue;
        const mods: Record<string, number> = {};
        const kept: string[] = [];
        for (const [id, m] of Object.entries<any>(out.modules ?? {})) {
          mods[id] = m.renderedLength ?? 0;
          if (m.renderedLength > 0 && Array.isArray(m.renderedExports) && m.renderedExports.length === 0 && m.removedExports?.length > 0) {
            kept.push(id);
          }
        }
        chunks.push({
          file: out.fileName,
          isEntry: Boolean(out.isEntry),
          name: out.name,
          facade: out.facadeModuleId ?? null,
          imports: out.imports ?? [],
          modules: mods,
          kept,
        });
      }
      sink.captured = { chunks, modules };
    },
  };
}

export async function viteAdapter(root: string, outDir: string): Promise<ModuleMap> {
  const { mod: vite, version } = await importFromProject(root, 'vite');
  const sink: { captured?: Captured } = {};
  await vite.build({
    root,
    mode: 'production',
    logLevel: 'silent',
    clearScreen: false,
    build: {
      outDir,
      emptyOutDir: true,
      write: true,
      reportCompressedSize: false,
      copyPublicDir: false,
      // Hidden maps don't change the code; they let bloatless count minified bytes per module.
      sourcemap: 'hidden',
    },
    plugins: [reporterPlugin(sink)],
  });
  if (!sink.captured) {
    throw new Error('Vite finished but no bundle came out. Is this a library or SSR-only build?');
  }
  return toModuleMap(sink.captured, root, outDir, 'vite', version);
}

/** Convert what the plugin captured into the shared module map. Kept separate so it can be unit tested. */
export function toModuleMap(
  captured: Captured,
  root: string,
  outDir: string,
  bundler: string,
  bundlerVersion?: string,
): ModuleMap {
  const modules = new Map<string, ModuleNode>();
  const add = (raw: string) => {
    const id = normalizeId(raw, root);
    if (!modules.has(id)) modules.set(id, moduleNode(id, root));
    return id;
  };

  const edgeKeys = new Set<string>();
  const imports: ImportEdge[] = [];
  const addEdge = (from: string, to: string, dynamic: boolean) => {
    if (from === to) return;
    const key = `${from}\n${to}\n${dynamic}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    imports.push({ from, to, dynamic });
  };

  for (const m of captured.modules) {
    const from = add(m.id);
    for (const t of m.importedIds) addEdge(from, add(t), false);
    for (const t of m.dynamicallyImportedIds) addEdge(from, add(t), true);
  }

  const chunks = captured.chunks.map((c) => {
    const bytes: Record<string, number> = {};
    for (const [raw, len] of Object.entries(c.modules)) {
      const id = add(raw);
      bytes[id] = (bytes[id] ?? 0) + len;
    }
    return chunkFromFile(outDir, c.file, refineWithSourcemap(outDir, c.file, bytes, (src, dir) => sourceToId(src, undefined, dir, root)));
  });

  const byFile = new Map(captured.chunks.map((c) => [c.file, c]));
  const entries: EntryNode[] = [];
  for (const c of captured.chunks) {
    if (!c.isEntry) continue;
    const initial = new Set<string>();
    const walk = (file: string) => {
      if (initial.has(file)) return;
      initial.add(file);
      for (const dep of byFile.get(file)?.imports ?? []) walk(dep);
    };
    walk(c.file);
    const facade = c.facade ? normalizeId(c.facade, root) : undefined;
    const name = facade?.endsWith('.html') ? pageNameFromHtml(facade) : c.name;
    entries.push({ name, modules: facade ? [facade] : [], initialChunks: [...initial] });
  }

  return {
    version: 1,
    bundler,
    bundlerVersion,
    root,
    modules: [...modules.values()],
    imports,
    chunks,
    entries,
    hasImportGraph: true,
    notes: [],
    keptWithoutExports: [...new Set(captured.chunks.flatMap((c) => (c.kept ?? []).map((id) => normalizeId(id, root))))],
  };
}
