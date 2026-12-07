import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Brand } from './brand.ts';
import type { StayfastConfig } from './config.ts';
import type { MeasureContext, Measurement, MeasurementPlugin } from './contract.ts';
import { childEnv } from './env.ts';
import { addWorktree, gitInfo, removeWorktree } from './git.ts';
import { detectProject, type Project } from './project.ts';
import { serve } from './browser.ts';

/** What every plugin measured on one version of the app. */
export interface VersionMeasurement {
  commit?: string;
  /** A copy of the built pages, for the Chrome check. */
  site?: string;
  results: Record<string, Measurement>;
  /** The folder each plugin wrote its artifacts to, for explain. */
  dirs: Record<string, string>;
}

export interface MeasureOptions {
  brand: Brand;
  config: StayfastConfig;
  /** Only these plugins. Defaults to the quick ones. */
  plugins?: MeasurementPlugin[];
  noCache?: boolean;
  onStatus?: (message: string) => void;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', '.output', '.svelte-kit', 'coverage', '.cache', '.turbo', '.vite', '.sonda']);
const SITE_DIRS = ['dist', 'build', 'out', '.output/public', 'dist/browser', 'build/client'];

/** One folder per project, so projects that share a node_modules folder never overwrite or prune each other's results. */
export function cacheDir(root: string, brand: Brand): string {
  return join(root, 'node_modules', '.cache', brand.command, createHash('sha256').update(resolve(root)).digest('hex').slice(0, 12));
}

export function quickPlugins(config: StayfastConfig, nightly = false): MeasurementPlugin[] {
  return config.plugins.filter((p) => nightly || p.schedule !== 'nightly');
}

function pluginsKey(plugins: MeasurementPlugin[]): string {
  return plugins.map((p) => p.id).sort().join('+');
}

/** A cheap fingerprint of everything that changes a build: config files by content, source files by size and modified time. */
export function fingerprint(project: Project, extra: string): string {
  const hash = createHash('sha256');
  hash.update(`${extra}\n`);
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
 * Build scripts print their logs to stdout, which would corrupt --json output and the
 * MCP server's message stream. While a version is built and measured, stdout goes to stderr.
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

export function runBuild(project: Project, config: StayfastConfig): void {
  const command = config.app.build;
  if (!command && !project.scripts.build) {
    throw new Error('No "build" script in package.json, and no app.build in the config, so there is no way to build the app.');
  }
  const res = command
    ? spawnSync(command, { cwd: project.root, shell: true, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env: childEnv({ NODE_ENV: 'production' }) })
    : spawnSync(project.packageManager, ['run', 'build'], { cwd: project.root, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env: childEnv({ NODE_ENV: 'production' }) });
  if (res.status !== 0) {
    const tail = (res.stderr || res.stdout || '').trim().split('\n').slice(-8).join('\n');
    throw new Error(`"${command ?? `${project.packageManager} run build`}" failed:\n${tail}`);
  }
}

/** The folder with the built pages: the configured one, or the first common one with an index.html written by this build. */
export function findSite(project: Project, config: StayfastConfig, since: number): string | undefined {
  if (config.app.dir) {
    const dir = join(project.root, config.app.dir);
    return existsSync(join(dir, 'index.html')) ? dir : undefined;
  }
  for (const d of SITE_DIRS) {
    const index = join(project.root, d, 'index.html');
    const st = statSync(index, { throwIfNoEntry: false });
    if (st && st.mtimeMs >= since) return join(project.root, d);
  }
  return undefined;
}

async function measureIn(
  project: Project,
  options: MeasureOptions,
  plugins: MeasurementPlugin[],
  role: 'reference' | 'candidate',
  artifactDir: string,
  siteCopy: string,
  commit?: string,
): Promise<VersionMeasurement> {
  const status = options.onStatus ?? (() => {});
  const { config } = options;
  for (const plugin of plugins) plugin.preflight?.(project.root);
  let build: MeasureContext['build'];
  let site: string | undefined;
  if (plugins.some((p) => p.needs.build || p.needs.app)) {
    status(commit ? `Building ${commit.slice(0, 7)} for comparison` : `Building with "${config.app.build ?? `${project.packageManager} run build`}"`);
    const startedAt = Date.now() - 1000;
    runBuild(project, config);
    const found = findSite(project, config, startedAt);
    if (found) {
      rmSync(siteCopy, { recursive: true, force: true });
      mkdirSync(siteCopy, { recursive: true });
      cpSync(found, siteCopy, { recursive: true });
      site = siteCopy;
    }
    build = { startedAt, ...(found ? { dir: found } : {}) };
  }

  const server = plugins.some((p) => p.needs.app) && site ? await serve(site) : undefined;
  if (plugins.some((p) => p.needs.app) && !server) {
    throw new Error('A plugin needs the running app, but the build has no index.html to serve. Set app.dir in the config to the folder with the built pages.');
  }
  const results: Record<string, Measurement> = {};
  const dirs: Record<string, string> = {};
  try {
    for (const plugin of plugins) {
      if (!plugin.measure) continue;
      const exact = plugin.metrics.every((m) => m.noise === 'exact');
      const pluginDir = join(artifactDir, plugin.id);
      mkdirSync(pluginDir, { recursive: true });
      dirs[plugin.id] = pluginDir;
      results[plugin.id] = await plugin.measure({
        root: project.root,
        version: { role, ...(commit ? { commit } : {}) },
        ...(build ? { build } : {}),
        ...(server ? { url: server.url } : {}),
        journeys: config.journeys,
        runs: exact ? 1 : 5,
        cacheDir: pluginDir,
        status,
      });
    }
  } finally {
    await server?.close();
  }
  return { ...(commit ? { commit } : {}), ...(site ? { site } : {}), results, dirs };
}

/** Measure the code as it is now. A second run with nothing changed comes from the cache. */
export async function measureCurrent(root: string, options: MeasureOptions): Promise<VersionMeasurement & { fromCache: boolean }> {
  return withStdoutOnStderr(async () => {
    const project = detectProject(root, options.brand.command);
    const plugins = options.plugins ?? quickPlugins(options.config);
    const cache = cacheDir(project.root, options.brand);
    const key = fingerprint(project, `${options.brand.version}|${pluginsKey(plugins)}`);
    const file = join(cache, `measure-${key}.json`);
    if (!options.noCache && existsSync(file)) {
      const cached: VersionMeasurement = JSON.parse(readFileSync(file, 'utf8'));
      if (!cached.site || existsSync(cached.site)) return { ...cached, fromCache: true };
    }
    // A copy per fingerprint, so a cached result never points at pages built from other code.
    const result = await measureIn(project, options, plugins, 'candidate', join(cache, 'artifacts', key), join(cache, 'artifacts', key, 'site'));
    mkdirSync(cache, { recursive: true });
    writeFileSync(file, JSON.stringify(result));
    // A clean checkout doubles as the reference for this commit.
    const git = gitInfo(project.root);
    if (git?.clean) saveReference(project.root, options, plugins, git.head, result);
    return { ...result, fromCache: false };
  });
}

function referencePath(root: string, options: MeasureOptions, plugins: MeasurementPlugin[], sha: string): string {
  return join(cacheDir(root, options.brand), `base-${sha}-${createHash('sha256').update(pluginsKey(plugins)).digest('hex').slice(0, 8)}.json`);
}

function saveReference(root: string, options: MeasureOptions, plugins: MeasurementPlugin[], sha: string, result: VersionMeasurement) {
  const site = join(cacheDir(root, options.brand), `site-${sha.slice(0, 12)}`);
  let copy: VersionMeasurement = { ...result, commit: sha };
  if (result.site && existsSync(result.site) && result.site !== site) {
    rmSync(site, { recursive: true, force: true });
    cpSync(result.site, site, { recursive: true });
    copy = { ...copy, site };
  }
  writeFileSync(referencePath(root, options, plugins, sha), JSON.stringify(copy));
}

/** Measure a commit: from the cache, or by building it in a temporary git worktree. */
export async function measureCommit(root: string, sha: string, options: MeasureOptions): Promise<VersionMeasurement> {
  return withStdoutOnStderr(async () => {
    const project = detectProject(root, options.brand.command);
    const plugins = options.plugins ?? quickPlugins(options.config);
    const cached = referencePath(project.root, options, plugins, sha);
    if (!options.noCache && existsSync(cached)) {
      const m: VersionMeasurement = JSON.parse(readFileSync(cached, 'utf8'));
      if (!m.site || existsSync(m.site)) return m;
    }
    const git = gitInfo(project.root);
    if (!git) throw new Error('Comparing with a commit needs a git repository.');
    const scratch = join(tmpdir(), `${options.brand.command}-${createHash('sha256').update(project.root).digest('hex').slice(0, 12)}`);
    const tree = join(scratch, sha.slice(0, 12));
    const cache = cacheDir(project.root, options.brand);
    mkdirSync(scratch, { recursive: true });
    addWorktree(git.top, tree, sha);
    try {
      // Reuse the installed dependencies rather than installing them again.
      const projectDir = git.sub ? join(tree, git.sub) : tree;
      linkIfMissing(join(project.root, 'node_modules'), join(projectDir, 'node_modules'));
      if (git.sub) linkIfMissing(join(git.top, 'node_modules'), join(tree, 'node_modules'));
      let result: VersionMeasurement;
      try {
        result = await measureIn(
          detectProject(projectDir, options.brand.command),
          options,
          plugins,
          'reference',
          join(cache, 'artifacts', `base-${sha.slice(0, 12)}`),
          join(cache, `site-${sha.slice(0, 12)}`),
          sha,
        );
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Couldn't measure ${sha.slice(0, 7)} to compare against: ${why}\n` +
            'If you added or removed packages, the installed dependencies may not match that commit. ' +
            `Running ${options.brand.command} on a clean checkout before you make changes saves a "before" measurement to compare against.`,
        );
      }
      mkdirSync(cache, { recursive: true });
      writeFileSync(cached, JSON.stringify(result));
      pruneOld(cache);
      return result;
    } finally {
      removeWorktree(git.top, tree);
    }
  });
}

/** Keep the three most recent reference sites. */
function pruneOld(cache: string) {
  const old = readdirSync(cache)
    .filter((n) => n.startsWith('site-'))
    .map((n) => join(cache, n))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    .slice(3);
  for (const p of old) rmSync(p, { recursive: true, force: true });
}

function linkIfMissing(target: string, path: string) {
  if (existsSync(target) && !existsSync(path)) symlinkSync(target, path, 'dir');
}
