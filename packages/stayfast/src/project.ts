import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface Project {
  root: string;
  name: string;
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun';
  scripts: Record<string, string>;
  /** Dependencies and dev dependencies, by name. */
  deps: Record<string, string>;
  /** Files whose contents change what gets built. Used for the cache key. */
  configFiles: string[];
  /** package.json, parsed. */
  pkg: Record<string, any>;
}

const LOCKFILES: [string, Project['packageManager']][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
  ['package-lock.json', 'npm'],
];

const CONFIG_NAMES = ['vite', 'webpack', 'rspack', 'rsbuild', 'rolldown', 'next', 'nuxt', 'astro', 'svelte', 'stayfast'];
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

export function detectProject(dir: string, command = 'stayfast'): Project {
  const root = resolve(dir);
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) throw new Error(`No package.json in ${root}. Run ${command} from your project folder.`);
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const lock = findLockfile(root);
  return {
    root,
    name: typeof pkg.name === 'string' ? pkg.name : 'this project',
    packageManager: lock?.[1] ?? 'npm',
    scripts: pkg.scripts ?? {},
    deps: { ...pkg.dependencies, ...pkg.devDependencies },
    configFiles: [...CONFIG_FILES.map((f) => join(root, f)), ...(lock ? [lock[0]] : [])].filter(existsSync),
    pkg,
  };
}
