import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';

/** The folder a package is installed in, walking up so monorepo installs at the root are found. */
export function findInstalledPackage(root: string, name: string): string | undefined {
  let dir = resolve(root);
  for (;;) {
    const candidate = join(dir, 'node_modules', name, 'package.json');
    if (existsSync(candidate)) return dirname(candidate);
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Imports a package installed in the project, rather than one installed with the harness. Undefined when it isn't installed or won't load. */
export async function importPackage(root: string, name: string, subpath = '.'): Promise<any | undefined> {
  const dir = findInstalledPackage(root, name);
  if (!dir) return undefined;
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const exp = pkg.exports?.[subpath] ?? (subpath === '.' ? pkg.exports : undefined);
    const pick = (e: any): string | undefined =>
      typeof e === 'string' ? e : e ? (pick(e.import) ?? pick(e.node) ?? pick(e.default)) : undefined;
    const entry = pick(exp) ?? (subpath === '.' ? (pkg.module ?? pkg.main ?? 'index.js') : undefined);
    if (!entry) return undefined;
    return await import(pathToFileURL(join(dir, entry)).href);
  } catch {
    return undefined;
  }
}

const CHROME_PATHS = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

/** Chrome or Chromium on this machine: CHROME_PATH or JANKLESS_CHROME_PATH, then the usual install locations. */
export function chromePath(): string | undefined {
  return process.env.CHROME_PATH ?? process.env.JANKLESS_CHROME_PATH ?? CHROME_PATHS.find(existsSync);
}
