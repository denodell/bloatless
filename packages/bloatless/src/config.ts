import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Config {
  /** Compressed first-load bytes allowed per page. "*" applies to pages without their own budget. */
  budgets: Record<string, number>;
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
  return { budgets };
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

export function budgetFor(config: Config, page: string): number | undefined {
  return config.budgets[page] ?? config.budgets['*'];
}
