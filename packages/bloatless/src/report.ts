import { kb } from './format.ts';
import type { Report } from './types.ts';

export interface TerminalOptions {
  all?: boolean;
  /** How many findings to show before "+ N smaller findings". */
  top?: number;
  width?: number;
  color?: boolean;
}

const BUNDLER_NAMES: Record<string, string> = { vite: 'Vite', webpack: 'webpack', 'source maps': 'source maps' };

export function formatTerminal(report: Report, options: TerminalOptions = {}): string {
  const width = Math.max(60, Math.min(options.width ?? 80, 100));
  const color = options.color ?? false;
  const bold = (s: string) => (color ? `\x1b[1m${s}\x1b[22m` : s);
  const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[22m` : s);
  const accent = (s: string) => (color ? `\x1b[36m${s}\x1b[39m` : s);

  const out: string[] = [];
  const bundler = BUNDLER_NAMES[report.bundler] ?? report.bundler;
  const version = report.bundlerVersion ? ` ${report.bundlerVersion}` : '';
  const pageWord = report.pages.length === 1 ? 'page' : 'pages';
  out.push(bold('Bloatless') + dim(` · ${bundler}${version} · ${report.pages.length} ${pageWord}`), '');

  out.push(bold('First-load JavaScript') + dim(' (brotli)'));
  const shownPages = [...report.pages].sort((a, b) => b.compressedBytes - a.compressedBytes).slice(0, 8);
  const nameWidth = Math.min(40, Math.max(...shownPages.map((p) => p.name.length), 4));
  for (const p of shownPages) {
    out.push(`  ${truncate(p.name, nameWidth).padEnd(nameWidth)}  ${kb(p.compressedBytes).padStart(7)}`);
  }
  if (report.pages.length > shownPages.length) out.push(dim(`  + ${report.pages.length - shownPages.length} more pages`));
  out.push('');

  if (report.findings.length === 0) {
    out.push('No findings worth fixing. Nice work.');
    return finish(out, report, dim);
  }

  const top = options.all ? report.findings.length : (options.top ?? 3);
  const shown = report.findings.slice(0, top);
  const col = width - 12;
  out.push(bold('Top findings'.padEnd(col + 1)) + dim('saves about'));
  shown.forEach((f, i) => {
    const num = String(i + 1).padStart(2);
    const titleLines = wrap(f.title, col - 4);
    out.push(`${num}  ${(titleLines[0] ?? '').padEnd(col - 4)}${kb(f.savings).padStart(10)}`);
    for (const l of titleLines.slice(1)) out.push(`    ${l}`);
    for (const l of wrap(f.detail, col - 4)) out.push(dim(`    ${l}`));
    wrap(f.fix, col - 7).forEach((l, j) => out.push(j === 0 ? `    -> ${l}` : `       ${l}`));
    const more = [f.hint, f.url].filter(Boolean).join('  ');
    if (more) out.push(accent(`    ${more}`));
    if (f.pages.length > 1) out.push(dim(`    Pages: ${f.pages.slice(0, 5).join(', ')}${f.pages.length > 5 ? ', ...' : ''}`));
    out.push('');
  });

  const rest = report.findings.length - shown.length;
  if (rest > 0) out.push(dim(`+ ${rest} smaller finding${rest === 1 ? '' : 's'} (bloatless --all)`), '');

  const first = report.findings[0]!;
  const next = first.hint ? `${first.hint}, or ask your agent to fix finding 1` : 'ask your agent to fix finding 1';
  out.push(`Next: ${next}`);
  return finish(out, report, dim);
}

function finish(out: string[], report: Report, dim: (s: string) => string): string {
  if (report.notes.length) {
    out.push('');
    for (const n of report.notes) out.push(dim(`Note: ${n}`));
  }
  return out.join('\n');
}

export function wrap(text: string, width: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    if (!line) line = w;
    else if (line.length + 1 + w.length <= width) line += ' ' + w;
    else {
      lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + '…';
}
