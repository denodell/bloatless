#!/usr/bin/env node
import { analyze, directDepsOf } from './analyze.ts';
import { buildModuleMap } from './map.ts';
import { formatTerminal, formatVerify } from './report.ts';
import { verify } from './verify.ts';
import { VERSION } from './version.ts';
import { formatWhy, why } from './why.ts';
import { parseArgs, UsageError } from './args.ts';

const HELP = `bloatless ${VERSION}

Find what makes your JavaScript heavy, sorted by how much you'd save.

Usage
  bloatless [folder]            Build, measure and list the top findings
  bloatless why <name> [folder] Show which imports pull a package or file into the first load
  bloatless verify [folder]     Check your changes against your last commit: size, tests and types

Options
  --all          Show every finding, not just the top 3
  --json         Print machine-readable output
  --dir <path>   Read an existing build output folder (needs source maps)
  --no-cache     Build again even if nothing changed
  --base <ref>   Commit to compare against in verify (default: HEAD)
  --no-tests     Don't run tests in verify
  --no-types     Don't run the type check in verify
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

  if (parsed.command === 'verify') {
    const result = await verify(parsed.folder, { base: parsed.base, tests: parsed.tests, types: parsed.types, onStatus: status });
    if (parsed.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    else process.stdout.write(formatVerify(result, { color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR }) + '\n');
    return result.ok ? 0 : 1;
  }

  const { project, map } = await buildModuleMap(parsed.folder, {
    dir: parsed.dir,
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
    process.stdout.write(formatTerminal(report, { all: parsed.all, width: process.stdout.columns, color }) + '\n');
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
