import { kb } from '../format.ts';
import type { Project } from '../detect.ts';
import { planCommands } from './apply.ts';
import { unifiedDiff } from './diff.ts';
import type { FixPlan } from './plan.ts';

export function formatPlan(plan: FixPlan, project: Project, options: { color?: boolean } = {}): string {
  const color = options.color ?? false;
  const bold = (s: string) => (color ? `\x1b[1m${s}\x1b[22m` : s);
  const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[22m` : s);
  const red = (s: string) => (color ? `\x1b[31m${s}\x1b[39m` : s);
  const green = (s: string) => (color ? `\x1b[32m${s}\x1b[39m` : s);

  const out: string[] = [];
  out.push(bold(`Finding ${plan.number}: ${plan.finding.title}`) + dim(` (saves about ${kb(plan.finding.savings)})`), '');
  out.push(plan.summary, '');

  if (plan.kind === 'manual') {
    plan.steps.forEach((s, i) => out.push(`  ${i + 1}. ${s}`));
  }

  for (const e of plan.edits) {
    for (const line of unifiedDiff(e.file, e.before, e.after).split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---')) out.push(bold(line));
      else if (line.startsWith('+')) out.push(green(line));
      else if (line.startsWith('-')) out.push(red(line));
      else if (line.startsWith('@@')) out.push(dim(line));
      else out.push(line);
    }
    out.push('');
  }

  const commands = planCommands(project, plan);
  if (commands.length) {
    out.push(bold('Then runs'));
    for (const c of commands) out.push(`  ${c.join(' ')}`);
    out.push('');
  }
  if (plan.skipped.length) {
    out.push(bold('Left alone'));
    for (const s of plan.skipped) out.push(`  ${s.file}: ${s.reason}`);
    if (plan.kind === 'codemod' && plan.finding.package && !plan.remove.includes(plan.finding.package)) {
      out.push(dim(`  ${plan.finding.package} stays installed because these files still use it.`));
    }
    out.push('');
  }
  return out.join('\n').trimEnd();
}
