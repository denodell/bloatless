import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { childEnv } from './env.ts';

export interface Project {
  root: string;
  name: string;
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun';
  scripts: Record<string, string>;
  /** Files whose contents change what gets built. Used for the cache key. */
  configFiles: string[];
  hasSonda: boolean;
  /** Used to give framework-specific setup help. */
  framework?: 'next' | 'nuxt' | 'astro' | 'angular' | 'sveltekit';
}

const LOCKFILES: [string, Project['packageManager']][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
  ['package-lock.json', 'npm'],
];

const CONFIG_NAMES = ['vite', 'webpack', 'rspack', 'rsbuild', 'rolldown', 'next', 'nuxt', 'astro', 'svelte'];
const CONFIG_FILES = [
  ...CONFIG_NAMES.flatMap((n) => ['js', 'mjs', 'cjs', 'ts', 'mts'].map((e) => `${n}.config.${e}`)),
  'angular.json', 'babel.config.js', '.babelrc', '.browserslistrc', 'tsconfig.json', 'package.json',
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

  const scripts: Record<string, string> = pkg.scripts ?? {};
  const framework = deps.next ? 'next' : deps.nuxt ? 'nuxt' : deps.astro ? 'astro' : deps['@angular/core'] ? 'angular' : deps['@sveltejs/kit'] ? 'sveltekit' : undefined;
  const lock = findLockfile(root);
  return {
    root,
    name: typeof pkg.name === 'string' ? pkg.name : 'this project',
    packageManager: lock?.[1] ?? 'npm',
    scripts,
    hasSonda: Boolean(deps.sonda),
    ...(framework ? { framework } : {}),
    configFiles: [...CONFIG_FILES.map((f) => join(root, f)), ...(lock ? [lock[0]] : [])].filter(existsSync),
  };
}

/** Run the project's own build script, which writes the Sonda report. */
export function runBuildScript(project: Project): void {
  if (!project.scripts.build) {
    throw new Error('No "build" script in package.json. Bloatless runs it to get a fresh Sonda report.');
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
