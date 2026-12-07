import { spawnSync } from 'node:child_process';
import type { Brand } from './brand.ts';
import type { StayfastConfig } from './config.ts';
import { childEnv } from './env.ts';
import { explainFinding, type Explanation } from './explain.ts';
import { gitInfo, resolveRef } from './git.ts';
import { detectProject } from './project.ts';
import { formatVerify } from './receipt.ts';
import { verify, type VerifyResult } from './verify.ts';
import { measureCommit, quickPlugins } from './versions.ts';

export interface ReviewPacket {
  /** The finding the change set out to fix, as explained before the change. */
  explanation?: Explanation;
  change: string;
  receipt: VerifyResult;
  notes: string[];
  /** Everything above as one prompt for a reviewer agent that has seen none of the work. */
  prompt: string;
}

export interface ReviewOptions {
  brand: Brand;
  config: StayfastConfig;
  /** The finding the change was meant to fix: its number or id in the list before the change. */
  finding?: string;
  base?: string;
  tests?: boolean;
  types?: boolean;
  browser?: boolean;
  nightly?: boolean;
  onStatus?: (message: string) => void;
}

const MAX_CHANGE = 60_000;

export async function prepareReview(dir: string, options: ReviewOptions): Promise<ReviewPacket> {
  const { brand, config } = options;
  const project = detectProject(dir, brand.command);
  if (!gitInfo(project.root)) throw new Error('review needs a git repository, so it can show the reviewer the change.');
  const ref = options.base ?? 'HEAD';
  const sha = resolveRef(project.root, ref);
  if (!sha) throw new Error(`Couldn't find the commit "${ref}".`);

  const receipt = await verify(project.root, {
    brand,
    config,
    ...(options.base ? { base: options.base } : {}),
    ...(options.tests === false ? { tests: false } : {}),
    ...(options.types === false ? { types: false } : {}),
    ...(options.browser === false ? { browser: false } : {}),
    ...(options.nightly ? { nightly: true } : {}),
    ...(options.onStatus ? { onStatus: options.onStatus } : {}),
  });
  const plugins = quickPlugins(config, options.nightly);
  let explanation: Explanation | undefined;
  if (options.finding) {
    const before = await measureCommit(project.root, sha, { brand, config, plugins });
    explanation = await explainFinding(project.root, brand, config, before, plugins, options.finding);
    if (!explanation) throw new Error(`No finding "${options.finding}" in the measurement of ${sha.slice(0, 7)}.`);
  }

  const diff = spawnSync('git', ['diff', sha, '--', '.'], { cwd: project.root, encoding: 'utf8', env: childEnv(), maxBuffer: 50 * 1024 * 1024 });
  const untracked = spawnSync('git', ['ls-files', '--others', '--exclude-standard', '--', '.'], { cwd: project.root, encoding: 'utf8', env: childEnv() });
  let change = (diff.stdout ?? '').trim();
  const newFiles = (untracked.stdout ?? '').trim();
  if (newFiles) change += `\n\nNew files not yet added to git:\n${newFiles}`;
  if (change.length > MAX_CHANGE) change = `${change.slice(0, MAX_CHANGE)}\n… cut short at ${MAX_CHANGE} characters`;

  const notes = [
    ...new Set(
      config.plugins.filter((p) => !explanation || p.id === explanation.plugin).flatMap((p) => p.reviewNotes ?? []),
    ),
  ];
  return { ...(explanation ? { explanation } : {}), change, receipt, notes, prompt: reviewPrompt(brand, explanation, change, receipt, notes) };
}

export function reviewPrompt(brand: Brand, explanation: Explanation | undefined, change: string, receipt: VerifyResult, notes: string[]): string {
  const out: string[] = [
    'You are reviewing a performance change another agent made. You have none of its context, on purpose: judge the change only by what is below.',
    '',
    'Answer three questions, and say "approve" or "send back" at the end:',
    '1. Does the change fix the cause the finding names, rather than hiding the symptom or changing a budget, threshold or test?',
    '2. Is it as small as it could be? Point to any part that the finding didn\'t need.',
    '3. Does it add a risk the measurements below can\'t catch, such as stale data, a slower path no journey covers, or a feature that no longer works?',
    'You can rerun the measurement yourself with the commands in the steps, rather than trusting the numbers here.',
  ];
  if (explanation) {
    out.push('', `## The finding: ${explanation.finding.title}`, '', explanation.finding.summary);
    if (explanation.brief.files.length) out.push('', `Files: ${explanation.brief.files.map((f) => f.path + (f.line ? `:${f.line}` : '')).join(', ')}`);
    out.push('', 'Steps it was given:', ...explanation.brief.steps.map((s, i) => `${i + 1}. ${s}`));
  }
  if (notes.length) out.push('', '## Risks to check for this kind of change', ...notes.map((n) => `- ${n}`));
  out.push('', '## The verify receipt', '', '```', formatVerify(brand, receipt), '```');
  out.push('', '## The change', '', '```diff', change || '(no change)', '```');
  return out.join('\n');
}
