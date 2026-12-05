import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { findWebpackConfig } from './adapters/webpack.ts';
import { childEnv } from './env.ts';

export type BundlerKind = 'vite' | 'webpack' | 'rspack' | 'rsbuild' | 'next' | 'unknown';

export interface Project {
  root: string;
  name: string;
  bundler: BundlerKind;
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun';
  scripts: Record<string, string>;
  /** Files whose contents change what gets built. Used for the cache key. */
  configFiles: string[];
  /** The bundler's config file, when the build script names one with --config. */
  bundlerConfig?: string;
}

const EXTS = ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts'];
const configIn = (root: string, name: string) => EXTS.map((e) => join(root, `${name}.config.${e}`)).find(existsSync);

/** A config file named in the build script, such as "rsbuild build --config ../../rsbuild.config.ts". */
export function configFromScript(script: string | undefined, root: string): { tool: string; path: string } | undefined {
  if (!script) return undefined;
  const m = /\b(webpack(?:-cli)?|rspack|rsbuild|vite)\b[^&|;]*?(?:--config|-c)[ =]+(['"]?)([^\s'"]+)\2/.exec(script);
  if (!m) return undefined;
  return { tool: m[1]!.replace('-cli', ''), path: resolve(root, m[3]!) };
}

const LOCKFILES: [string, Project['packageManager']][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
  ['package-lock.json', 'npm'],
];

const CONFIG_GLOBS = [
  'vite.config.js', 'vite.config.mjs', 'vite.config.cjs', 'vite.config.ts', 'vite.config.mts',
  'webpack.config.js', 'webpack.config.mjs', 'webpack.config.cjs', 'webpack.config.ts',
  'rspack.config.js', 'rspack.config.mjs', 'rspack.config.cjs', 'rspack.config.ts',
  'next.config.js', 'next.config.mjs', 'next.config.ts',
  'rsbuild.config.js', 'rsbuild.config.mjs', 'rsbuild.config.ts', 'rsbuild.config.mts',
  'babel.config.js', '.babelrc', '.browserslistrc', 'tsconfig.json', 'package.json',
];

/** The nearest lockfile, walking up, since a monorepo app keeps it at the repo root. */
function findLockfile(root: string): [string, Project['packageManager']] | undefined {
  for (let dir = root; ; ) {
    const found = LOCKFILES.find(([f]) => existsSync(join(dir, f)));
    if (found) return [join(dir, found[0]), found[1]];
    if (existsSync(join(dir, '.git'))) return undefined;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function detectProject(dir: string): Project {
  const root = resolve(dir);
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) {
    throw new Error(`No package.json in ${root}. Run bloatless from your project folder.`);
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };

  // Go by the config file the app has, so an app that lists several bundlers, or a monorepo
  // app whose bundler is installed at the root, is still built with the right one.
  const scripts: Record<string, string> = pkg.scripts ?? {};
  const named = configFromScript(scripts.build, root);
  let bundler: BundlerKind = 'unknown';
  if (deps.next || configIn(root, 'next')) bundler = 'next';
  else if (named) bundler = named.tool as BundlerKind;
  else if (configIn(root, 'rsbuild')) bundler = 'rsbuild';
  else if (configIn(root, 'vite')) bundler = 'vite';
  else if (findWebpackConfig(root, 'rspack')) bundler = 'rspack';
  else if (findWebpackConfig(root)) bundler = 'webpack';
  else if (deps.vite || deps['rolldown-vite']) bundler = 'vite';

  const lock = findLockfile(root);
  return {
    root,
    name: typeof pkg.name === 'string' ? pkg.name : 'this project',
    bundler,
    packageManager: lock?.[1] ?? 'npm',
    scripts,
    configFiles: [...CONFIG_GLOBS.map((f) => join(root, f)), ...(lock ? [lock[0]] : [])].filter(existsSync).concat(named && existsSync(named.path) ? [named.path] : []),
    ...(named ? { bundlerConfig: named.path } : {}),
  };
}

/** Run the project's own build script, for bundlers bloatless can't drive directly. */
export function runBuildScript(project: Project): void {
  if (!project.scripts.build) {
    throw new Error('No "build" script in package.json. Build your app, then run: bloatless --dir <output folder>');
  }
  const res = spawnSync(project.packageManager, ['run', 'build'], {
    cwd: project.root,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    env: childEnv({ NODE_ENV: 'production', GENERATE_SOURCEMAP: 'true' }),
  });
  if (res.status !== 0) {
    const tail = (res.stderr || res.stdout || '').trim().split('\n').slice(-8).join('\n');
    throw new Error(`"${project.packageManager} run build" failed:\n${tail}`);
  }
}

/** Common output folder names, in the order bloatless looks for them. */
export function guessOutDir(root: string): string | undefined {
  return ['dist', 'build', 'out', 'public/build'].map((d) => join(root, d)).find(existsSync);
}
