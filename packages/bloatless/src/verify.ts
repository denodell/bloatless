import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyze, directDepsOf } from './analyze.ts';
import { runTests, runTypes, type CheckResult } from './checks-run.ts';
import { budgetFor, loadConfig, type Config } from './config.ts';
import { detectProject } from './detect.ts';
import { addWorktree, gitInfo, removeWorktree, resolveRef } from './git.ts';
import { baselinePath, buildIsCurrent, buildModuleMap, cacheDir } from './map.ts';
import { checkInBrowser, type BrowserResult } from './browser.ts';
import type { Finding, ModuleMap, Report } from './types.ts';

export interface VerifyOptions {
  /** The commit to compare against. Defaults to HEAD. */
  base?: string;
  /** Run the project's tests. Defaults to true. */
  tests?: boolean;
  /** Run the type check. Defaults to true. */
  types?: boolean;
  /** Load pages and time interactions in Chrome. Defaults to true; skipped when puppeteer-core isn't installed. */
  browser?: boolean;
  onStatus?: (message: string) => void;
}

export interface PageChange {
  name: string;
  /** The page's budget, when one is set. */
  budget?: number;
  /** Compressed first-load bytes before the change, if the page existed. */
  before?: number;
  after?: number;
  delta: number;
}

export interface FindingChange {
  title: string;
  savings: number;
}

export interface VerifyResult {
  base: { ref: string; sha: string };
  /** True when there's nothing to compare: no changes since the base commit. */
  unchanged: boolean;
  pages: PageChange[];
  totalBefore: number;
  totalAfter: number;
  fixed: FindingChange[];
  added: FindingChange[];
  tests: CheckResult;
  types: CheckResult;
  browser: BrowserResult;
  smaller: boolean;
  /** Pages that grew by more than measurement noise. */
  grew: string[];
  /** Pages this change took over budget, or that grew while already over. */
  overBudget: { name: string; size: number; budget: number; wasOver: boolean }[];
  ok: boolean;
  verdict: string;
}

/** Changes below this are compression noise, not a real difference. */
export function noise(bytes: number): number {
  return Math.max(200, bytes * 0.005);
}

export async function verify(dir: string, options: VerifyOptions = {}): Promise<VerifyResult> {
  const status = options.onStatus ?? (() => {});
  const project = detectProject(dir);
  const git = gitInfo(project.root);
  if (!git) {
    throw new Error('verify compares your changes with your last commit, so it needs a git repository. Run git init and commit first.');
  }
  const ref = options.base ?? 'HEAD';
  const sha = resolveRef(project.root, ref);
  if (!sha) throw new Error(`Couldn't find the commit "${ref}".`);

  const skipped = (note: string): CheckResult => ({ status: 'skipped', note });
  if (!options.base && git.clean) {
    return {
      base: { ref, sha },
      unchanged: true,
      pages: [],
      totalBefore: 0,
      totalAfter: 0,
      fixed: [],
      added: [],
      tests: skipped('Nothing changed.'),
      types: skipped('Nothing changed.'),
      browser: { status: 'skipped', note: 'Nothing changed.', pages: [], interactions: [] },
      smaller: false,
      grew: [],
      overBudget: [],
      ok: true,
      verdict: 'Nothing has changed since your last commit, so there\'s nothing to verify yet.',
    };
  }

  const config = loadConfig(project.root);
  const wantBrowser = options.browser !== false;
  const baseMap = await baselineMap(project.root, git.top, git.sub, sha, status, wantBrowser);
  status('Building your changes');
  let { map: currentMap } = await buildModuleMap(project.root);

  const opts = { packageManager: project.packageManager, directDeps: directDepsOf(project.root) };
  const before = analyze(baseMap, opts);
  const after = analyze(currentMap, opts);

  let tests = skipped('Skipped with --no-tests.');
  if (options.tests !== false) {
    status('Running tests');
    tests = runTests(project);
  }
  let types = skipped('Skipped with --no-types.');
  if (options.types !== false) {
    status('Running the type check');
    types = runTypes(project);
  }

  let browser: BrowserResult = { status: 'skipped', note: 'Skipped with --no-browser.', pages: [], interactions: [] };
  if (wantBrowser) {
    // Later builds reuse the build folder, so rebuild if it no longer holds this build.
    if (!buildIsCurrent(currentMap)) ({ map: currentMap } = await buildModuleMap(project.root, { noCache: true }));
    const pages = currentMap.entries.map((e) => e.name).filter((n) => n.startsWith('/'));
    if (!baseMap.outDir || !currentMap.outDir || pages.length === 0) {
      browser = { status: 'skipped', note: 'No HTML pages in the build to load.', pages: [], interactions: [] };
    } else {
      browser = await checkInBrowser(project.root, baseMap.outDir, currentMap.outDir, {
        pages,
        interactions: config.interactions,
        janklessDir: join(cacheDir(project.root), 'jankless'),
        onStatus: status,
      });
    }
  }

  return compare({ ref, sha }, before, after, tests, types, config, browser);
}

/** The "before" build: a cached map of the commit, or a fresh build in a temporary worktree. */
async function baselineMap(
  root: string,
  top: string,
  sub: string,
  sha: string,
  status: (m: string) => void,
  needOutput: boolean,
): Promise<ModuleMap> {
  const cached = baselinePath(root, sha);
  if (existsSync(cached)) {
    const map: ModuleMap = JSON.parse(readFileSync(cached, 'utf8'));
    if (!needOutput || buildIsCurrent(map)) return map;
  }

  status(`Building ${sha.slice(0, 7)} for comparison`);
  const scratch = join(tmpdir(), `bloatless-${createHash('sha256').update(root).digest('hex').slice(0, 12)}`);
  const tree = join(scratch, sha.slice(0, 12));
  // The built files are kept, so the browser check can load them.
  const outDir = join(cacheDir(root), `out-${sha.slice(0, 12)}`);
  mkdirSync(scratch, { recursive: true });
  addWorktree(top, tree, sha);
  try {
    // Reuse the installed dependencies rather than installing them again.
    const projectDir = sub ? join(tree, sub) : tree;
    linkIfMissing(join(root, 'node_modules'), join(projectDir, 'node_modules'));
    if (sub) linkIfMissing(join(top, 'node_modules'), join(tree, 'node_modules'));

    let map: ModuleMap;
    try {
      ({ map } = await buildModuleMap(projectDir, { noCache: true, outDir }));
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Couldn't build ${sha.slice(0, 7)} to compare against: ${why}\n` +
          'If you added or removed packages, the installed dependencies may not match that commit. ' +
          'Running bloatless on a clean checkout before you make changes saves a "before" build to compare against.',
      );
    }
    mkdirSync(cacheDir(root), { recursive: true });
    writeFileSync(cached, JSON.stringify(map));
    pruneOldBuilds(root, outDir);
    return map;
  } finally {
    removeWorktree(top, tree);
  }
}

/** Keep the three most recent "before" builds. */
function pruneOldBuilds(root: string, keep: string) {
  const dir = cacheDir(root);
  const old = readdirSync(dir)
    .filter((n) => n.startsWith('out-'))
    .map((n) => join(dir, n))
    .filter((p) => p !== keep)
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    .slice(2);
  for (const p of old) rmSync(p, { recursive: true, force: true });
}

function linkIfMissing(target: string, path: string) {
  if (existsSync(target) && !existsSync(path)) symlinkSync(target, path, 'dir');
}

/** Compare two reports. Kept separate from the builds so it can be unit tested. */
export function compare(
  base: { ref: string; sha: string },
  before: Report,
  after: Report,
  tests: CheckResult,
  types: CheckResult,
  config: Pick<Config, 'budgets'> = { budgets: {} },
  browser: BrowserResult = { status: 'skipped', note: 'Not run.', pages: [], interactions: [] },
): VerifyResult {
  const names = [...new Set([...before.pages.map((p) => p.name), ...after.pages.map((p) => p.name)])].sort();
  const pages: PageChange[] = names.map((name) => {
    const b = before.pages.find((p) => p.name === name)?.compressedBytes;
    const a = after.pages.find((p) => p.name === name)?.compressedBytes;
    const budget = budgetFor(config, name);
    return { name, ...(budget !== undefined ? { budget } : {}), before: b, after: a, delta: (a ?? 0) - (b ?? 0) };
  });
  const totalBefore = before.pages.reduce((s, p) => s + p.compressedBytes, 0);
  const totalAfter = after.pages.reduce((s, p) => s + p.compressedBytes, 0);

  const keys = (r: Report) => new Map(r.findings.map((f) => [f.key, f]));
  const b = keys(before);
  const a = keys(after);
  const summary = (f: Finding): FindingChange => ({ title: f.title, savings: f.savings });
  const fixed = [...b.values()].filter((f) => !a.has(f.key)).map(summary);
  const added = [...a.values()].filter((f) => !b.has(f.key)).map(summary);

  const grew = pages.filter((p) => p.before !== undefined && p.delta > noise(p.before)).map((p) => p.name);
  const smaller = totalBefore - totalAfter > noise(totalBefore);
  const overBudget = pages
    .filter((p) => p.budget !== undefined && p.after !== undefined && p.after > p.budget)
    .filter((p) => p.before === undefined || p.before <= p.budget! || p.delta > noise(p.before))
    .map((p) => ({ name: p.name, size: p.after!, budget: p.budget!, wasOver: p.before !== undefined && p.before > p.budget! }));

  const problems: string[] = [];
  const overNames = new Set(overBudget.map((o) => o.name));
  const grewOnly = grew.filter((g) => !overNames.has(g));
  if (overBudget.length) problems.push(`${overBudget.map((o) => o.name).join(', ')} went over budget`);
  if (grewOnly.length) problems.push(`${grewOnly.join(', ')} got bigger`);
  if (tests.status === 'failed') problems.push('the tests failed');
  if (types.status === 'failed') problems.push('the type check failed');
  if (browser.pages.some((p) => p.newErrors.length)) problems.push('a page has new errors in Chrome');
  for (const i of browser.interactions) {
    if (i.error) problems.push(`"${i.name}" couldn't run`);
    else if (i.slower) problems.push(`"${i.name}" now takes ${i.afterMs} ms on a slow connection, up from ${i.beforeMs} ms`);
    else if (i.smoothness?.verdict === 'worse') problems.push(`"${i.name}" got jankier`);
  }
  const ok = problems.length === 0;

  let verdict: string;
  if (ok) {
    verdict = smaller ? 'Smaller, and nothing broke.' : 'No change in first-load size, and nothing broke.';
  } else {
    const list = problems.length > 1 ? `${problems.slice(0, -1).join(', ')} and ${problems.at(-1)}` : problems[0]!;
    verdict = `${smaller ? 'Smaller, but ' : ''}${list}.`;
    verdict = verdict.charAt(0).toUpperCase() + verdict.slice(1);
  }

  return { base, unchanged: false, pages, totalBefore, totalAfter, fixed, added, tests, types, browser, smaller, grew, overBudget, ok, verdict };
}
