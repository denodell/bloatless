import { kb } from './format.ts';
import type { CheckResult } from './checks-run.ts';
import type { Report } from './types.ts';
import type { VerifyResult } from './verify.ts';

export interface TerminalOptions {
  all?: boolean;
  /** How many findings to show before "+ N smaller findings". */
  top?: number;
  width?: number;
  color?: boolean;
  /** Budgets to show next to each page. */
  budgets?: Record<string, number>;
}

const BUNDLER_NAMES: Record<string, string> = {
  vite: 'Vite', webpack: 'webpack', rspack: 'Rspack', rollup: 'Rollup', rolldown: 'Rolldown', esbuild: 'esbuild',
  next: 'Next.js', nuxt: 'Nuxt', astro: 'Astro', sveltekit: 'SvelteKit', angular: 'Angular',
};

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
  const budgets = options.budgets ?? {};
  for (const p of shownPages) {
    const budget = budgets[p.name] ?? budgets['*'];
    let note = '';
    if (budget !== undefined) {
      note = p.compressedBytes > budget ? `  over its ${kb(budget)} budget` : dim(`  budget ${kb(budget)}`);
      if (p.compressedBytes > budget && color) note = `\x1b[31m${note}\x1b[39m`;
    }
    out.push(`  ${truncate(p.name, nameWidth).padEnd(nameWidth)}  ${kb(p.compressedBytes).padStart(7)}${note}`);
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

export function formatVerify(result: VerifyResult, options: { color?: boolean } = {}): string {
  const color = options.color ?? false;
  const bold = (s: string) => (color ? `\x1b[1m${s}\x1b[22m` : s);
  const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[22m` : s);
  const good = (s: string) => (color ? `\x1b[32m${s}\x1b[39m` : s);
  const bad = (s: string) => (color ? `\x1b[31m${s}\x1b[39m` : s);

  const out: string[] = [];
  out.push(bold('Bloatless verify') + dim(` · against ${result.base.ref} (${result.base.sha.slice(0, 7)})`), '');
  if (result.unchanged) {
    out.push(result.verdict);
    return out.join('\n');
  }

  out.push(bold('First-load JavaScript') + dim(' (brotli)'));
  const nameWidth = Math.min(40, Math.max(4, ...result.pages.map((p) => p.name.length)));
  for (const p of result.pages) {
    const before = p.before === undefined ? 'new' : kb(p.before);
    const after = p.after === undefined ? 'gone' : kb(p.after);
    const delta = p.before === undefined || p.after === undefined ? '' : signed(p.delta);
    const shown = p.delta < 0 ? good(delta) : p.delta > 0 ? bad(delta) : dim('same');
    const over = result.overBudget.find((o) => o.name === p.name);
    const budget =
      p.budget === undefined
        ? ''
        : over
          ? bad(`  over its ${kb(p.budget)} budget`)
          : p.after !== undefined && p.after > p.budget
            ? dim(`  over its ${kb(p.budget)} budget, but no bigger than before`)
            : dim(`  budget ${kb(p.budget)}`);
    out.push(`  ${p.name.padEnd(nameWidth)}  ${before.padStart(7)} -> ${after.padEnd(7)} ${delta ? shown : ''}${budget}`.trimEnd());
  }
  out.push('');

  if (result.fixed.length) {
    out.push(bold('Fixed'));
    for (const f of result.fixed) out.push(good(`  ${f.title}`));
    out.push('');
  }
  if (result.added.length) {
    out.push(bold('New'));
    for (const f of result.added) out.push(bad(`  ${f.title}`));
    out.push('');
  }

  out.push(`Tests   ${describeCheck(result.tests, good, bad, dim)}`);
  out.push(`Types   ${describeCheck(result.types, good, bad, dim)}`);
  const b = result.browser;
  if (b.status === 'skipped') {
    out.push(`Chrome  ${dim(`skipped. ${b.note ?? ''}`.trim())}`);
  } else {
    const errors = b.pages.flatMap((p) => p.newErrors.map((e) => `${p.page}: ${e}`));
    out.push(`Chrome  ${errors.length ? bad(`${errors.length} new error${errors.length === 1 ? '' : 's'}`) : good(`${b.pages.length} page${b.pages.length === 1 ? '' : 's'} loaded with no new errors`)}`);
    for (const e of errors.slice(0, 5)) out.push(bad(`        ${e}`));
    for (const i of b.interactions) {
      if (i.error) {
        out.push(`        ${bad(`"${i.name}" couldn't run: ${i.error}`)}`);
        continue;
      }
      const timing = `"${i.name}" ${i.afterMs} ms (was ${i.beforeMs} ms, on Fast 3G)`;
      out.push(`        ${i.slower ? bad(timing) : good(timing)}`);
      if (i.smoothness) {
        const v = i.smoothness;
        const line = `"${i.name}" smoothness: ${v.verdict.replace(/-/g, ' ')}`;
        out.push(`        ${v.verdict === 'worse' ? bad(line) : dim(line)}`);
      }
    }
  }
  for (const [label, check] of [['Tests', result.tests], ['Types', result.types]] as const) {
    if (check.status === 'failed' && check.note) {
      out.push('', dim(`${label} output (last lines):`));
      for (const l of check.note.split('\n')) out.push(dim(`  ${l}`));
    }
  }
  out.push('', bold(result.ok ? good(result.verdict) : bad(result.verdict)));
  return out.join('\n');
}

function describeCheck(c: CheckResult, good: (s: string) => string, bad: (s: string) => string, dim: (s: string) => string): string {
  if (c.status === 'skipped') return dim(`skipped. ${c.note ?? ''}`.trim());
  const counts =
    c.passed !== undefined
      ? c.failed
        ? `${c.failed} failed, ${c.passed} passed`
        : `${c.passed} passed`
      : c.status === 'passed'
        ? 'passed'
        : 'failed';
  const text = `${counts}${c.command ? dim(` (${c.command})`) : ''}`;
  return c.status === 'passed' ? good(text) : bad(text);
}

function signed(bytes: number): string {
  return bytes < 0 ? `-${kb(-bytes)}` : `+${kb(bytes)}`;
}
