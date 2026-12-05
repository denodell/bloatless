import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { findWebpackConfig } from './adapters/webpack.ts';
import { childEnv } from './env.ts';

export type BundlerKind = 'vite' | 'webpack' | 'rspack' | 'next' | 'unknown';

export interface Project {
  root: string;
  name: string;
  bundler: BundlerKind;
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun';
  scripts: Record<string, string>;
  /** Files whose contents change what gets built. Used for the cache key. */
  configFiles: string[];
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
  'babel.config.js', '.babelrc', '.browserslistrc', 'tsconfig.json', 'package.json',
];

export function detectProject(dir: string): Project {
  const root = resolve(dir);
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) {
    throw new Error(`No package.json in ${root}. Run bloatless from your project folder.`);
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };

  let bundler: BundlerKind = 'unknown';
  if (deps.next) bundler = 'next';
  else if (deps.vite || deps['rolldown-vite']) bundler = 'vite';
  else if ((deps['@rspack/core'] || deps['@rspack/cli']) && findWebpackConfig(root, 'rspack')) bundler = 'rspack';
  else if (deps.webpack && findWebpackConfig(root)) bundler = 'webpack';

  const lock = LOCKFILES.find(([f]) => existsSync(join(root, f)));
  return {
    root,
    name: typeof pkg.name === 'string' ? pkg.name : 'this project',
    bundler,
    packageManager: lock?.[1] ?? 'npm',
    scripts: pkg.scripts ?? {},
    configFiles: [...CONFIG_GLOBS, ...(lock ? [lock[0]] : [])].map((f) => join(root, f)).filter(existsSync),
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
