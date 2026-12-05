import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { analyze, directDepsOf } from './analyze.ts';
import { budgetFor, loadConfig } from './config.ts';
import { detectProject } from './detect.ts';
import { childEnv } from './env.ts';
import { kb } from './format.ts';
import { resolveRef } from './git.ts';
import { buildModuleMap } from './map.ts';
import { verify, type VerifyResult } from './verify.ts';
import { VERSION } from './version.ts';

export const COMMENT_MARKER = '<!-- bloatless -->';

export interface CiOptions {
  /** Post or update a comment on the pull request. Needs GITHUB_TOKEN. */
  comment?: boolean;
  /** Compare against this commit instead of the pull request's base. */
  base?: string;
  env?: NodeJS.ProcessEnv;
  onStatus?: (message: string) => void;
}

export interface CiResult {
  markdown: string;
  /** 1 when a page went over budget and the pull request gives no reason. */
  exitCode: number;
  /** The reason from a "Bloatless:" line in the pull request description, if there is one. */
  reason?: string;
  commentUrl?: string;
}

interface PullRequest {
  number: number;
  baseSha: string;
  body: string;
}

function pullRequestFrom(env: NodeJS.ProcessEnv): PullRequest | undefined {
  if (!env.GITHUB_EVENT_PATH) return undefined;
  try {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    const pr = event.pull_request;
    if (!pr?.base?.sha) return undefined;
    return { number: pr.number, baseSha: pr.base.sha, body: pr.body ?? '' };
  } catch {
    return undefined;
  }
}

/** A line such as "Bloatless: the chart has to render in the hero" allows a page over budget. */
export function reasonFrom(body: string): string | undefined {
  const m = /^\s*bloatless:\s*(.+?)\s*$/im.exec(body);
  return m?.[1] || undefined;
}

/**
 * The GitHub Action's work: compare the pull request with its base, write a
 * summary, keep one comment up to date, and fail when a page goes over budget
 * without a reason.
 */
export async function runCi(dir: string, options: CiOptions = {}): Promise<CiResult> {
  const env = options.env ?? process.env;
  const status = options.onStatus ?? (() => {});
  const project = detectProject(dir);
  const pr = pullRequestFrom(env);
  const base = options.base ?? pr?.baseSha;
  const reason = pr ? reasonFrom(pr.body) : undefined;

  let markdown: string;
  let overBudget = 0;
  if (base) {
    ensureCommit(project.root, base, status);
    const result = await verify(project.root, { base, tests: false, types: false, browser: false, onStatus: status });
    markdown = formatMarkdown(result, reason);
    overBudget = result.overBudget.length;
  } else {
    // Not a pull request: report sizes and budgets for this commit.
    const { map } = await buildModuleMap(project.root, { onStatus: status });
    const report = analyze(map, { packageManager: project.packageManager, directDeps: directDepsOf(project.root) });
    const config = loadConfig(project.root);
    const rows = report.pages.map((p) => {
      const budget = budgetFor(config, p.name);
      if (budget !== undefined && p.compressedBytes > budget) overBudget++;
      return `| \`${p.name}\` | ${kb(p.compressedBytes)} | ${budget === undefined ? '' : p.compressedBytes > budget ? `**over ${kb(budget)}**` : kb(budget)} |`;
    });
    markdown = [
      COMMENT_MARKER,
      '### Bloatless',
      '',
      '| Page | First load | Budget |',
      '| --- | ---: | ---: |',
      ...rows,
      '',
      footer(),
    ].join('\n');
  }

  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, markdown + '\n');

  let commentUrl: string | undefined;
  if (options.comment && pr) {
    if (!env.GITHUB_TOKEN || !env.GITHUB_REPOSITORY) {
      status('Skipping the comment: GITHUB_TOKEN or GITHUB_REPOSITORY is missing');
    } else {
      commentUrl = await upsertComment(env, pr.number, markdown);
    }
  }

  return { markdown, exitCode: overBudget > 0 && !reason ? 1 : 0, reason, commentUrl };
}

/** actions/checkout fetches one commit by default, so fetch the base if it's missing. */
function ensureCommit(root: string, sha: string, status: (m: string) => void) {
  if (resolveRef(root, sha)) return;
  status(`Fetching ${sha.slice(0, 7)}`);
  const res = spawnSync('git', ['fetch', '--no-tags', '--depth=1', 'origin', sha], { cwd: root, encoding: 'utf8', env: childEnv() });
  if (res.status !== 0 || !resolveRef(root, sha)) {
    throw new Error(`Couldn't fetch the base commit ${sha.slice(0, 7)}: ${(res.stderr ?? '').trim()}`);
  }
}

function signed(bytes: number): string {
  if (bytes === 0) return '0';
  return bytes < 0 ? `−${kb(-bytes)}` : `+${kb(bytes)}`;
}

function footer(): string {
  return `<sub>First-load JavaScript, brotli compressed · [Bloatless](https://github.com/denodell/bloatless) ${VERSION}</sub>`;
}

/** The pull request comment. Only pages that changed are listed, so it stays short on big apps. */
export function formatMarkdown(result: VerifyResult, reason?: string): string {
  const lines = [COMMENT_MARKER, '### Bloatless', ''];
  const changed = result.pages.filter(
    (p) => p.before === undefined || p.after === undefined || Math.abs(p.delta) > Math.max(200, (p.before ?? 0) * 0.005),
  );
  const over = new Map(result.overBudget.map((o) => [o.name, o]));

  if (changed.length === 0 && result.overBudget.length === 0) {
    lines.push('No change in first-load JavaScript.');
  } else {
    const hasBudgets = result.pages.some((p) => p.budget !== undefined);
    lines.push(`| Page | Before | After | Change |${hasBudgets ? ' Budget |' : ''}`, `| --- | ---: | ---: | ---: |${hasBudgets ? ' ---: |' : ''}`);
    for (const p of changed.length ? changed : result.pages.filter((x) => over.has(x.name))) {
      const before = p.before === undefined ? 'new' : kb(p.before);
      const after = p.after === undefined ? 'removed' : kb(p.after);
      const change = p.before === undefined || p.after === undefined ? '' : signed(p.delta);
      const budget = !hasBudgets ? '' : p.budget === undefined ? ' |' : over.has(p.name) ? ` **over ${kb(p.budget)}** |` : ` ${kb(p.budget)} |`;
      lines.push(`| \`${p.name}\` | ${before} | ${after} | ${change} |${budget}`);
    }
    const unchanged = result.pages.length - changed.length;
    if (unchanged > 0 && changed.length > 0) lines.push('', `${unchanged} other page${unchanged === 1 ? '' : 's'} didn't change.`);
  }

  if (result.overBudget.length) {
    lines.push('');
    for (const o of result.overBudget) {
      const what = o.wasOver ? `was already over its ${kb(o.budget)} budget and got bigger` : `went over its ${kb(o.budget)} budget`;
      lines.push(`**\`${o.name}\` ${what}**, at ${kb(o.size)}.`);
    }
    lines.push(
      '',
      reason
        ? `Allowed by the pull request description: “${reason}”`
        : 'To allow it, add a line to the pull request description that starts with `Bloatless:` and gives the reason.',
    );
  }

  const alreadyOver = result.pages.filter((p) => p.budget !== undefined && p.after !== undefined && p.after > p.budget && !over.has(p.name));
  if (alreadyOver.length) {
    lines.push('');
    for (const p of alreadyOver) {
      lines.push(`\`${p.name}\` is over its ${kb(p.budget!)} budget at ${kb(p.after!)}, but this pull request didn't make it bigger.`);
    }
  }

  if (result.added.length) {
    lines.push('', '**New in this pull request**');
    for (const f of result.added) lines.push(`- ${f.title}`);
  }
  if (result.fixed.length) {
    lines.push('', '**Fixed in this pull request**');
    for (const f of result.fixed) lines.push(`- ${f.title}`);
  }
  lines.push('', footer());
  return lines.join('\n');
}

/** Update the comment bloatless posted before, or post a new one. */
async function upsertComment(env: NodeJS.ProcessEnv, issue: number, body: string): Promise<string> {
  const api = (env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, '');
  const repo = env.GITHUB_REPOSITORY!;
  const headers = {
    authorization: `Bearer ${env.GITHUB_TOKEN}`,
    accept: 'application/vnd.github+json',
    'content-type': 'application/json',
    'user-agent': `bloatless/${VERSION}`,
    'x-github-api-version': '2022-11-28',
  };
  const call = async (method: string, path: string, payload?: object) => {
    const res = await fetch(`${api}${path}`, { method, headers, body: payload ? JSON.stringify(payload) : undefined });
    if (!res.ok) {
      const hint = res.status === 403 ? ' The workflow needs "pull-requests: write" permission.' : '';
      throw new Error(`GitHub API ${method} ${path} returned ${res.status}.${hint}`);
    }
    return res.json() as Promise<any>;
  };

  let existing: any;
  for (let page = 1; page <= 10 && !existing; page++) {
    const comments: any[] = await call('GET', `/repos/${repo}/issues/${issue}/comments?per_page=100&page=${page}`);
    existing = comments.find((c) => typeof c.body === 'string' && c.body.startsWith(COMMENT_MARKER));
    if (comments.length < 100) break;
  }
  const saved = existing
    ? await call('PATCH', `/repos/${repo}/issues/comments/${existing.id}`, { body })
    : await call('POST', `/repos/${repo}/issues/${issue}/comments`, { body });
  return saved.html_url;
}
