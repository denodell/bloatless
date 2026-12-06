/**
 * The contract between the harness and a measurement plugin. The harness builds and
 * serves versions, runs the guardrails and decides the verdict. A plugin only measures
 * one thing and explains what it finds.
 */

export type Unit = 'bytes' | 'ms' | 'count' | '%' | 'count/pass' | 'score';

export interface MetricDef {
  id: string;
  /** Plain name, such as "first-load JavaScript" or "input-to-paint (p95)". */
  name: string;
  unit: Unit;
  better: 'lower' | 'higher';
  /**
   * 'exact' when the same code always measures the same. Otherwise the smallest change
   * that counts, in the metric's unit, and the largest increase allowed as a percentage.
   */
  noise: 'exact' | { floor: number; maxIncreasePercent: number };
}

export interface Subject {
  kind: 'page' | 'interaction' | 'flow';
  key: string;
  label: string;
}

/** One thing done to the page, in Jankless's format. */
export type Step =
  | { action: 'click'; selector: string }
  | { action: 'hover'; selector: string }
  | { action: 'type'; text: string; selector?: string }
  | { action: 'press'; key: string }
  | { action: 'wait'; ms: number };

export interface Journey {
  name: string;
  page: string;
  steps: Step[];
  /** A selector that appears when the journey is done. */
  waitFor?: string;
  /** True when the journey ends where it started, so it can be repeated. */
  loop?: boolean;
  /** The slowest the Chrome check allows it on Fast 3G, in milliseconds. */
  maxMs?: number;
}

export interface Finding {
  /** Stable across runs, so a finding can be matched before and after a change. */
  id: string;
  title: string;
  subject: Subject;
  source: 'lab' | 'field';
  /** What fixing it might change, such as { metric: 'firstLoad', change: -58000 }. */
  estimate?: { metric: string; change: number };
  summary: string;
  /** The first thing to try, in a sentence. */
  fix?: string;
}

export interface Brief {
  title: string;
  steps: string[];
  files: { path: string; line?: number }[];
  /** The journey and metric that prove a fix. A field finding starts without one. */
  check?: { journey?: string; metric: string; subject?: string };
  detail?: string;
}

export interface Measurement {
  values: { metric: string; subject: Subject; samples: number[] }[];
  findings: Finding[];
  /** Files a person or agent might want to open, such as a trace or a module map. */
  artifacts?: { label: string; path: string }[];
  notes?: string[];
}

export interface MeasureContext {
  root: string;
  version: { role: 'reference' | 'candidate'; commit?: string };
  /** Set when the plugin needs a build: when it started, so a plugin can tell fresh output from stale. */
  build?: { startedAt: number; dir?: string };
  /** Set when the plugin needs a running app. */
  url?: string;
  journeys: Journey[];
  runs: number;
  /** A folder the plugin can write artifacts to, kept with the cached measurement. */
  cacheDir: string;
  status(message: string): void;
}

export interface Budget {
  metric: string;
  /** A subject key, or '*' for every subject without its own budget. */
  subject: string;
  max: number;
}

export interface MeasurementPlugin {
  id: string;
  /** Plain name for receipts, such as "Bundle size". */
  name: string;
  metrics: MetricDef[];
  needs: {
    build?: boolean;
    app?: 'static' | 'server';
    journeys?: 'any' | 'loop';
  };
  schedule?: 'quick' | 'nightly';
  budgets?: Budget[];
  /** Throws with setup help when something the plugin needs is missing, before anything is built. */
  preflight?(root: string): void;
  measure?(ctx: MeasureContext): Promise<Measurement>;
  explain?(finding: Finding, ctx: MeasureContext): Promise<Brief | undefined>;
  collect?(dir: string): Promise<Measurement>;
  fromEvent?(event: unknown): Promise<Finding[]>;
  /** Risks specific to this measurement, which the reviewer agent checks. */
  reviewNotes?: string[];
}
