import { join } from 'node:path';
import type { Brand } from './brand.ts';
import { checkInBrowser, type BrowserResult } from './browser.ts';
import { runTests, runTypes, type CheckResult } from './checks-run.ts';
import { compareVersions, type FindingChange, type MetricChange } from './compare.ts';
import type { HarnessConfig } from './config.ts';
import type { MeasurementPlugin } from './contract.ts';
import { gitInfo, resolveRef } from './git.ts';
import { detectProject } from './project.ts';
import { formatDelta, formatValue, list } from './units.ts';
import { cacheDir, measureCommit, measureCurrent, quickPlugins } from './versions.ts';

export interface VerifyOptions {
  brand: Brand;
  config: HarnessConfig;
  /** The commit to compare against. Defaults to HEAD. */
  base?: string;
  /** Run the project's tests. Defaults to true. */
  tests?: boolean;
  /** Run the type check. Defaults to true. */
  types?: boolean;
  /** Load pages and time journeys in Chrome. Defaults to true; skipped when puppeteer-core isn't installed. */
  browser?: boolean;
  /** Include the plugins that normally only run at night. */
  nightly?: boolean;
  onStatus?: (message: string) => void;
}

export interface VerifyResult {
  base: { ref: string; sha: string };
  /** True when there's nothing to compare: no changes since the base commit. */
  unchanged: boolean;
  plugins: { id: string; name: string }[];
  metrics: MetricChange[];
  fixed: FindingChange[];
  added: FindingChange[];
  tests: CheckResult;
  types: CheckResult;
  browser: BrowserResult;
  /** At least one metric got better and none got worse. */
  improved: boolean;
  problems: string[];
  ok: boolean;
  verdict: string;
}

export async function verify(dir: string, options: VerifyOptions): Promise<VerifyResult> {
  const status = options.onStatus ?? (() => {});
  const project = detectProject(dir, options.brand.command);
  const git = gitInfo(project.root);
  if (!git) {
    throw new Error('verify compares your changes with your last commit, so it needs a git repository. Run git init and commit first.');
  }
  const ref = options.base ?? 'HEAD';
  const sha = resolveRef(project.root, ref);
  if (!sha) throw new Error(`Couldn't find the commit "${ref}".`);
  const plugins = quickPlugins(options.config, options.nightly);
  const pluginList = plugins.map((p) => ({ id: p.id, name: p.name }));

  const skipped = (note: string): CheckResult => ({ status: 'skipped', note });
  if (!options.base && git.clean) {
    return {
      base: { ref, sha },
      unchanged: true,
      plugins: pluginList,
      metrics: [],
      fixed: [],
      added: [],
      tests: skipped('Nothing changed.'),
      types: skipped('Nothing changed.'),
      browser: { status: 'skipped', note: 'Nothing changed.', pages: [], interactions: [] },
      improved: false,
      problems: [],
      ok: true,
      verdict: 'Nothing has changed since your last commit, so there\'s nothing to verify yet.',
    };
  }

  const measureOptions = { brand: options.brand, config: options.config, plugins, onStatus: status };
  const before = await measureCommit(project.root, sha, measureOptions);
  status('Measuring your changes');
  const after = await measureCurrent(project.root, measureOptions);

  let tests = skipped('Skipped with --no-tests.');
  if (options.tests !== false) {
    status('Running tests');
    tests = runTests(project);
  }
  let types = skipped('Skipped with --no-types.');
  if (options.types !== false) {
    status('Running the type check');
    types = runTypes(project);
  }

  let browser: BrowserResult = { status: 'skipped', note: 'Skipped with --no-browser.', pages: [], interactions: [] };
  if (options.browser !== false) {
    const pages = pagesOf(before, after, plugins);
    if (!before.site || !after.site) {
      browser = { status: 'skipped', note: 'No built pages to load. Set app.dir in the config to the folder with the built pages.', pages: [], interactions: [] };
    } else {
      browser = await checkInBrowser(project.root, before.site, after.site, {
        pages: pages.length ? pages : ['/'],
        journeys: options.config.journeys,
        janklessDir: join(cacheDir(project.root, options.brand), 'jankless'),
        onStatus: status,
      });
    }
  }

  return decide({ ref, sha }, compareVersions(before, after, plugins), plugins, tests, types, browser);
}

function pagesOf(before: { results: Record<string, { values: { subject: { kind: string; key: string } }[] }> }, after: typeof before, plugins: MeasurementPlugin[]): string[] {
  const pages = new Set<string>();
  for (const v of [before, after]) {
    for (const p of plugins) for (const value of v.results[p.id]?.values ?? []) if (value.subject.kind === 'page' && value.subject.key.startsWith('/')) pages.add(value.subject.key);
  }
  return [...pages].sort();
}

/** The verdict. Kept apart from the builds so it can be unit tested. */
export function decide(
  base: { ref: string; sha: string },
  comparison: ReturnType<typeof compareVersions>,
  plugins: MeasurementPlugin[],
  tests: CheckResult,
  types: CheckResult,
  browser: BrowserResult = { status: 'skipped', note: 'Not run.', pages: [], interactions: [] },
): VerifyResult {
  const problems: string[] = [];
  for (const m of comparison.metrics) {
    const what = `${m.metric.name} on ${m.subject.label}`;
    if (m.overBudget) {
      problems.push(`${what} ${m.wasOver ? 'was already over its budget and got worse' : 'went over its budget'}, at ${formatValue(m.after!, m.metric.unit)}`);
    } else if (m.worse) {
      problems.push(`${what} got worse by ${formatDelta(m.delta, m.metric.unit).replace(/^[+-]/, '')}`);
    }
  }
  if (tests.status === 'failed') problems.push('the tests failed');
  if (types.status === 'failed') problems.push('the type check failed');
  if (browser.pages.some((p) => p.newErrors.length)) problems.push('a page has new errors in Chrome');
  for (const i of browser.interactions) {
    if (i.error) problems.push(`"${i.name}" couldn't run`);
    else if (i.slower) problems.push(`"${i.name}" now takes ${i.afterMs} ms on a slow connection, up from ${i.beforeMs} ms`);
    else if (i.smoothness?.verdict === 'worse') problems.push(`"${i.name}" got jankier`);
  }
  const improved = comparison.metrics.some((m) => m.better) && !comparison.metrics.some((m) => m.worse);
  const ok = problems.length === 0;
  const better = describeBetter(comparison.metrics);
  let verdict: string;
  if (ok) verdict = better ? `${better}, and nothing broke.` : 'No measured change, and nothing broke.';
  else {
    verdict = `${better ? `${better}, but ` : ''}${list(problems)}.`;
    verdict = verdict.charAt(0).toUpperCase() + verdict.slice(1);
  }
  return {
    base,
    unchanged: false,
    plugins: plugins.map((p) => ({ id: p.id, name: p.name })),
    ...comparison,
    tests,
    types,
    browser,
    improved,
    problems,
    ok,
    verdict,
  };
}

/** "Smaller" for bytes, "faster" for time, or "Better" when it's a mix. */
function describeBetter(metrics: MetricChange[]): string | undefined {
  const better = metrics.filter((m) => m.better);
  if (better.length === 0) return undefined;
  const units = new Set(better.map((m) => m.metric.unit));
  if (units.size === 1 && units.has('bytes')) return 'Smaller';
  if (units.size === 1 && units.has('ms')) return 'Faster';
  return 'Better';
}
