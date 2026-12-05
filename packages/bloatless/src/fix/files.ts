import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', 'coverage', '.cache', '.turbo', '.vite', '.svelte-kit', '.nuxt']);
const SOURCE = /\.(?:[mc]?[jt]sx?|vue|svelte|astro)$/;

/**
 * Source files in the project that mention a package. Codemods change all of
 * them, not just the ones in the bundle, so removing the package doesn't break
 * a test or a script that still uses it.
 */
export function filesMentioning(root: string, pkg: string): string[] {
  const needle = new RegExp(String.raw`['"]${pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[/.][^'"]*)?['"]`);
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (SKIP.has(name) || name.startsWith('.')) continue;
      const p = join(dir, name);
      const st = statSync(p, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) walk(p);
      else if (SOURCE.test(name) && st.size < 2_000_000 && needle.test(readFileSync(p, 'utf8'))) {
        out.push(relative(root, p).split(sep).join('/'));
      }
    }
  };
  walk(root);
  return out;
}
