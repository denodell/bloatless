import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Project } from '../detect.ts';
import { childEnv } from '../env.ts';
import { gitInfo } from '../git.ts';
import { verify, type VerifyOptions, type VerifyResult } from '../verify.ts';
import { installCommand, uninstallCommand, type FixPlan } from './plan.ts';

export interface FixOutcome {
  /** True when the change is still in place: verify passed, or it was skipped. */
  kept: boolean;
  verify?: VerifyResult;
  /** Plain words on what happened. */
  message: string;
  /** A commit message for the change, when it was kept. */
  commitMessage?: string;
}

const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'npm-shrinkwrap.json'];

function run(project: Project, argv: string[]): { ok: boolean; output: string } {
  const [cmd, ...args] = argv;
  const res = spawnSync(cmd!, args, { cwd: project.root, encoding: 'utf8', timeout: 10 * 60_000, env: childEnv({ CI: '1' }) });
  return { ok: res.status === 0, output: `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim() };
}

/** Every package manager command the plan needs, in order. */
export function planCommands(project: Project, plan: FixPlan): string[][] {
  const out: string[][] = [];
  if (plan.add.length) out.push(installCommand(project, plan.add));
  if (plan.addDev.length) out.push(installCommand(project, plan.addDev, true));
  if (plan.remove.length) out.push(uninstallCommand(project, plan.remove));
  out.push(...plan.commands);
  return out;
}

/**
 * Apply a fix, check it with verify, and undo it if the page didn't get
 * smaller or a check failed. The working tree must be clean first, so verify
 * measures this fix and nothing else, and so undoing it is exact.
 */
export async function applyFix(
  project: Project,
  plan: FixPlan,
  options: VerifyOptions & { verify?: boolean } = {},
): Promise<FixOutcome> {
  if (plan.kind === 'manual') throw new Error('This finding needs a manual change. Run bloatless explain or ask your agent.');
  const git = gitInfo(project.root);
  if (!git) throw new Error('fix needs a git repository, so it can check the change against your last commit and undo it if needed.');
  if (!git.clean) {
    throw new Error('You have uncommitted changes. Commit or stash them first, so verify can check this fix on its own and undo it cleanly if it fails.');
  }
  const status = options.onStatus ?? (() => {});
  const commands = planCommands(project, plan);

  const undo = () => {
    for (const e of plan.edits) writeFileSync(join(project.root, e.file), e.before);
    if (commands.length) {
      const files = ['package.json', ...LOCKFILES].filter((f) => existsSync(join(project.root, f)));
      spawnSync('git', ['checkout', '--', ...files], { cwd: project.root, env: childEnv() });
      status('Reinstalling your original dependencies');
      run(project, project.packageManager === 'npm' ? ['npm', 'install'] : [project.packageManager, 'install']);
    }
  };

  for (const e of plan.edits) writeFileSync(join(project.root, e.file), e.after);
  for (const argv of commands) {
    status(`Running ${argv.join(' ')}`);
    const res = run(project, argv);
    if (!res.ok) {
      undo();
      const tail = res.output.split('\n').slice(-8).join('\n');
      return { kept: false, message: `"${argv.join(' ')}" failed, so the fix was undone:\n${tail}` };
    }
  }

  if (options.verify === false) {
    return { kept: true, message: 'Applied without verifying. Run bloatless verify before you commit.', commitMessage: commitMessage(plan) };
  }

  let result: VerifyResult;
  try {
    result = await verify(project.root, options);
  } catch (err) {
    undo();
    const why = err instanceof Error ? err.message : String(err);
    return { kept: false, message: `Verify couldn't run, so the fix was undone: ${why}` };
  }
  if (result.ok && result.smaller) {
    return { kept: true, verify: result, message: 'Kept the fix: the page is smaller and nothing broke.', commitMessage: commitMessage(plan) };
  }
  undo();
  const problems: string[] = [];
  if (result.overBudget.length) problems.push(`${result.overBudget.map((o) => o.name).join(', ')} went over budget`);
  if (result.grew.length) problems.push(`${result.grew.join(', ')} got bigger`);
  if (result.tests.status === 'failed') problems.push('the tests failed');
  if (result.types.status === 'failed') problems.push('the type check failed');
  if (problems.length === 0) problems.push('it didn\'t make any page smaller');
  const why = problems.length > 1 ? `${problems.slice(0, -1).join(', ')} and ${problems.at(-1)}` : problems[0];
  return { kept: false, verify: result, message: `Undid the fix because ${why}.` };
}

function commitMessage(plan: FixPlan): string {
  const f = plan.finding;
  if (f.kind === 'duplicate') return `Dedupe ${f.package}`;
  if (plan.add.includes('lodash-es') || plan.edits.some((e) => e.after.includes("'lodash-es'"))) return `Switch from ${f.package} to lodash-es`;
  return `Replace ${f.package}`;
}
