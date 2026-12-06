import { existsSync } from 'node:fs';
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
