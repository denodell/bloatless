import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { chromePath, findInstalledPackage, importPackage } from 'harness';
import type { Brief, Budget, Finding, Journey, Measurement, MeasureContext, MeasurementPlugin, MetricDef, Subject } from 'harness';
import type { AdhocOutcome, JanklessResult, TopScript } from './result.ts';

export interface JanklessOptions {
  /** 'full' adds dropped frames and a CPU profile, and takes longer. Default 'quick'. */
  mode?: 'quick' | 'full';
  /** Measured runs per journey per version. Default: the harness's. */
  runs?: number;
  /** How much Chrome slows the CPU. Default: Jankless's, 4x. */
  cpuThrottling?: number;
  budgets?: Budget[];
}

/** The same allowances Jankless uses when it compares with a baseline. */
const MAX_INCREASE_PERCENT = 15;

export const INPUT_TO_PAINT: MetricDef = {
  id: 'inputToPaint',
  name: 'input-to-paint (p95)',
  unit: 'ms',
  better: 'lower',
  // Event Timing reports in 8 ms steps, so one step either way is noise.
  noise: { floor: 16, maxIncreasePercent: MAX_INCREASE_PERCENT },
};

export const LONG_FRAMES: MetricDef = {
  id: 'longFrames',
  name: 'long frames',
  unit: 'count',
  better: 'lower',
  noise: { floor: 1, maxIncreasePercent: MAX_INCREASE_PERCENT },
};

export const DROPPED_FRAMES: MetricDef = {
  id: 'droppedFrames',
  name: 'dropped frames',
  unit: '%',
  better: 'lower',
  noise: { floor: 1, maxIncreasePercent: MAX_INCREASE_PERCENT },
};

/** Where INP stops counting an interaction as good. */
const SLOW_INPUT_MS = 200;
/** The longest a frame can take before it's a long animation frame. */
const FRAME_BUDGET_MS = 50;
const RESULTS_FILE = 'journeys.json';

export const SETUP =
  'The Jankless plugin needs Jankless and its Chrome adapter. Install them with "npm add -D jankless chrome-jankless".';

export function jankless(options: JanklessOptions = {}): MeasurementPlugin {
  return {
    id: 'jank',
    name: 'Smoothness',
    metrics: [INPUT_TO_PAINT, LONG_FRAMES, ...(options.mode === 'full' ? [DROPPED_FRAMES] : [])],
    needs: { build: true, app: 'static', journeys: 'any' },
    ...(options.budgets ? { budgets: options.budgets } : {}),
    reviewNotes: [
      'Check the journey still does the same work. A change can look smoother by skipping work, showing less, or moving it to after the measurement ends.',
      'Check that work deferred with setTimeout or requestIdleCallback still runs, and doesn’t just make a long frame later in the same journey.',
    ],

    preflight(root) {
      if (!findInstalledPackage(root, 'jankless') || !findInstalledPackage(root, 'chrome-jankless')) throw new Error(SETUP);
    },

    async measure(ctx) {
      const adhoc = await importPackage(ctx.root, 'jankless', './adhoc');
      const chrome = await importPackage(ctx.root, 'chrome-jankless');
      if (!adhoc?.measureAdhoc || !chrome?.chromeAdapter) throw new Error(SETUP);
      if (!ctx.journeys.length) return { values: [], findings: [], notes: ['No journeys to measure. Add journeys to the config, and Jankless measures each one.'] };

      const executablePath = chromePath();
      const adapter = chrome.chromeAdapter({
        ...(executablePath ? { executablePath } : {}),
        // Chrome's sandbox can't start as root, which is how most containers run.
        ...(process.getuid?.() === 0 ? { args: ['--no-sandbox'] } : {}),
      });
      const dir = join(ctx.cacheDir, 'jankless');
      const measurement: Measurement = { values: [], findings: [], notes: [], artifacts: [] };
      const saved: Record<string, { file: string; text: string }> = {};
      for (const journey of ctx.journeys) {
        ctx.status(`Measuring "${journey.name}" with Jankless`);
        let outcome: AdhocOutcome;
        try {
          outcome = await adhoc.measureAdhoc(
            {
              url: new URL(journey.page, ctx.url).href,
              steps: journey.steps,
              label: journey.name,
              baseline: 'off',
              runs: options.runs ?? ctx.runs,
              dir,
              ...(options.mode ? { mode: options.mode } : {}),
              ...(options.cpuThrottling ? { cpuThrottling: options.cpuThrottling } : {}),
            },
            { adapter },
          );
        } catch (err) {
          measurement.notes!.push(`Jankless couldn't measure "${journey.name}": ${(err instanceof Error ? err.message : String(err)).split('\n')[0]}`);
          continue;
        }
        measurement.values.push(...valuesOf(outcome.result, subjectOf(journey)));
        const finding = findingOf(outcome.result, journey, ctx.root);
        if (finding) measurement.findings.push(finding);
        measurement.artifacts!.push({ label: `Jankless result for "${journey.name}"`, path: outcome.resultFile });
        saved[journey.name] = { file: outcome.resultFile, text: outcome.text };
      }
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, RESULTS_FILE), JSON.stringify(saved));
      return measurement;
    },

    async explain(finding, ctx) {
      const file = join(ctx.cacheDir, 'jankless', RESULTS_FILE);
      if (!existsSync(file)) return undefined;
      const saved = JSON.parse(readFileSync(file, 'utf8'))[finding.subject.key];
      if (!saved || !existsSync(saved.file)) return undefined;
      const result: JanklessResult = JSON.parse(readFileSync(saved.file, 'utf8'));
      return briefOf(result, finding, ctx.root, saved.text);
    },
  };
}

export function subjectOf(journey: Journey): Subject {
  return { kind: 'interaction', key: journey.name, label: journey.name };
}

/** Jankless reports the median across runs, so each metric has one sample per version. */
export function valuesOf(result: JanklessResult, subject: Subject): Measurement['values'] {
  const values: Measurement['values'] = [];
  if (result.input?.p95ToPaintMs != null) values.push({ metric: INPUT_TO_PAINT.id, subject, samples: [result.input.p95ToPaintMs] });
  // No interaction slow enough for Event Timing to report means every one painted within 16 ms.
  else if (result.input) values.push({ metric: INPUT_TO_PAINT.id, subject, samples: [0] });
  if (result.longFrames) values.push({ metric: LONG_FRAMES.id, subject, samples: [result.longFrames.count] });
  const onTime = result.frames?.onTimePercent;
  if (onTime != null) values.push({ metric: DROPPED_FRAMES.id, subject, samples: [Math.round((100 - onTime) * 10) / 10] });
  return values;
}

const ms = (n: number) => `${Math.round(n)} ms`;

/** LoAF leaves the name empty for an anonymous function, so name what ran it instead. */
const fnName = (s: TopScript) => s.fn || `the ${s.invoker} handler`;

/** A script's URL without the harness's server address, which changes on every run. */
const shortSource = (source: string) => source.replace(/^https?:\/\/[^/]+/i, '');

/** A finding when the journey has a long frame, or an interaction slower than INP counts as good. */
export function findingOf(result: JanklessResult, journey: Journey, root: string): Finding | undefined {
  const frames = result.longFrames;
  const slowest = result.input?.byTarget[0];
  const p95 = result.input?.p95ToPaintMs ?? 0;
  const hasLongFrames = !!frames && frames.count > 0;
  if (!hasLongFrames && p95 <= SLOW_INPUT_MS) return undefined;

  const title = hasLongFrames
    ? frames!.count === 1
      ? `"${journey.name}" has a ${ms(frames!.worstMs ?? 0)} long frame`
      : `"${journey.name}" has ${frames!.count} long frames, the longest ${ms(frames!.worstMs ?? 0)}`
    : `"${journey.name}" takes ${ms(p95)} to paint`;
  const parts: string[] = [];
  if (slowest) parts.push(`The ${slowest.event} on ${slowest.target} takes ${ms(slowest.ms)} to paint${slowest.ms > SLOW_INPUT_MS ? `, over the ${SLOW_INPUT_MS} ms that INP counts as good` : ''}.`);
  const top = frames?.topScripts[0];
  const where = top ? sourceFile(top.source, root) : undefined;
  if (top) parts.push(`Most of the blocking is in ${fnName(top)} in ${where ?? shortSource(top.source)}, ${ms(top.blockingMs)} per run past the ${FRAME_BUDGET_MS} ms frame budget.`);
  const hot = result.profile?.hotFunctions.find((f) => !f.fn.startsWith('('));
  const target = top ? { fn: fnName(top), file: where, line: top.line } : hot ? { fn: hot.fn, file: sourceFile(hot.url, root), line: hot.line || undefined } : undefined;

  return {
    id: `jank:${journey.name}`,
    title,
    subject: subjectOf(journey),
    source: 'lab',
    summary: parts.join(' ') || `Measured in Chrome with the CPU slowed ${result.cpuThrottling}x.`,
    ...(target?.file ? { fix: `Break up the work in ${target.fn} (${target.file}${target.line ? `:${target.line}` : ''}), or move what can wait until after the next paint.` } : {}),
  };
}

export function briefOf(result: JanklessResult, finding: Finding, root: string, text = ''): Brief {
  const files = new Map<string, number | undefined>();
  const steps: string[] = [];
  for (const s of (result.longFrames?.topScripts ?? []).slice(0, 3)) {
    const file = sourceFile(s.source, root);
    if (file && !files.has(file)) files.set(file, s.line);
    const at = file ? `${file}${s.line ? `:${s.line}` : ''}` : shortSource(s.source);
    const during = s.during[0] ? ` during the ${s.during[0]}` : '';
    steps.push(`Open ${at} and find ${fnName(s)}, which ran ${ms(s.durationMs)}${during}, ${ms(s.blockingMs)} of it past the ${FRAME_BUDGET_MS} ms frame budget.`);
  }
  for (const f of (result.profile?.hotFunctions ?? []).filter((f) => !f.fn.startsWith('(')).slice(0, 3)) {
    const file = sourceFile(f.url, root);
    if (file && !files.has(file)) files.set(file, f.line || undefined);
    steps.push(`${f.fn}${file ? ` in ${file}${f.line ? `:${f.line}` : ''}` : ''} spent ${ms(f.selfMs)} of its own time on the CPU, ${ms(f.totalMs)} with what it calls.`);
  }
  const event = result.input?.byTarget[0];
  steps.push(
    `Do less before the next paint${event ? ` after the ${event.event} on ${event.target}` : ''}: render only what's on screen, avoid repeating work, or yield to the browser between chunks with scheduler.yield() so it can paint.`,
  );
  return {
    title: finding.title,
    steps,
    files: [...files].map(([path, line]) => ({ path, ...(line ? { line } : {}) })),
    // Input-to-paint is what a person notices, and one long frame fewer is inside the noise allowance.
    check: { journey: finding.subject.key, metric: INPUT_TO_PAINT.id, subject: finding.subject.key },
    ...(text ? { detail: text.split('\n').slice(1).join('\n').trim() } : {}),
  };
}

/**
 * A project file for a script or function's source, when there is one. Source maps give paths
 * like webpack://app/./src/list.ts or ../src/list.ts. A script without one is a URL on the
 * harness's server, which is a project file only when the app is served unbuilt.
 */
export function sourceFile(source: string, root: string): string | undefined {
  if (!source) return undefined;
  let path = source;
  const scheme = /^([a-z][\w+.-]*):\/\/[^/]*/i.exec(path);
  if (scheme) path = path.slice(scheme[0].length);
  path = normalize(path.replace(/[?#].*$/, '')).replace(/\\/g, '/');
  while (path.startsWith('../') || path.startsWith('./') || path.startsWith('/')) path = path.replace(/^(\.\.?\/|\/)/, '');
  return path && existsSync(join(root, path)) ? path : undefined;
}
