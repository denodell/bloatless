import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { chromePath, formatValue } from 'stayfast';
import type { Brief, Finding, Journey, Measurement, MeasurementPlugin, MetricDef, Subject } from 'stayfast';
import type { Page } from '@playwright/test';
import type { SoakResult, SoakRetainerHop } from 'playwright-soak-test';

export interface SoakPluginOptions {
  /** The journeys to soak, by name. Default: each journey marked loop: true. */
  journeys?: string[];
  /** Times each journey runs, including the warm-up. Default 200. */
  passes?: number;
  /** Passes before the baseline reading. Default 5. */
  warmup?: number;
  /** Virtual time moved forward after each pass, so timers and polling run as they would over an hour. false turns the clock off. */
  clock?: false | { advanceMs: number };
}

export const NODES: MetricDef = { id: 'nodesPerPass', name: 'DOM nodes leaked', unit: 'count/pass', better: 'lower', noise: { floor: 1, maxIncreasePercent: 20 } };
export const LISTENERS: MetricDef = { id: 'listenersPerPass', name: 'event listeners leaked', unit: 'count/pass', better: 'lower', noise: { floor: 0.5, maxIncreasePercent: 20 } };

const RESULTS = 'soak';

export function soak(options: SoakPluginOptions = {}): MeasurementPlugin {
  return {
    id: 'soak',
    name: 'Memory',
    metrics: [NODES, LISTENERS],
    needs: { build: true, app: 'static', journeys: 'loop' },
    schedule: 'nightly',
    // Any leak is over budget, so a single version with a leak fails, with nothing to compare it to.
    budgets: [
      { metric: NODES.id, subject: '*', max: 0 },
      { metric: LISTENERS.id, subject: '*', max: 0 },
    ],
    reviewNotes: [
      'Check the journey still ends where it started. A fix that leaves the page in a different state can stop the growth without fixing the leak.',
      'Check that what the fix removes on cleanup is added again the next time, so the feature still works after the first pass.',
    ],

    async measure(ctx) {
      const journeys = pick(ctx.journeys, options.journeys);
      if (!journeys.length) return { values: [], findings: [], notes: ['No journeys to soak. Mark a journey that ends where it started with loop: true.'] };

      const { chromium } = await import('@playwright/test');
      const soakTest = await import('playwright-soak-test');
      const executablePath = chromePath();
      const browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), args: soakTest.soakLaunchOptions.args });
      const dir = join(ctx.cacheDir, RESULTS);
      mkdirSync(dir, { recursive: true });
      const measurement: Measurement = { values: [], findings: [], notes: [], artifacts: [] };
      try {
        for (const journey of journeys) {
          ctx.status(`Soaking "${journey.name}" for ${options.passes ?? 200} passes`);
          const context = await browser.newContext();
          const page = await context.newPage();
          try {
            if (options.clock !== false) await soakTest.installSoakClock(page);
            await page.goto(new URL(journey.page, ctx.url).href);
            const result = await soakTest.measureSoak(page, () => runSteps(page, journey), {
              label: journey.name,
              ...(options.passes ? { passes: options.passes } : {}),
              ...(options.warmup !== undefined ? { warmup: options.warmup } : {}),
              ...(options.clock === false ? { clock: false } : options.clock ? { clock: options.clock } : {}),
              progressEveryMs: 0,
            });
            const file = join(dir, `${slug(journey.name)}.json`);
            writeFileSync(file, JSON.stringify({ result, report: soakTest.formatSoakReport(result) }));
            measurement.artifacts!.push({ label: `Soak result for "${journey.name}"`, path: file });
            measurement.values.push(...valuesOf(result, subjectOf(journey)));
            const finding = findingOf(result, journey, ctx.root);
            if (finding) measurement.findings.push(finding);
          } catch (err) {
            measurement.notes!.push(`Couldn't soak "${journey.name}": ${(err instanceof Error ? err.message : String(err)).split('\n')[0]}`);
          } finally {
            await context.close();
          }
        }
      } finally {
        await browser.close();
      }
      return measurement;
    },

    async explain(finding, ctx) {
      const file = join(ctx.cacheDir, RESULTS, `${slug(finding.subject.key)}.json`);
      if (!existsSync(file)) return undefined;
      const { result, report } = JSON.parse(readFileSync(file, 'utf8')) as { result: SoakResult; report: string };
      return briefOf(result, finding, ctx.root, report);
    },
  };
}

export function pick(journeys: Journey[], names?: string[]): Journey[] {
  return names ? journeys.filter((j) => names.includes(j.name)) : journeys.filter((j) => j.loop);
}

export const slug = (name: string) => name.replace(/[^\w-]+/g, '_') || '_';

export function subjectOf(journey: Journey): Subject {
  return { kind: 'flow', key: journey.name, label: journey.name };
}

/** Runs a journey's steps with Playwright, the way Jankless runs them with Puppeteer. */
export async function runSteps(page: Page, journey: Journey): Promise<void> {
  for (const step of journey.steps) {
    switch (step.action) {
      case 'click':
        await page.locator(step.selector).click();
        break;
      case 'hover':
        await page.locator(step.selector).hover();
        break;
      case 'type':
        if (step.selector) await page.locator(step.selector).pressSequentially(step.text);
        else await page.keyboard.type(step.text);
        break;
      case 'press':
        await page.keyboard.press(step.key);
        break;
      case 'wait':
        await page.waitForTimeout(step.ms);
        break;
    }
  }
  if (journey.waitFor) await page.locator(journey.waitFor).waitFor();
}

/**
 * Growth that keeps going, per pass. Growth that happens once, or climbs and levels off,
 * is a cache filling or a lazy load, not a leak, so it counts as none, as playwright-soak-test
 * reports it.
 */
export function leakPerPass(result: SoakResult, metric: 'nodes' | 'listeners'): number {
  const failure = result.failures.find((f) => f.metric === metric);
  if (!failure || failure.trend.shape === 'step' || failure.trend.shape === 'settled') return 0;
  return Math.max(0, Math.round(failure.trend.perPass * 100) / 100);
}

export function valuesOf(result: SoakResult, subject: Subject): Measurement['values'] {
  return [
    { metric: NODES.id, subject, samples: [leakPerPass(result, 'nodes')] },
    { metric: LISTENERS.id, subject, samples: [leakPerPass(result, 'listeners')] },
  ];
}

export function findingOf(result: SoakResult, journey: Journey, root: string): Finding | undefined {
  const nodes = leakPerPass(result, 'nodes');
  const listeners = leakPerPass(result, 'listeners');
  if (!nodes && !listeners) return undefined;
  const what = [nodes ? `${formatValue(nodes, 'count')} DOM node${nodes === 1 ? '' : 's'}` : '', listeners ? `${formatValue(listeners, 'count')} event listener${listeners === 1 ? '' : 's'}` : '']
    .filter(Boolean)
    .join(' and ');
  const top = detachedOf(result)[0];
  const holder = top ? keeper(top.retainerPath) : undefined;
  const object = result.diagnosis?.objects[0];
  const parts = [`Each time "${journey.name}" runs, about ${what} stay${nodes + listeners === 1 ? 's' : ''} in memory.`];
  if (top) parts.push(`${plainName(top.className)} elements grew by ${top.delta} over ${result.passes - result.warmup} passes${holder ? `, kept alive by ${holder.name}` : ''}.`);
  else if (object) parts.push(`${object.name} objects grew by ${object.delta}.`);
  const file = holder?.location ? sourceFile(holder.location.url, root) : undefined;
  return {
    id: `leak:${journey.name}`,
    title: `"${journey.name}" leaks ${what} a pass`,
    subject: subjectOf(journey),
    source: 'lab',
    estimate: nodes ? { metric: NODES.id, change: -nodes } : { metric: LISTENERS.id, change: -listeners },
    summary: parts.join(' '),
    ...(holder ? { fix: `${FIX[holder.via](holder.name)}${file ? `, in ${file}:${holder.location!.line}` : ''}.` } : {}),
  };
}

interface Keeper {
  name: string;
  /** How the app holds it: a listener it added, a timer it set, or a function that closes over the element. */
  via: 'listener' | 'timer' | 'closure';
  location?: SoakRetainerHop['location'];
}

/** The closest thing in the retainer chain that the app's own code controls: a function, a timer or a listener. */
function keeper(path: SoakRetainerHop[]): Keeper | undefined {
  const hops = path.slice(0, -1);
  const own = [...hops].reverse().find((h) => h.kind === 'closure' || h.kind === 'timer' || /listener/i.test(h.node));
  if (!own) return undefined;
  const via = own.kind === 'timer' ? 'timer' : hops.some((h) => /listener/i.test(h.node)) ? 'listener' : 'closure';
  return { name: own.kind === 'closure' ? `${own.node}()` : own.node, via, ...(own.location ? { location: own.location } : {}) };
}

const FIX: Record<Keeper['via'], (name: string) => string> = {
  listener: (name) => `Remove the ${name} listener when the component goes away`,
  timer: (name) => `Clear ${name} when the component goes away`,
  closure: (name) => `Drop the reference ${name} keeps to the element when the component goes away`,
};

/** The outermost element that leaked, which has the shortest chain back to the page, before the elements inside it. */
function detachedOf(result: SoakResult) {
  const length = (n: number) => n || Infinity;
  return [...(result.diagnosis?.detached ?? [])].sort((a, b) => length(a.retainerPath.length) - length(b.retainerPath.length) || b.delta - a.delta);
}

const plainName = (className: string) => className.replace(/^Detached /, 'Removed ');

export function briefOf(result: SoakResult, finding: Finding, root: string, report = ''): Brief {
  const steps: string[] = [];
  const files = new Map<string, number | undefined>();
  const detached = detachedOf(result);
  for (const cls of detached.slice(0, 3)) {
    const chain = cls.retainerPath.map((h) => h.node + (h.edge ? ` .${h.edge.name}` : '')).join(' → ');
    steps.push(`${plainName(cls.className)} elements grew by ${cls.delta}.${chain ? ` One is kept alive by ${chain}.` : ''}`);
    for (const hop of cls.retainerPath) {
      const file = hop.location ? sourceFile(hop.location.url, root) : undefined;
      if (file && !files.has(file)) files.set(file, hop.location!.line);
    }
  }
  // Without removed elements, the objects that grew are the only lead.
  if (!detached.length) for (const obj of result.diagnosis?.objects.slice(0, 3) ?? []) steps.push(`${obj.kind === 'closure' ? `${obj.name}()` : obj.name} objects grew by ${obj.delta}.`);
  steps.push(
    `Find where the journey adds a listener, timer, subscription or cache entry that nothing removes when the component goes away, and remove it there. The journey ends where it started, so after a fix each pass should leave nothing behind.`,
  );
  return {
    title: finding.title,
    steps,
    files: [...files].map(([path, line]) => ({ path, ...(line ? { line } : {}) })),
    check: { journey: finding.subject.key, metric: finding.estimate?.metric ?? NODES.id, subject: finding.subject.key },
    ...(report ? { detail: report } : {}),
  };
}

function sourceFile(url: string, root: string): string | undefined {
  let path = normalize(url.replace(/^[a-z][\w+.-]*:\/\/[^/]*/i, '').replace(/[?#].*$/, '')).replace(/\\/g, '/');
  while (/^(\.\.?\/|\/)/.test(path)) path = path.replace(/^(\.\.?\/|\/)/, '');
  return path && existsSync(join(root, path)) ? path : undefined;
}
