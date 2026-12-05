#!/usr/bin/env node
import './env.ts';
import { analyze, directDepsOf } from './analyze.ts';
import { buildModuleMap } from './map.ts';
import { formatTerminal, formatVerify } from './report.ts';
import { verify } from './verify.ts';
import { loadConfig } from './config.ts';
import { runCi } from './ci.ts';
import { VERSION } from './version.ts';
import { formatWhy, why } from './why.ts';
import { parseArgs, UsageError } from './args.ts';
import { explain, formatExplanation } from './explain.ts';
import { applyFix } from './fix/apply.ts';
import { formatPlan } from './fix/format.ts';
import { planFix } from './fix/plan.ts';
import { createInterface } from 'node:readline/promises';

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const reply = await rl.question(question);
  rl.close();
  return /^y(es)?$/i.test(reply.trim());
}

const HELP = `bloatless ${VERSION}

Find what makes your JavaScript heavy, sorted by how much you'd save.

Usage
  bloatless [folder]            Build, measure and list the top findings
  bloatless why <name> [folder] Show which imports pull a package or file into the first load
  bloatless explain <n> [folder] Show the import chains, files to change and steps for finding n
  bloatless fix <n> [folder]    Fix finding n where a safe automatic fix exists, then verify it
  bloatless verify [folder]     Check your changes against your last commit: size, tests and types
  bloatless ci [folder]         Compare a pull request with its base, for the GitHub Action

Options
  --all          Show every finding, not just the top 3
  --json         Print machine-readable output
  --dir <path>   Read an existing build output folder (needs source maps)
  --metafile <p> For esbuild: run the build script, then read esbuild's metafile
  --no-cache     Build again even if nothing changed
  --base <ref>   Commit to compare against in verify (default: HEAD)
  --no-tests     Don't run tests in verify
  --no-types     Don't run the type check in verify
  --no-browser   Don't load pages in Chrome in verify
  --yes, -y      Apply a fix without asking
  --dry-run      Show what a fix would change, without changing anything
  --no-verify    Apply a fix without verifying it (not recommended)
  --comment      In ci, post or update a comment on the pull request
  -h, --help     Show this help
  -v, --version  Show the version
`;

async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  if (parsed === 'version') {
    process.stdout.write(VERSION + '\n');
    return 0;
  }

  const tty = Boolean(process.stderr.isTTY) && !parsed.json;
  const status = (msg: string) => {
    if (tty) process.stderr.write(`\x1b[2m${msg}…\x1b[22m\n`);
  };

  if (parsed.command === 'ci') {
    const result = await runCi(parsed.folder, { comment: parsed.comment, base: parsed.base, onStatus: (m) => process.stderr.write(m + '\n') });
    process.stdout.write((parsed.json ? JSON.stringify(result, null, 2) : result.markdown) + '\n');
    if (result.commentUrl) process.stderr.write(`Comment: ${result.commentUrl}\n`);
    return result.exitCode;
  }

  if (parsed.command === 'verify') {
    const result = await verify(parsed.folder, { base: parsed.base, tests: parsed.tests, types: parsed.types, browser: parsed.browser, onStatus: status });
    if (parsed.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    else process.stdout.write(formatVerify(result, { color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR }) + '\n');
    return result.ok ? 0 : 1;
  }

  if (parsed.command === 'fix' || parsed.command === 'explain') {
    const { project, map } = await buildModuleMap(parsed.folder, { onStatus: status, metafile: parsed.metafile });
    const report = analyze(map, { packageManager: project.packageManager, directDeps: directDepsOf(project.root) });
    const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
    if (parsed.command === 'explain') {
      const x = explain(map, report, parsed.target!);
      if (!x) throw new UsageError(`No finding matches "${parsed.target}". Run bloatless --all to list them.`);
      process.stdout.write((parsed.json ? JSON.stringify(x, null, 2) : formatExplanation(x)) + '\n');
      return 0;
    }
    const plan = await planFix({ project, map, report }, parsed.target!);
    if (!plan) throw new UsageError(`No finding matches "${parsed.target}". Run bloatless --all to list them.`);
    if (parsed.json && (parsed.dryRun || plan.kind === 'manual' || !parsed.yes)) {
      process.stdout.write(JSON.stringify(plan, null, 2) + '\n');
      return 0;
    }
    if (!parsed.json) process.stdout.write(formatPlan(plan, project, { color }) + '\n\n');
    if (plan.kind === 'manual' || parsed.dryRun) return 0;
    if (!parsed.yes) {
      if (!process.stdin.isTTY) {
        process.stdout.write(`Run bloatless fix ${plan.number} --yes to apply it.\n`);
        return 0;
      }
      if (!(await confirm('Apply this fix? It will be undone automatically if verify fails. [y/N] '))) return 0;
    }
    const outcome = await applyFix(project, plan, { tests: parsed.tests, types: parsed.types, browser: parsed.browser, verify: parsed.verify, onStatus: status });
    if (parsed.json) {
      process.stdout.write(JSON.stringify(outcome, null, 2) + '\n');
    } else {
      if (outcome.verify) process.stdout.write(formatVerify(outcome.verify, { color }) + '\n\n');
      process.stdout.write(outcome.message + '\n');
      if (outcome.commitMessage) process.stdout.write(`Commit it with: git commit -am "${outcome.commitMessage}"\n`);
    }
    return outcome.kept ? 0 : 1;
  }

  const { project, map } = await buildModuleMap(parsed.folder, {
    dir: parsed.dir,
    metafile: parsed.metafile,
    noCache: parsed.noCache,
    onStatus: status,
  });

  if (parsed.command === 'why') {
    const result = why(map, parsed.target!);
    if (parsed.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    else if (!map.hasImportGraph) process.stdout.write('`why` needs an import graph, which source maps alone don\'t have. Run it on a Vite or webpack project.\n');
    else process.stdout.write(formatWhy(result) + '\n');
    return result.found ? 0 : 1;
  }

  const report = analyze(map, { packageManager: project.packageManager, directDeps: directDepsOf(project.root) });
  if (parsed.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
    const { budgets } = loadConfig(project.root);
    process.stdout.write(formatTerminal(report, { all: parsed.all, width: process.stdout.columns, color, budgets }) + '\n');
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`bloatless: ${message}\n`);
    if (process.env.BLOATLESS_DEBUG && err instanceof Error) process.stderr.write(err.stack + '\n');
    process.exitCode = err instanceof UsageError ? 2 : 1;
  },
);
