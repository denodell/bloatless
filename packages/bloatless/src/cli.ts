#!/usr/bin/env node
import './env.ts';
import { analyze } from './analyze.ts';
import { buildModuleMap } from './map.ts';
import { formatTerminal, formatVerify } from './report.ts';
import { verify } from './verify.ts';
import { loadConfig } from './config.ts';
import { runCi } from './ci.ts';
import { VERSION } from './version.ts';
import { formatWhy, why } from './why.ts';
import { parseArgs, UsageError } from './args.ts';
import { explain, formatExplanation } from './explain.ts';

const HELP = `bloatless ${VERSION}

Compare two versions of your app's JavaScript, and check that a change made it lighter without breaking anything.

Usage
  bloatless [folder]             Build, measure and list what to fix first
  bloatless why <name> [folder]  Show which imports pull a package or file into the first load
  bloatless explain <n> [folder] Show the import chains, files to change and steps for finding n
  bloatless verify [folder]      Check your changes against your last commit: size, tests, types and Chrome
  bloatless ci [folder]          Compare a pull request with its base, for the GitHub Action

Options
  --all          Show every finding, not just the top 3
  --json         Print machine-readable output
  --sonda <path> Where Sonda writes its reports, .sonda by default
  --no-cache     Build again even if nothing changed
  --base <ref>   Commit to compare against in verify (default: HEAD)
  --no-tests     Don't run tests in verify
  --no-types     Don't run the type check in verify
  --no-browser   Don't load pages in Chrome in verify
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

  if (parsed.command === 'explain') {
    const { map } = await buildModuleMap(parsed.folder, { onStatus: status, sonda: parsed.sonda });
    const x = explain(map, analyze(map), parsed.target!);
    if (!x) throw new UsageError(`No finding matches "${parsed.target}". Run bloatless --all to list them.`);
    process.stdout.write((parsed.json ? JSON.stringify(x, null, 2) : formatExplanation(x)) + '\n');
    return 0;
  }

  const { project, map } = await buildModuleMap(parsed.folder, {
    sonda: parsed.sonda,
    noCache: parsed.noCache,
    onStatus: status,
  });

  if (parsed.command === 'why') {
    const result = why(map, parsed.target!);
    if (parsed.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    else process.stdout.write(formatWhy(result) + '\n');
    return result.found ? 0 : 1;
  }

  const report = analyze(map);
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
