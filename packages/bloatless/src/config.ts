import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Config {
  /** Compressed first-load bytes allowed per page. "*" applies to pages without their own budget. */
  budgets: Record<string, number>;
  /** For esbuild: where the build writes its metafile, relative to the project. */
  metafile?: string;
  /** Interactions verify times in Chrome, before and after a change. */
  interactions: Interaction[];
}

export type InteractionStep = { click: string } | { hover: string } | { type: [selector: string, text: string] } | { press: string } | { wait: number };

export interface Interaction {
  /** The page to open, such as "/". */
  page: string;
  /** What people call it, such as "Open the editor". */
  name: string;
  steps: InteractionStep[];
  /** A selector that appears when the interaction has finished, such as ".editor". */
  waitFor?: string;
  /** The slowest this interaction may take on Fast 3G. When set, it only fails verify above this, however much slower it got. */
  maxMs?: number;
}

/**
 * Settings live in a "bloatless" key in package.json, or in bloatless.config.json:
 *
 *   "bloatless": { "budgets": { "/": "150 KB", "*": "200 KB" } }
 */
export function loadConfig(root: string): Config {
  let raw: any;
  const file = join(root, 'bloatless.config.json');
  if (existsSync(file)) {
    raw = parseJson(file);
  } else {
    raw = parseJson(join(root, 'package.json'))?.bloatless;
  }
  const budgets: Record<string, number> = {};
  for (const [page, value] of Object.entries(raw?.budgets ?? {})) {
    const bytes = parseSize(value);
    if (bytes === undefined) throw new Error(`The budget for "${page}" isn't a size bloatless understands: ${JSON.stringify(value)}. Use a number of bytes or a string like "150 KB".`);
    budgets[page] = bytes;
  }
  const metafile = typeof raw?.metafile === 'string' ? raw.metafile : undefined;
  const interactions = parseInteractions(raw?.browser?.interactions);
  return metafile ? { budgets, metafile, interactions } : { budgets, interactions };
}

function parseInteractions(value: unknown): Interaction[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('"browser.interactions" should be a list of interactions.');
  return value.map((it: any, i) => {
    const where = `browser.interactions[${i}]`;
    if (typeof it?.name !== 'string' || !Array.isArray(it?.steps) || it.steps.length === 0) {
      throw new Error(`${where} needs a "name" and at least one step in "steps".`);
    }
    const steps = it.steps.map((step: any, j: number) => {
      const ok =
        typeof step?.click === 'string' ||
        typeof step?.hover === 'string' ||
        typeof step?.press === 'string' ||
        typeof step?.wait === 'number' ||
        (Array.isArray(step?.type) && step.type.length === 2);
      if (!ok) throw new Error(`${where}.steps[${j}] should be one of { "click": selector }, { "hover": selector }, { "type": [selector, text] }, { "press": key } or { "wait": ms }.`);
      return step as InteractionStep;
    });
    return {
      page: typeof it.page === 'string' ? it.page : '/',
      name: it.name,
      steps,
      ...(typeof it.waitFor === 'string' ? { waitFor: it.waitFor } : {}),
      ...(typeof it.maxMs === 'number' ? { maxMs: it.maxMs } : {}),
    };
  });
}

function parseJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/** 150000, "150000", "150 KB", "150kb", "1.5 MB". 1 KB is 1000 bytes, the way browsers show sizes. */
export function parseSize(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value !== 'string') return undefined;
  const m = /^\s*([\d.]+)\s*(b|kb|k|mb|m)?\s*$/i.exec(value);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const unit = (m[2] ?? 'b').toLowerCase();
  return Math.round(n * (unit.startsWith('m') ? 1_000_000 : unit.startsWith('k') ? 1000 : 1));
}

export function budgetFor(config: Pick<Config, 'budgets'>, page: string): number | undefined {
  return config.budgets[page] ?? config.budgets['*'];
}
