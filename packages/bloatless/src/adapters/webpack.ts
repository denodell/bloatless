import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EntryNode, ImportEdge, ModuleMap, ModuleNode } from '../types.ts';
import { chunkFromFile, findInstalledPackage, importFromProject, isFile, moduleNode, normalizeId, refineWithSourcemap } from './shared.ts';
import { existsSync } from 'node:fs';
import { sourceToId } from './sourcemap.ts';

const EXTENSIONS = ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts'];

export type WebpackKind = 'webpack' | 'rspack';

export function findWebpackConfig(root: string, kind: WebpackKind = 'webpack'): string | undefined {
  return EXTENSIONS.map((e) => join(root, `${kind}.config.${e}`)).find(isFile);
}

/** The stats fields the module map needs, and nothing else, so big apps stay fast. */
export const STATS_OPTIONS = {
  all: false,
  version: true,
  assets: false,
  chunks: true,
  chunkModules: false,
  chunkRelations: false,
  modules: true,
  nestedModules: true,
  reasons: true,
  entrypoints: true,
  ids: true,
  outputPath: true,
  cachedModules: true,
  orphanModules: false,
  runtimeModules: false,
  // Without these, webpack groups and trims long lists and the map comes out partial.
  groupModulesByType: false,
  groupModulesByPath: false,
  groupModulesByExtension: false,
  groupModulesByAttributes: false,
  groupModulesByCacheStatus: false,
  groupModulesByLayer: false,
  modulesSpace: Infinity,
  nestedModulesSpace: Infinity,
  reasonsSpace: Infinity,
  chunkModulesSpace: Infinity,
};

/** webpack and Rspack share a config format, a compiler API and a stats format, so one adapter covers both. */
export async function webpackAdapter(root: string, outDir: string, kind: WebpackKind = 'webpack', configOverride?: string): Promise<ModuleMap> {
  const configPath = configOverride ?? findWebpackConfig(root, kind);
  if (!configPath) throw new Error(`Found ${kind} but no ${kind}.config.js. Point bloatless at your build output with --dir.`);
  const { mod, version } = await importFromProject(root, kind === 'rspack' ? '@rspack/core' : 'webpack');
  const webpack = kind === 'rspack' ? (mod.rspack ?? mod.default?.rspack ?? mod.default) : (mod.default ?? mod);

  const sink: { graph?: CapturedGraph } = {};
  let config = await loadConfig(configPath, root);
  if (Array.isArray(config)) config = config.find((c: any) => !c.target || c.target === 'web') ?? config[0];
  config = {
    ...config,
    context: config.context ?? root,
    mode: 'production',
    // Hidden maps don't change the code; they let bloatless count minified bytes per module.
    devtool: 'hidden-source-map',
    output: { ...(config.output ?? {}), path: outDir, clean: true },
    stats: 'none',
    infrastructureLogging: { level: 'error' },
    plugins: [...(config.plugins ?? []), graphPlugin(sink)],
  };

  const stats: any = await new Promise((done, fail) => {
    const compiler = webpack(config);
    compiler.run((err: Error | null, result: any) => {
      compiler.close(() => {});
      if (err) return fail(err);
      if (result.hasErrors()) {
        const first = result.toJson({ all: false, errors: true }).errors?.[0];
        return fail(new Error(`webpack build failed: ${first?.message ?? 'unknown error'}`));
      }
      done(result);
    });
  });

  const map = statsToModuleMap(stats.toJson(STATS_OPTIONS), root, outDir, version, sink.graph);
  return { ...map, bundler: kind };
}

async function loadConfig(path: string, root: string): Promise<any> {
  let imported: any;
  try {
    // Node 22.18 and later strip TypeScript types themselves, so a .ts config usually imports as is.
    imported = await import(pathToFileURL(path).href);
  } catch (err) {
    if (!/\.[mc]?ts$/.test(path)) throw err;
    // Configs that import other .ts files without extensions need a loader. Use jiti if the project has it.
    const jitiDir = findInstalledPackage(root, 'jiti');
    if (!jitiDir) {
      throw new Error(
        `Couldn't load ${path.split('/').pop()}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}. Installing jiti as a dev dependency lets bloatless load TypeScript configs like this one.`,
      );
    }
    const { mod } = await importFromProject(root, 'jiti');
    const createJiti = mod.createJiti ?? mod.default;
    imported = await createJiti(pathToFileURL(path).href).import(path);
  }
  let config = imported.default ?? imported;
  if (typeof config === 'function') {
    config = await config({ production: true }, { mode: 'production', env: { production: true } });
  }
  return config;
}

/**
 * Strip loaders, type prefixes and context-module details from a webpack
 * module identifier, leaving the file (or folder) it came from.
 */
export function resourceFromIdentifier(identifier: string): string {
  const afterLoaders = identifier.slice(identifier.lastIndexOf('!') + 1);
  const parts = afterLoaders.split('|');
  const path = parts.find((p) => /^([A-Za-z]:)?[\\/]/.test(p) && !p.startsWith('/^'));
  return path ?? parts.at(-1) ?? afterLoaders;
}

export interface CapturedGraph {
  edges: [from: string, to: string, dynamic: boolean][];
  entries: Record<string, string[]>;
}

/**
 * Stats JSON leaves out imports inside concatenated modules, so read the
 * import graph straight from webpack's module graph instead.
 */
export function graphPlugin(sink: { graph?: CapturedGraph }) {
  return {
    apply(compiler: any) {
      compiler.hooks.done.tap('bloatless', (stats: any) => {
        const compilation = stats.compilation;
        const mg = compilation.moduleGraph;
        // Rspack's JS API may not expose the module graph; stats "reasons" are the fallback then.
        if (typeof mg?.getOutgoingConnections !== 'function') return;
        const edges: CapturedGraph['edges'] = [];
        const visit = (m: any) => {
          for (const conn of mg.getOutgoingConnections(m)) {
            if (!conn.module || conn.module === m) continue;
            if (typeof conn.isTargetActive === 'function' && !conn.isTargetActive(undefined)) continue;
            const dep = conn.dependency;
            // Both bundlers name lazy imports "import()"; webpack also marks them with an async block.
            const block = dep && typeof mg.getParentBlock === 'function' ? mg.getParentBlock(dep) : undefined;
            const dynamic =
              (typeof dep?.type === 'string' && dep.type.startsWith('import()')) ||
              Boolean(block && block.constructor?.name === 'AsyncDependenciesBlock');
            edges.push([m.identifier(), conn.module.identifier(), dynamic]);
          }
        };
        for (const m of compilation.modules) {
          // Concatenation moves the root module's own imports onto the
          // concatenated module, so visit both it and every module inside.
          visit(m);
          if (m.modules && m.rootModule) for (const inner of m.modules) visit(inner);
        }
        const entries: Record<string, string[]> = {};
        for (const [name, data] of compilation.entries) {
          entries[name] = data.dependencies
            .map((d: any) => mg.getModule(d))
            .filter(Boolean)
            .map((m: any) => m.identifier());
        }
        sink.graph = { edges, entries };
      });
    },
  };
}

interface FlatModule {
  identifier: string;
  id: string;
  size: number;
  chunks: (string | number)[];
  reasons: any[];
}

/** Convert webpack stats JSON into the shared module map. Kept separate so it can be unit tested. */
export function statsToModuleMap(
  json: any,
  root: string,
  outDir: string,
  bundlerVersion?: string,
  captured?: CapturedGraph,
): ModuleMap {
  const flat: FlatModule[] = [];
  const idByIdentifier = new Map<string, string>();

  for (const m of json.modules ?? []) {
    if (typeof m.identifier !== 'string') continue;
    if (Array.isArray(m.modules) && m.modules.length > 0) {
      // A concatenated module: the parent's identifier stands for its root module.
      const children: FlatModule[] = m.modules.filter((c: any) => typeof c.identifier === 'string').map((c: any) => ({
        identifier: c.identifier,
        id: normalizeId(resourceFromIdentifier(c.identifier), root),
        size: c.size ?? 0,
        chunks: m.chunks ?? [],
        reasons: c.reasons ?? [],
      }));
      flat.push(...children);
      // The parent's identifier starts with its root module's path, which stats may not list as a child.
      const rootId = normalizeId(resourceFromIdentifier(m.identifier), root);
      let rootChild = children.find((c) => c.id === rootId);
      if (!rootChild) {
        rootChild = { identifier: `${m.identifier}#root`, id: rootId, size: 0, chunks: m.chunks ?? [], reasons: [] };
        flat.push(rootChild);
      }
      idByIdentifier.set(m.identifier, rootChild.id);
      rootChild.reasons = [...rootChild.reasons, ...(m.reasons ?? [])];
      // Stats sometimes list only some of the merged modules. Credit the rest to the root for now;
      // the source map splits it properly later.
      const listed = children.reduce((a, c) => a + c.size, 0);
      if ((m.size ?? 0) > listed) rootChild.size += (m.size ?? 0) - listed;
    } else {
      flat.push({
        identifier: m.identifier,
        id: normalizeId(resourceFromIdentifier(m.identifier), root),
        size: m.size ?? 0,
        chunks: m.chunks ?? [],
        reasons: m.reasons ?? [],
      });
    }
  }
  for (const f of flat) idByIdentifier.set(f.identifier, f.id);

  const modules = new Map<string, ModuleNode>();
  for (const f of flat) if (!modules.has(f.id)) modules.set(f.id, moduleNode(f.id, root));

  const imports: ImportEdge[] = [];
  const edgeKeys = new Set<string>();
  const entryModulesByName = new Map<string, string[]>();
  const addEdge = (from: string | undefined, to: string | undefined, dynamic: boolean) => {
    if (!from || !to || from === to) return;
    const key = `${from}\n${to}\n${dynamic}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    imports.push({ from, to, dynamic });
  };
  const toId = (identifier: string) =>
    idByIdentifier.get(identifier) ?? normalizeId(resourceFromIdentifier(identifier), root);

  // Entry markers from stats "reasons": the fallback when the module graph doesn't name an entry clearly.
  const statsEntries = new Set<string>();
  for (const f of flat) if (f.reasons.some((r: any) => r.type === 'entry')) statsEntries.add(f.id);

  if (captured) {
    for (const [from, to, dynamic] of captured.edges) {
      const f = toId(from);
      const t = toId(to);
      if (!modules.has(f)) modules.set(f, moduleNode(f, root));
      if (!modules.has(t)) modules.set(t, moduleNode(t, root));
      addEdge(f, t, dynamic);
    }
    for (const [name, ids] of Object.entries(captured.entries)) entryModulesByName.set(name, ids.map(toId));
  } else {
    // Fallback for stats files on their own: rebuild edges from "reasons".
    for (const f of flat) {
      for (const r of f.reasons) {
        if (r.type === 'entry') continue;
        const importer = r.resolvedModuleIdentifier ?? r.moduleIdentifier;
        addEdge(importer ? idByIdentifier.get(importer) : undefined, f.id, typeof r.type === 'string' && r.type.startsWith('import()'));
      }
    }
  }

  const jsFile = (files: string[] | undefined) => (files ?? []).find((x) => /\.[mc]?js$/.test(x));
  const fileByChunkId = new Map<string, string>();
  for (const c of json.chunks ?? []) {
    const f = jsFile(c.files);
    if (f) fileByChunkId.set(String(c.id), f);
  }

  const bytesByFile = new Map<string, Record<string, number>>();
  for (const f of flat) {
    for (const chunkId of f.chunks) {
      const file = fileByChunkId.get(String(chunkId));
      if (!file) continue;
      const bytes = bytesByFile.get(file) ?? {};
      bytes[f.id] = (bytes[f.id] ?? 0) + f.size;
      bytesByFile.set(file, bytes);
    }
  }
  const chunks = [...fileByChunkId.values()].map((file) =>
    chunkFromFile(
      outDir,
      file,
      refineWithSourcemap(outDir, file, bytesByFile.get(file) ?? {}, (src, dir) => sourceToId(src, undefined, dir, root), (id) => modules.has(id)),
    ),
  );

  const entries: EntryNode[] = [];
  for (const [name, ep] of Object.entries<any>(json.entrypoints ?? {})) {
    const initialChunks = (ep.chunks ?? [])
      .map((id: string | number) => fileByChunkId.get(String(id)))
      .filter((x: string | undefined): x is string => Boolean(x));
    const inPage = new Set(initialChunks.flatMap((file: string) => Object.keys(bytesByFile.get(file) ?? {})));
    let starts = (entryModulesByName.get(name) ?? []).filter((id) => inPage.has(id));
    if (starts.length === 0) starts = [...statsEntries].filter((id) => inPage.has(id));
    // An entry with its own HTML page, as html-webpack-plugin and Rsbuild make, is named by its route.
    const page = existsSync(join(outDir, `${name}.html`)) ? (name === 'index' ? '/' : `/${name}.html`) : name;
    entries.push({ name: page, modules: starts, initialChunks });
  }

  return {
    version: 1,
    bundler: 'webpack',
    bundlerVersion: bundlerVersion ?? json.version,
    root,
    modules: [...modules.values()],
    imports,
    chunks,
    entries,
    hasImportGraph: true,
    notes: [],
  };
}
