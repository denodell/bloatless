import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findSondaReport, sondaAdapter } from './adapters/sonda.ts';
import { loadConfig } from './config.ts';
import { detectProject, runBuildScript, type Project } from './detect.ts';
import type { ModuleMap } from './types.ts';
import { VERSION } from './version.ts';
import { gitInfo } from './git.ts';

export interface MapOptions {
  /** Ignore the cache and build again. */
  noCache?: boolean;
  /** Called with short progress messages. */
  onStatus?: (message: string) => void;
  /** Where to keep a copy of the built pages for the browser check. Defaults to a folder in node_modules/.cache/bloatless. */
  outDir?: string;
  /** A Sonda report, or the folder Sonda writes them to. Also settable in config. Defaults to .sonda. */
  sonda?: string;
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
  hash.update(`${VERSION}\n${extra}\n`);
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
 * Build scripts print their logs to stdout, which would corrupt --json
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
  const sonda = options.sonda ?? loadConfig(project.root).sonda ?? '.sonda';
  const key = fingerprint(project, sonda);
  const cached = join(cache, `map-${key}.json`);

  if (!options.noCache && existsSync(cached)) {
    const map: ModuleMap = JSON.parse(readFileSync(cached, 'utf8'));
    const git = gitInfo(project.root);
    if (git?.clean && !existsSync(baselinePath(project.root, git.head))) {
      writeFileSync(baselinePath(project.root, git.head), JSON.stringify(map));
    }
    return { project, map, fromCache: true };
  }

  if (!project.hasSonda && !options.sonda && !loadConfig(project.root).sonda) throw new Error(setupHelp(project));
  status(`Running "${project.packageManager} run build"`);
  const started = Date.now() - 1000;
  runBuildScript(project);
  const report = findSondaReport(project.root, sonda, started);
  if (!report) throw new Error(`The build didn't write a Sonda report to ${sonda}. ${setupHelp(project, true)}`);
  const map = sondaAdapter(project.root, report);

  // The build output may be replaced by the next build, or deleted with a temporary checkout,
  // so the browser check loads a copy.
  if (map.outDir && existsSync(map.outDir)) {
    const copy = options.outDir ?? join(cache, 'build');
    rmSync(copy, { recursive: true, force: true });
    mkdirSync(copy, { recursive: true });
    cpSync(map.outDir, copy, { recursive: true });
    map.outDir = copy;
    map.buildKey = key;
    writeFileSync(join(copy, BUILD_MARKER), key);
  }

  mkdirSync(cache, { recursive: true });
  writeFileSync(cached, JSON.stringify(map));
  // A build of a clean checkout doubles as the "before" build for verify.
  const git = gitInfo(project.root);
  if (git?.clean) writeFileSync(baselinePath(project.root, git.head), JSON.stringify(map));
  return { project, map, fromCache: false };
}

const SETUP: Record<string, string> = {
  next: "import Sonda from 'sonda/next' in next.config.ts, wrap your config with Sonda({ format: ['html', 'json'], open: false }), set productionBrowserSourceMaps: true, and build with \"next build --webpack\"",
  nuxt: "add Sonda({ format: ['html', 'json'], open: false }) from 'sonda/nuxt' to modules in nuxt.config.ts, and set sourcemap: { client: true }",
  astro: "add Sonda({ format: ['html', 'json'], open: false }) from 'sonda/astro' to integrations in astro.config.mjs, and set vite.build.sourcemap: true",
  sveltekit: "add Sonda({ format: ['html', 'json'], open: false }) from 'sonda/sveltekit' to plugins in vite.config.ts, and set build.sourcemap: true",
  angular: "set statsJson: true and sourceMap: { scripts: true } in angular.json, and change your build script to \"ng build && sonda-angular --format=json --no-open\"",
};

function setupHelp(project: Project, installed = false): string {
  const steps = project.framework ? SETUP[project.framework] : "add Sonda's plugin for your bundler with format: ['html', 'json'] and open: false, and enable source maps";
  const start = installed ? 'Check that Sonda is set up' : `Bloatless measures builds with Sonda (sonda.dev). Install it with "${project.packageManager} add -D sonda"`;
  return `${start}: ${steps}. Setup for each bundler and framework: https://sonda.dev/getting-started.html`;
}
