import type { Unit } from './contract.ts';

/** "118 KB", "4.2 KB", "830 B". Compressed sizes, so 1 KB = 1000 bytes like browsers show. */
export function kb(bytes: number): string {
  if (Math.abs(bytes) < 1000) return `${Math.round(bytes)} B`;
  const k = bytes / 1000;
  return Math.abs(k) < 10 ? `${k.toFixed(1)} KB` : `${Math.round(k)} KB`;
}

export function formatValue(value: number, unit: Unit): string {
  switch (unit) {
    case 'bytes':
      return kb(value);
    case 'ms':
      return `${Math.round(value)} ms`;
    case '%':
      return `${Math.round(value * 10) / 10}%`;
    case 'count/pass':
      return `${Math.round(value * 100) / 100}/pass`;
    case 'score':
      return `${Math.round(value * 1000) / 1000}`;
    default:
      return `${Math.round(value)}`;
  }
}

export function formatDelta(delta: number, unit: Unit, minus = '-'): string {
  if (delta === 0) return '0';
  const text = formatValue(Math.abs(delta), unit);
  return delta < 0 ? `${minus}${text}` : `+${text}`;
}

export function median(samples: number[]): number {
  if (samples.length === 0) return NaN;
  const s = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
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

export function list(items: string[]): string {
  return items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : (items[0] ?? '');
}
