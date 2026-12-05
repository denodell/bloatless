import { createRequire } from 'node:module';

/** e18e's module-replacements lists, used as data. Improvements belong upstream. */
interface Mapping {
  moduleName: string;
  replacements: string[];
  url?: { type: string; id: string };
}

interface Replacement {
  id: string;
  type: string;
  replacementModule?: string;
}

interface Manifest {
  mappings: Record<string, Mapping>;
  replacements: Record<string, Replacement>;
}

let manifests: Manifest[] | undefined;

function load(): Manifest[] {
  if (manifests) return manifests;
  const require = createRequire(import.meta.url);
  manifests = ['preferred', 'native', 'micro-utilities'].map(
    (name) => require(`module-replacements/manifests/${name}.json`) as Manifest,
  );
  return manifests;
}

export interface ReplacementAdvice {
  /** Plain-words list of options, e.g. "day.js, date-fns, luxon, or native Date". */
  options: string;
  url?: string;
}

export function replacementFor(packageName: string): ReplacementAdvice | undefined {
  const all = load();
  const mapping = all.map((m) => m.mappings[packageName]).find(Boolean);
  if (!mapping) return undefined;

  const packages: string[] = [];
  const native: string[] = [];
  let snippet = false;
  let removal = false;
  for (const id of mapping.replacements) {
    const r = all.map((m) => m.replacements[id]).find(Boolean);
    if (!r) continue;
    if (r.type === 'native') native.push(r.id);
    else if (r.type === 'documented') packages.push(r.replacementModule ?? r.id);
    else if (r.type === 'removal') removal = true;
    else snippet = true;
  }

  const parts = [...packages];
  if (native.length) parts.push(`native ${native.join(' or ')}`);
  if (snippet) parts.push('a one-line native snippet');
  if (removal) parts.push('plain JavaScript with no package');
  if (parts.length === 0) return undefined;

  return { options: joinOr(parts), url: urlFor(mapping.url) };
}

function joinOr(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? '';
  return `${parts.slice(0, -1).join(', ')} or ${parts.at(-1)}`;
}

function urlFor(url: Mapping['url']): string | undefined {
  if (!url) return undefined;
  if (url.type === 'e18e') return `https://e18e.dev/docs/replacements/${url.id}`;
  if (url.type === 'mdn') return `https://developer.mozilla.org/en-US/docs/${url.id}`;
  return undefined;
}
