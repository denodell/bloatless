import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sourcemapAdapter } from './adapters/sourcemap.ts';
import { viteAdapter } from './adapters/vite.ts';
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
}

export interface MapResult {
  project: Project;
  map: ModuleMap;
  fromCache: boolean;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', 'coverage', '.cache', '.turbo', '.vite']);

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

export async function buildModuleMap(dir: string, options: MapOptions = {}): Promise<MapResult> {
  const project = detectProject(dir);
  const status = options.onStatus ?? (() => {});
  const cache = cacheDir(project.root);
  const key = options.dir ? undefined : fingerprint(project, '');
  const cached = key ? join(cache, `map-${key}.json`) : undefined;

  if (cached && !options.noCache && existsSync(cached)) {
    const map: ModuleMap = JSON.parse(readFileSync(cached, 'utf8'));
    const git = gitInfo(project.root);
    if (git?.clean && !existsSync(baselinePath(project.root, git.head))) {
      writeFileSync(baselinePath(project.root, git.head), JSON.stringify(map));
    }
    return { project, map, fromCache: true };
  }

  let map: ModuleMap;
  if (options.dir) {
    status('Reading source maps');
    map = sourcemapAdapter(project.root, resolve(project.root, options.dir));
  } else {
    const outDir = options.outDir ?? join(cache, `build-${project.bundler}`);
    mkdirSync(cache, { recursive: true });
    if (project.bundler === 'vite') {
      status('Building with Vite');
      map = await viteAdapter(project.root, outDir);
    } else if (project.bundler === 'webpack') {
      status('Building with webpack');
      map = await webpackAdapter(project.root, outDir);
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
    }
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
