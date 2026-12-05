import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sourcemapAdapter } from './adapters/sourcemap.ts';
import { viteAdapter } from './adapters/vite.ts';
import { esbuildAdapter } from './adapters/esbuild.ts';
import { rsbuildAdapter } from './adapters/rsbuild.ts';
import { loadConfig } from './config.ts';
import { webpackAdapter } from './adapters/webpack.ts';
import { detectProject, guessOutDir, runBuildScript, type Project } from './detect.ts';
import type { ModuleMap } from './types.ts';
import { VERSION } from './version.ts';
import { gitInfo } from './git.ts';

export interface MapOptions {
  /** Read an existing build output folder instead of building. Uses source maps. */
  dir?: string;
  /** Ignore the cache and build again. */
  noCache?: boolean;
  /** Called with short progress messages. */
  onStatus?: (message: string) => void;
  /** Where the build goes. Defaults to a folder in node_modules/.cache/bloatless. */
  outDir?: string;
  /** An esbuild metafile to read after running the build script. Also settable in config. */
  metafile?: string;
}

export interface MapResult {
  project: Project;
  map: ModuleMap;
  fromCache: boolean;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', 'coverage', '.cache', '.turbo', '.vite']);

const BUILD_MARKER = '.bloatless-build';

/** True when the build folder still holds the build the map describes. Later builds reuse the folder. */
export function buildIsCurrent(map: ModuleMap): boolean {
  if (!map.outDir || !existsSync(map.outDir)) return false;
  if (!map.buildKey) return true;
  try {
    return readFileSync(join(map.outDir, BUILD_MARKER), 'utf8') === map.buildKey;
  } catch {
    return false;
  }
}

export function cacheDir(root: string): string {
  return join(root, 'node_modules', '.cache', 'bloatless');
}

/** The cached module map of a commit, used as verify's "before" build. */
export function baselinePath(root: string, sha: string): string {
  return join(cacheDir(root), `base-${sha}.json`);
}

/**
 * A cheap fingerprint of everything that changes the build: config files by
 * content, source files by size and modified time.
 */
export function fingerprint(project: Project, extra: string): string {
  const hash = createHash('sha256');
  hash.update(`${VERSION}\n${project.bundler}\n${extra}\n`);
  for (const f of project.configFiles) hash.update(f + '\n').update(readFileSync(f));
  let count = 0;
  const walk = (dir: string) => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (count > 50_000) return;
      if (SKIP_DIRS.has(name) || name.startsWith('.')) continue;
      const p = join(dir, name);
      const st = statSync(p, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) walk(p);
      else {
        count++;
        hash.update(`${p}\n${st.size}\n${st.mtimeMs}\n`);
      }
    }
  };
  walk(project.root);
  return hash.digest('hex').slice(0, 16);
}

/**
 * Some bundlers print their build log to stdout, which would corrupt --json
 * output and the MCP server's message stream. While a build runs, stdout goes
 * to stderr instead.
 */
async function withStdoutOnStderr<T>(run: () => Promise<T>): Promise<T> {
  const original = process.stdout.write;
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
  try {
    return await run();
  } finally {
    process.stdout.write = original;
  }
}

export async function buildModuleMap(dir: string, options: MapOptions = {}): Promise<MapResult> {
  return withStdoutOnStderr(() => buildModuleMapInner(dir, options));
}

async function buildModuleMapInner(dir: string, options: MapOptions): Promise<MapResult> {
  const project = detectProject(dir);
  const status = options.onStatus ?? (() => {});
  const cache = cacheDir(project.root);
  const key = options.dir ? undefined : fingerprint(project, options.metafile ?? '');
  const cached = key ? join(cache, `map-${key}.json`) : undefined;

  if (cached && !options.noCache && existsSync(cached)) {
    const map: ModuleMap = JSON.parse(readFileSync(cached, 'utf8'));
    const git = gitInfo(project.root);
    if (git?.clean && !existsSync(baselinePath(project.root, git.head))) {
      writeFileSync(baselinePath(project.root, git.head), JSON.stringify(map));
    }
    return { project, map, fromCache: true };
  }

  const metafile = options.metafile ?? loadConfig(project.root).metafile;
  let map: ModuleMap;
  let ownOutDir: string | undefined;
  if (metafile) {
    status(`Running "${project.packageManager} run build"`);
    runBuildScript(project);
    map = esbuildAdapter(project.root, resolve(project.root, metafile));
  } else if (options.dir) {
    status('Reading source maps');
    map = sourcemapAdapter(project.root, resolve(project.root, options.dir));
    map.outDir = resolve(project.root, options.dir);
  } else {
    const outDir = options.outDir ?? join(cache, `build-${project.bundler}`);
    mkdirSync(cache, { recursive: true });
    ownOutDir = outDir;
    if (project.bundler === 'vite') {
      status('Building with Vite');
      map = await viteAdapter(project.root, outDir);
    } else if (project.bundler === 'webpack' || project.bundler === 'rspack') {
      status(`Building with ${project.bundler === 'rspack' ? 'Rspack' : 'webpack'}`);
      map = await webpackAdapter(project.root, outDir, project.bundler, project.bundlerConfig);
    } else if (project.bundler === 'rsbuild') {
      status('Building with Rsbuild');
      map = await rsbuildAdapter(project.root, outDir, project.bundlerConfig);
    } else if (project.bundler === 'next') {
      throw new Error(
        'Next.js support is coming in a later release. For now, try Vercel\'s /next-bundle-optimizer, or run: bloatless --dir .next/static',
      );
    } else {
      status(`Running "${project.packageManager} run build"`);
      runBuildScript(project);
      const out = guessOutDir(project.root);
      if (!out) throw new Error('Built the app but couldn\'t find the output folder. Run: bloatless --dir <output folder>');
      map = sourcemapAdapter(project.root, out);
      ownOutDir = undefined;
      map.outDir = out;
    }
  }

  if (ownOutDir) {
    map.outDir = ownOutDir;
    map.buildKey = key ?? `unkeyed-${Date.now()}`;
    writeFileSync(join(ownOutDir, BUILD_MARKER), map.buildKey);
  }
  if (cached) {
    mkdirSync(cache, { recursive: true });
    writeFileSync(cached, JSON.stringify(map));
    // A build of a clean checkout doubles as the "before" build for verify.
    const git = gitInfo(project.root);
    if (git?.clean) writeFileSync(baselinePath(project.root, git.head), JSON.stringify(map));
  }
  return { project, map, fromCache: false };
}
