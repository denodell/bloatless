/**
 * The parts of a Jankless result this plugin uses. Jankless isn't a build dependency, so these
 * mirror its JanklessResult type rather than importing it.
 */

export interface TopScript {
  source: string;
  fn: string;
  invoker: string;
  blockingMs: number;
  durationMs: number;
  during: string[];
  line?: number;
}

export interface HotFunction {
  fn: string;
  url: string;
  line: number;
  selfMs: number;
  totalMs: number;
}

export interface JanklessResult {
  label: string;
  mode: 'quick' | 'full';
  runs: number;
  cpuThrottling: number;
  input: { interactions: number; p95ToPaintMs: number | null; byTarget: { target: string; event: string; ms: number }[] } | null;
  longFrames: { count: number; totalBlockingMs: number; worstMs: number | null; topScripts: TopScript[] } | null;
  frames?: { onTimePercent: number | null } | null;
  profile?: { hotFunctions: HotFunction[] } | null;
  unavailable: { measurement: string; reason: string }[];
  notes: string[];
}

export interface AdhocOutcome {
  result: JanklessResult;
  text: string;
  resultFile: string;
}
