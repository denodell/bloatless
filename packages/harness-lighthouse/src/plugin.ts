import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { chromePath, formatValue, median } from 'harness';
import type { Brief, Budget, Finding, Measurement, MeasurementPlugin, MetricDef, Subject } from 'harness';
import type { Audit, Report } from './lhr.ts';

export interface PageLoadOptions {
  /** The pages to load. Default ['/']. */
  pages?: string[];
  /** Lighthouse runs per page per version. Default: the harness's. */
  runs?: number;
  /** 'mobile', the default, loads on a slowed-down phone profile. 'desktop' doesn't slow it down as much. */
  formFactor?: 'mobile' | 'desktop';
  /** Limits for every page. LCP and TBT in milliseconds, CLS as Lighthouse scores it. */
  budgets?: { lcp?: number; cls?: number; tbt?: number };
}

export const LCP: MetricDef = { id: 'lcp', name: 'largest contentful paint', unit: 'ms', better: 'lower', noise: { floor: 100, maxIncreasePercent: 10 } };
export const CLS: MetricDef = { id: 'cls', name: 'cumulative layout shift', unit: 'score', better: 'lower', noise: { floor: 0.01, maxIncreasePercent: 10 } };
export const TBT: MetricDef = { id: 'tbt', name: 'total blocking time', unit: 'ms', better: 'lower', noise: { floor: 50, maxIncreasePercent: 15 } };

const AUDIT_FOR: Record<string, string> = { lcp: 'largest-contentful-paint', cls: 'cumulative-layout-shift', tbt: 'total-blocking-time' };
const SAVINGS_FOR: Record<string, 'LCP' | 'CLS' | 'TBT'> = { lcp: 'LCP', cls: 'CLS', tbt: 'TBT' };

/** These depend on how the server is set up, and the harness serves the build from a plain local server. */
const SERVER_AUDITS = new Set(['cache-insight', 'document-latency-insight']);
const REPORTS = 'lighthouse';

type Lighthouse = (url: string, flags: object, config?: object) => Promise<{ lhr: Report } | undefined>;

export function pageLoad(options: PageLoadOptions = {}): MeasurementPlugin {
  const pages = options.pages ?? ['/'];
  const budgets: Budget[] = Object.entries(options.budgets ?? {}).map(([metric, max]) => ({ metric, subject: '*', max: max! }));
  return {
    id: 'pageLoad',
    name: 'Page load',
    metrics: [LCP, CLS, TBT],
    needs: { build: true, app: 'static' },
    ...(budgets.length ? { budgets } : {}),
    reviewNotes: [
      'Check the page still shows the same content. A change can look faster by hiding or dropping content, or by loading it after Lighthouse stops measuring.',
      'Check that an image or font made smaller still looks right, and that anything loaded later still loads before someone needs it.',
    ],

    async measure(ctx) {
      const lighthouse: Lighthouse = (await import('lighthouse')).default as unknown as Lighthouse;
      const { launch } = await import('chrome-launcher');
      const config = options.formFactor === 'desktop' ? (await import('lighthouse/core/config/desktop-config.js')).default : undefined;
      const executablePath = chromePath();
      const chrome = await launch({
        ...(executablePath ? { chromePath: executablePath } : {}),
        // Chrome's sandbox can't start as root, which is how most containers run.
        chromeFlags: ['--headless=new', ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])],
      });
      const runs = options.runs ?? ctx.runs;
      const measurement: Measurement = { values: [], findings: [], notes: [], artifacts: [] };
      const dir = join(ctx.cacheDir, REPORTS);
      mkdirSync(dir, { recursive: true });
      try {
        for (const page of pages) {
          const reports: Report[] = [];
          for (let run = 1; run <= runs; run++) {
            ctx.status(`Loading ${page} in Lighthouse, run ${run} of ${runs}`);
            const result = await lighthouse(new URL(page, ctx.url).href, { port: chrome.port, output: 'json', logLevel: 'error', onlyCategories: ['performance'] }, config);
            const lhr = result?.lhr;
            if (!lhr || lhr.runtimeError) {
              measurement.notes!.push(`Lighthouse couldn't load ${page}: ${lhr?.runtimeError?.message ?? 'no report'}`);
              break;
            }
            reports.push(lhr);
          }
          if (!reports.length) continue;
          const subject: Subject = { kind: 'page', key: page, label: page };
          measurement.values.push(...valuesOf(reports, subject));
          // Findings and explanations come from the run with the median LCP, so one slow run doesn't decide them.
          const typical = typicalReport(reports);
          const file = join(dir, `${slug(page)}.json`);
          writeFileSync(file, JSON.stringify(typical));
          measurement.artifacts!.push({ label: `Lighthouse report for ${page}`, path: file });
          measurement.findings.push(...findingsOf(typical, page, ctx.root));
        }
      } finally {
        chrome.kill();
      }
      return measurement;
    },

    async explain(finding, ctx) {
      const file = join(ctx.cacheDir, REPORTS, `${slug(finding.subject.key)}.json`);
      if (!existsSync(file)) return undefined;
      const lhr: Report = JSON.parse(readFileSync(file, 'utf8'));
      const audit = lhr.audits[finding.id.slice(0, finding.id.indexOf(':'))];
      return audit ? briefOf(audit, finding, ctx.root) : undefined;
    },
  };
}

export const slug = (page: string) => page.replace(/[^\w-]+/g, '_') || '_';

export function valuesOf(reports: Report[], subject: Subject): Measurement['values'] {
  return [LCP, CLS, TBT].flatMap((m) => {
    const samples = reports.map((r) => r.audits[AUDIT_FOR[m.id]!]?.numericValue).filter((v): v is number => typeof v === 'number');
    return samples.length ? [{ metric: m.id, subject, samples }] : [];
  });
}

export function typicalReport(reports: Report[]): Report {
  const lcp = (r: Report) => r.audits['largest-contentful-paint']?.numericValue ?? 0;
  const mid = median(reports.map(lcp));
  return reports.reduce((best, r) => (Math.abs(lcp(r) - mid) < Math.abs(lcp(best) - mid) ? r : best));
}

/** Lighthouse descriptions are Markdown with a "Learn more" link at the end. */
export function plain(markdown: string): string {
  return markdown
    .replace(/\s*\[(Learn|See)[^\]]*\]\([^)]*\)\.?/gi, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`/g, '')
    .trim();
}

const learnMore = (markdown: string) => /\[(?:Learn|See)[^\]]*\]\(([^)]+)\)/i.exec(markdown)?.[1];

function savingsOf(audit: Audit): { metric: MetricDef; amount: number }[] {
  return [LCP, TBT, CLS]
    .map((metric) => ({ metric, amount: audit.metricSavings?.[SAVINGS_FOR[metric.id]!] ?? 0 }))
    .filter((s) => s.amount > 0)
    .sort((a, b) => b.amount / allowed(b.metric) - a.amount / allowed(a.metric));
}

/** Savings are compared in steps of each metric's noise floor, so 0.05 of CLS can outrank 100 ms of LCP. */
const allowed = (m: MetricDef) => (m.noise === 'exact' ? 1 : m.noise.floor);

/** An insight or diagnostic Lighthouse fails, with an estimated saving on LCP, TBT or CLS. */
export function findingsOf(lhr: Report, page: string, root: string): Finding[] {
  const findings: Finding[] = [];
  for (const ref of lhr.categories.performance.auditRefs) {
    if (ref.group !== 'insights' && ref.group !== 'diagnostics') continue;
    const audit = lhr.audits[ref.id];
    if (!audit || SERVER_AUDITS.has(ref.id) || audit.score === null || audit.score >= 0.9) continue;
    const savings = savingsOf(audit);
    if (!savings.length) continue;
    const [top] = savings;
    const sooner = savings.map((s) => (s.metric.unit === 'ms' ? `${s.metric.name} ${formatValue(s.amount, 'ms')} sooner` : `${s.metric.name} ${formatValue(s.amount, s.metric.unit)} lower`));
    const files = filesOf(audit, root);
    const bytes = audit.details?.overallSavingsBytes;
    findings.push({
      id: `${ref.id}:${page}`,
      title: `${audit.title} on ${page}`,
      subject: { kind: 'page', key: page, label: page },
      source: 'lab',
      estimate: { metric: top!.metric.id, change: -top!.amount },
      summary: `${bytes ? `It could save ${formatValue(bytes, 'bytes')}. ` : ''}Lighthouse estimates fixing it would make the ${list(sooner)}.`,
      fix: plain(audit.description).split(/(?<=\.)\s/)[0] + (files[0] ? ` Start with ${files[0].path}.` : ''),
    });
  }
  return findings;
}

function list(items: string[]): string {
  return items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

const shortUrl = (url: string) => url.replace(/^https?:\/\/[^/]+/i, '');

export function briefOf(audit: Audit, finding: Finding, root: string): Brief {
  const steps = [plain(audit.description)];
  const items = (audit.details?.items ?? []).filter((i) => i.url).slice(0, 5);
  for (const item of items) {
    const saving = item.wastedBytes ? `${formatValue(item.wastedBytes, 'bytes')} to save` : item.wastedMs ? `${formatValue(item.wastedMs, 'ms')} to save` : '';
    const sources = (item.subItems?.items ?? []).map((s) => s.source ?? s.location?.original?.file).filter((s): s is string => !!s).slice(0, 3);
    steps.push(`${shortUrl(item.url!)}${saving ? `: ${saving}` : ''}${sources.length ? `, mostly from ${sources.map(cleanPath).join(', ')}` : ''}.`);
  }
  const guide = learnMore(audit.description);
  return {
    title: finding.title,
    steps,
    files: filesOf(audit, root),
    check: { metric: finding.estimate?.metric ?? LCP.id, subject: finding.subject.key },
    ...(guide ? { detail: `Lighthouse's guide: ${guide}` } : {}),
  };
}

/** Project files behind an audit's items, from source maps where Lighthouse used them. */
export function filesOf(audit: Audit, root: string): { path: string; line?: number }[] {
  const out = new Map<string, number | undefined>();
  for (const item of audit.details?.items ?? []) {
    for (const sub of item.subItems?.items ?? []) {
      const original = sub.location?.original;
      const file = projectFile(sub.source ?? original?.file ?? '', root);
      if (file && !out.has(file)) out.set(file, original?.line);
    }
    const served = item.url ? projectFile(shortUrl(item.url), root) : undefined;
    if (served && !out.has(served)) out.set(served, undefined);
  }
  return [...out].slice(0, 5).map(([path, line]) => ({ path, ...(line ? { line } : {}) }));
}

/** A source path without Lighthouse's "…", a URL's origin, or leading ../ from a source map. */
function cleanPath(source: string): string {
  let path = normalize(source.replace(/^…/, '').replace(/^[a-z][\w+.-]*:\/\/[^/]*/i, '').replace(/[?#].*$/, '')).replace(/\\/g, '/');
  while (/^(\.\.?\/|\/)/.test(path)) path = path.replace(/^(\.\.?\/|\/)/, '');
  return path;
}

function projectFile(source: string, root: string): string | undefined {
  const path = cleanPath(source);
  return path && existsSync(join(root, path)) ? path : undefined;
}
