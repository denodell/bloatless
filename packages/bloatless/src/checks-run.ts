import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { findInstalledPackage } from './adapters/shared.ts';
import type { Project } from './detect.ts';
import { childEnv } from './env.ts';

export interface CheckResult {
  status: 'passed' | 'failed' | 'skipped';
  /** What ran, e.g. "npm test". */
  command?: string;
  passed?: number;
  failed?: number;
  /** Why it was skipped, or the last lines of output when it failed. */
  note?: string;
}

const TIMEOUT = 10 * 60_000;

function run(project: Project, cmd: string, args: string[]): { ok: boolean; output: string; timedOut: boolean } {
  const res = spawnSync(cmd, args, {
    cwd: project.root,
    encoding: 'utf8',
    timeout: TIMEOUT,
    env: childEnv({ CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' }),
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  return { ok: res.status === 0, output, timedOut };
}

function tail(output: string, lines = 12): string {
  return output.trim().split('\n').slice(-lines).join('\n');
}

/** Read pass and fail counts from the summary lines of common test runners. */
export function parseTestCounts(output: string): { passed?: number; failed?: number } {
  const text = output.replace(/\x1b\[[0-9;]*m/g, '');
  const num = (re: RegExp) => {
    const m = re.exec(text);
    return m ? Number(m[1]) : undefined;
  };
  // Vitest: "Tests  2 failed | 212 passed (214)"
  const vitest = /^\s*Tests\s+(.*\(\d+\))\s*$/m.exec(text);
  if (vitest) {
    const line = vitest[1]!;
    return { passed: Number(/(\d+) passed/.exec(line)?.[1] ?? 0), failed: Number(/(\d+) failed/.exec(line)?.[1] ?? 0) };
  }
  // Jest: "Tests:       1 failed, 213 passed, 214 total"
  const jest = /^Tests:\s+(.*total)\s*$/m.exec(text);
  if (jest) {
    const line = jest[1]!;
    return { passed: Number(/(\d+) passed/.exec(line)?.[1] ?? 0), failed: Number(/(\d+) failed/.exec(line)?.[1] ?? 0) };
  }
  // node:test: "# pass 28" / "# fail 0", or "ℹ pass 28"
  const nodePass = num(/^(?:#|ℹ) pass (\d+)/m);
  if (nodePass !== undefined) return { passed: nodePass, failed: num(/^(?:#|ℹ) fail (\d+)/m) ?? 0 };
  // Mocha: "28 passing" / "1 failing"
  const mocha = num(/^\s*(\d+) passing/m);
  if (mocha !== undefined) return { passed: mocha, failed: num(/^\s*(\d+) failing/m) ?? 0 };
  // Playwright: "28 passed", "2 failed"
  const pw = num(/^\s*(\d+) passed/m);
  if (pw !== undefined) return { passed: pw, failed: num(/^\s*(\d+) failed/m) ?? 0 };
  return {};
}

function scriptCommand(project: Project, script: string): [string, string[]] {
  const pm = project.packageManager;
  if (script === 'test' && pm !== 'bun') return [pm, ['test']];
  return [pm, ['run', script]];
}

/** Run the project's own tests, using its "test" script. */
export function runTests(project: Project): CheckResult {
  const script = project.scripts.test;
  if (!script || /no test specified/.test(script)) {
    return { status: 'skipped', note: 'No "test" script in package.json.' };
  }
  const [cmd, args] = scriptCommand(project, 'test');
  const command = [cmd, ...args].join(' ');
  const res = run(project, cmd, args);
  const counts = parseTestCounts(res.output);
  if (res.ok) return { status: 'passed', command, ...counts };
  return {
    status: 'failed',
    command,
    ...counts,
    note: res.timedOut ? 'Stopped after 10 minutes.' : tail(res.output),
  };
}

/** Run the type check: a "typecheck" script if there is one, otherwise tsc --noEmit. */
export function runTypes(project: Project): CheckResult {
  if (project.scripts.typecheck) {
    const [cmd, args] = scriptCommand(project, 'typecheck');
    const res = run(project, cmd, args);
    return res.ok
      ? { status: 'passed', command: [cmd, ...args].join(' ') }
      : { status: 'failed', command: [cmd, ...args].join(' '), note: tail(res.output) };
  }
  if (!existsSync(join(project.root, 'tsconfig.json'))) {
    return { status: 'skipped', note: 'No tsconfig.json.' };
  }
  const ts = findInstalledPackage(project.root, 'typescript');
  if (!ts) return { status: 'skipped', note: 'TypeScript isn\'t installed.' };
  const res = run(project, process.execPath, [join(ts, 'bin', 'tsc'), '--noEmit', '-p', 'tsconfig.json']);
  return res.ok
    ? { status: 'passed', command: 'tsc --noEmit' }
    : { status: 'failed', command: 'tsc --noEmit', note: tail(res.output) };
}
