import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { Brand } from './brand.ts';
import { ensureCommit, github } from './ci.ts';
import type { MetricChange } from './compare.ts';
import type { StayfastConfig } from './config.ts';
import { childEnv } from './env.ts';
import { explainFinding, type Explanation } from './explain.ts';
import { resolveRef } from './git.ts';
import { detectProject } from './project.ts';
import { formatDelta, formatValue } from './units.ts';
import { verify } from './verify.ts';
import { measureCurrent, quickPlugins } from './versions.ts';

/** The label for one of the four states an issue moves through, such as stayfast:investigate. The agent workflow starts on the first. */
export const stateLabel = (brand: Brand, state: 'investigate' | 'fix' | 'review' | 'verify') => `${brand.command}:${state}`;

export interface IssuesOptions {
  brand: Brand;
  config: StayfastConfig;
  /** The last good commit. Defaults to the commit before the push, the last commit over a day old on a schedule, or HEAD~1. */
  base?: string;
  nightly?: boolean;
  env?: NodeJS.ProcessEnv;
  onStatus?: (message: string) => void;
}

export interface PlannedIssue {
  /** Stays the same while the problem does, so a second run finds the open issue instead of opening another. */
  key: string;
  title: string;
  body: string;
  /** Set once the issue exists: opened by this run, or already open. */
  url?: string;
  existing?: boolean;
}

export interface IssuesResult {
  base: { sha: string };
  head: { sha: string };
  issues: PlannedIssue[];
  /** Why nothing was posted, when nothing was. */
  note?: string;
}

function eventOf(env: NodeJS.ProcessEnv): { name?: string; before?: string } {
  let before: string | undefined;
  if (env.GITHUB_EVENT_PATH) {
    try {
      before = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).before;
    } catch {
      // A missing or broken event file is treated like a manual run.
    }
  }
  // A new branch's push has no commit before it, only zeros.
  return { name: env.GITHUB_EVENT_NAME, before: before && !/^0+$/.test(before) ? before : undefined };
}

function defaultBase(root: string, env: NodeJS.ProcessEnv): string | undefined {
  const event = eventOf(env);
  if (event.before) return event.before;
  if (event.name === 'schedule') {
    const res = spawnSync('git', ['rev-list', '-1', '--before=24 hours ago', 'HEAD'], { cwd: root, encoding: 'utf8', env: childEnv() });
    const sha = res.stdout?.trim();
    if (sha) return sha;
  }
  return resolveRef(root, 'HEAD~1');
}

export const issueMarker = (brand: Brand, key: string) => `<!-- ${brand.command}-issue: ${key} -->`;

/**
 * After merge: compare this commit with the last good one, and open an issue for each
 * measurement that got worse or went over budget and each new finding, unless one is
 * already open. Each issue starts in the investigate state, with its brief as the body.
 */
export async function runIssues(dir: string, options: IssuesOptions): Promise<IssuesResult> {
  const { brand } = options;
  const env = options.env ?? process.env;
  const status = options.onStatus ?? (() => {});
  const project = detectProject(dir, brand.command);
  const head = resolveRef(project.root, 'HEAD');
  if (!head) throw new Error(`${brand.command} issues compares this commit with an earlier one, so it needs a git repository with a commit.`);
  const base = options.base ?? defaultBase(project.root, env);
  if (!base) throw new Error(`There's no earlier commit to compare with. Give one with --base.`);
  ensureCommit(project.root, base, status);

  const result = await verify(project.root, { brand, config: options.config, base, nightly: options.nightly, tests: false, types: false, browser: false, onStatus: status });
  const plugins = quickPlugins(options.config, options.nightly);
  const now = await measureCurrent(project.root, { brand, config: options.config, plugins, onStatus: status });
  const explain = (target: string) => explainFinding(project.root, brand, options.config, now, plugins, target);
  const nightlyIds = new Set(plugins.filter((p) => p.schedule === 'nightly').map((p) => p.id));
  const ctx = { brand, base: result.base.sha, head, env, nightly: (plugin: string) => nightlyIds.has(plugin) };

  const issues: PlannedIssue[] = [];
  const worse = result.metrics.filter((m) => m.worse || m.overBudget);
  const covered = new Set<string>();
  for (const m of worse) {
    const related: Explanation[] = [];
    for (const f of result.added.filter((a) => a.plugin === m.plugin && a.finding.subject.key === m.subject.key)) {
      covered.add(`${f.plugin}:${f.finding.id}`);
      const x = await explain(f.finding.id);
      if (x) related.push(x);
    }
    issues.push(metricIssue(m, related, ctx));
  }
  for (const f of result.added) {
    if (covered.has(`${f.plugin}:${f.finding.id}`)) continue;
    const x = await explain(f.finding.id);
    issues.push(findingIssue(f.plugin, x ?? { n: 0, plugin: f.plugin, finding: f.finding, brief: { title: f.finding.title, steps: [], files: [] } }, ctx));
  }

  const out: IssuesResult = { base: { sha: result.base.sha }, head: { sha: head }, issues };
  const note = await postIssues(brand, env, issues, status);
  return note ? { ...out, note } : out;
}

export const NO_TOKEN = 'Not opening issues: GITHUB_TOKEN or GITHUB_REPOSITORY is missing. These are the issues it would open.';

/**
 * Open each issue in the investigate state unless one with the same key is already open, and set
 * each issue's url. Returns why nothing was posted, when nothing could be.
 *
 * Every issue also gets a label named after the command, which stays as the state labels change.
 * Only issues with that label count as already open: anyone can paste a marker into an issue,
 * but only people with triage access can add a label.
 */
export async function postIssues(brand: Brand, env: NodeJS.ProcessEnv, issues: PlannedIssue[], status: (message: string) => void): Promise<string | undefined> {
  if (!issues.length) return undefined;
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPOSITORY) return NO_TOKEN;

  const call = github(brand, env, 'issues: write');
  const repo = env.GITHUB_REPOSITORY;
  const tracking = brand.command;
  const open: { body?: string; html_url: string }[] = [];
  for (let page = 1; page <= 10; page++) {
    const batch: any[] = await call('GET', `/repos/${repo}/issues?state=open&labels=${encodeURIComponent(tracking)}&per_page=100&page=${page}`);
    open.push(...batch.filter((i) => !i.pull_request && hasLabel(i, tracking)));
    if (batch.length < 100) break;
  }
  let labelReady = false;
  for (const issue of issues) {
    const marker = issueMarker(brand, issue.key);
    const found = open.find((i) => typeof i.body === 'string' && i.body.includes(marker));
    if (found) {
      issue.url = found.html_url;
      issue.existing = true;
      continue;
    }
    if (!labelReady) {
      await ensureLabel(call, repo, stateLabel(brand, 'investigate'), 'd93f0b', 'A performance problem for the agent to investigate');
      await ensureLabel(call, repo, tracking, 'ededed', `Opened by ${brand.name}`);
      labelReady = true;
    }
    status(`Opening an issue: ${issue.title}`);
    const created = await call('POST', `/repos/${repo}/issues`, { title: issue.title, body: issue.body, labels: [stateLabel(brand, 'investigate'), tracking] });
    issue.url = created.html_url;
  }
  return undefined;
}

const hasLabel = (issue: { labels?: (string | { name?: string })[] }, name: string) =>
  (issue.labels ?? []).some((l) => (typeof l === 'string' ? l : l.name) === name);

async function ensureLabel(call: ReturnType<typeof github>, repo: string, name: string, color: string, description: string) {
  try {
    await call('GET', `/repos/${repo}/labels/${encodeURIComponent(name)}`);
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes('returned 404')) throw err;
    await call('POST', `/repos/${repo}/labels`, { name, color, description });
  }
}

interface IssueContext {
  brand: Brand;
  base: string;
  head: string;
  env: NodeJS.ProcessEnv;
  nightly(plugin: string): boolean;
}

const short = (sha: string) => sha.slice(0, 7);

function commits(ctx: IssueContext): string {
  const server = ctx.env.GITHUB_SERVER_URL ?? 'https://github.com';
  const range = `${short(ctx.base)}...${short(ctx.head)}`;
  return ctx.env.GITHUB_REPOSITORY ? `[${range}](${server}/${ctx.env.GITHUB_REPOSITORY}/compare/${ctx.base}...${ctx.head})` : range;
}

function checkSection(ctx: IssueContext, plugin: string): string[] {
  const cmd = `npx ${ctx.brand.command} verify${ctx.nightly(plugin) ? ' --nightly' : ''}`;
  return [
    '## Check a fix',
    '',
    `Make the change on a branch, then run \`${cmd}\`. It compares the change with the last commit, and runs the tests, the type check and the pages in Chrome. The fix is ready when it reports ok and better.`,
    '',
    `After the fix merges, \`${cmd} --base ${ctx.base}\` on main compares main with the last good commit. Main is back when nothing is worse.`,
  ];
}

function briefLines(x: Explanation): string[] {
  const out = [`### ${x.finding.title}`, '', x.finding.summary];
  if (x.brief.detail) out.push('', '```', x.brief.detail, '```');
  if (x.brief.files.length) out.push('', '**Files to change**', '', ...x.brief.files.map((f) => `- \`${f.path}${f.line ? `:${f.line}` : ''}\``));
  if (x.brief.steps.length) out.push('', '**Steps**', '', ...x.brief.steps.map((s, i) => `${i + 1}. ${s}`));
  return out;
}

export function metricIssue(m: MetricChange, related: Explanation[], ctx: IssueContext): PlannedIssue {
  const u = m.metric.unit;
  const name = m.metric.name.charAt(0).toUpperCase() + m.metric.name.slice(1);
  const what = m.overBudget
    ? m.wasOver
      ? `was already over its ${formatValue(m.budget!, u)} budget and got worse`
      : `went over its ${formatValue(m.budget!, u)} budget`
    : `got worse by ${formatValue(Math.abs(m.delta), u)}`;
  const key = `metric:${m.plugin}:${m.metric.id}:${m.subject.key}`;
  const before = m.before === undefined ? 'not measured' : formatValue(m.before, u);
  const lines = [
    `${name} on ${m.subject.label} ${what}, between ${commits(ctx)}.`,
    '',
    '| Measurement | Last good | Now | Change |' + (m.budget !== undefined ? ' Budget |' : ''),
    '| --- | ---: | ---: | ---: |' + (m.budget !== undefined ? ' ---: |' : ''),
    `| ${m.metric.name} on \`${m.subject.label}\` | ${before} | ${formatValue(m.after!, u)} | ${m.before === undefined ? '' : formatDelta(m.delta, u)} |` + (m.budget !== undefined ? ` ${formatValue(m.budget, u)} |` : ''),
    '',
    `The last good commit is ${ctx.base}.`,
  ];
  if (related.length) lines.push('', '## What changed', '', ...related.flatMap((x, i) => [...(i ? [''] : []), ...briefLines(x)]));
  lines.push('', ...checkSection(ctx, m.plugin), '', issueMarker(ctx.brand, key));
  return { key, title: `${name} on ${m.subject.label} ${what}`, body: lines.join('\n') };
}

export function findingIssue(plugin: string, x: Explanation, ctx: IssueContext): PlannedIssue {
  const key = `finding:${plugin}:${x.finding.id}`;
  const lines = [`New between ${commits(ctx)}. The last good commit is ${ctx.base}.`, '', ...briefLines(x), '', ...checkSection(ctx, plugin), '', issueMarker(ctx.brand, key)];
  return { key, title: x.finding.title, body: lines.join('\n') };
}

export function formatIssues(brand: Brand, result: IssuesResult): string {
  const head = `${brand.name} issues · ${short(result.head.sha)} against ${short(result.base.sha)}`;
  if (!result.issues.length) return `${head}\n\nNothing got worse, so there's nothing to open.\n`;
  return issueLines(head, result.issues, result.note);
}

export function issueLines(head: string, issues: PlannedIssue[], note?: string): string {
  const lines = [head, ''];
  for (const i of issues) lines.push(`${i.existing ? 'Already open' : i.url ? 'Opened' : 'Would open'}  ${i.title}${i.url ? `\n  ${i.url}` : ''}`);
  if (note) lines.push('', note);
  return lines.join('\n') + '\n';
}
