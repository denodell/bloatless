import './env.ts';
import { runCi } from './ci.ts';
import { formatIssues, runIssues } from './issues.ts';
import { formatAlert, runAlert } from './alert.ts';
import { formatWorkflows, writeWorkflows } from './workflows.ts';
import { explainFinding, formatExplanation } from './explain.ts';
import { formatCheck, formatVerify } from './receipt.ts';
import { prepareReview } from './review.ts';
import { resolveConfig, type Runtime } from './runtime.ts';
import { verify } from './verify.ts';
import { measureCurrent, quickPlugins } from './versions.ts';
import { serveStdio } from './mcp.ts';

export class UsageError extends Error {}

export interface Args {
  command: string;
  target?: string;
  folder: string;
  all: boolean;
  json: boolean;
  noCache: boolean;
  nightly: boolean;
  base?: string;
  tests?: boolean;
  types?: boolean;
  comment?: boolean;
  browser?: boolean;
  force?: boolean;
  event?: string;
}

const BUILT_IN = ['check', 'explain', 'verify', 'review', 'ci', 'issues', 'alert', 'workflows', 'mcp'];

export function parseArgs(argv: string[], runtime: Runtime): Args | 'help' | 'version' {
  const cmd = runtime.brand.command;
  const args: Args = { command: 'check', folder: '.', all: false, json: false, noCache: false, nightly: false };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-h' || a === '--help') return 'help';
    if (a === '-v' || a === '--version') return 'version';
    if (a === '--all') args.all = true;
    else if (a === '--json') args.json = true;
    else if (a === '--no-cache') args.noCache = true;
    else if (a === '--nightly') args.nightly = true;
    else if (a === '--no-tests') args.tests = false;
    else if (a === '--no-types') args.types = false;
    else if (a === '--no-browser') args.browser = false;
    else if (a === '--comment') args.comment = true;
    else if (a === '--force') args.force = true;
    else if (a === '--base') {
      const v = argv[++i];
      if (!v) throw new UsageError(`--base needs a commit, for example: ${cmd} verify --base main`);
      args.base = v;
    } else if (a.startsWith('--base=')) args.base = a.slice('--base='.length);
    else if (a === '--event') {
      const v = argv[++i];
      if (!v) throw new UsageError(`--event needs a file, for example: ${cmd} alert --event alert.json`);
      args.event = v;
    } else if (a.startsWith('--event=')) args.event = a.slice('--event='.length);
    else if (a.startsWith('-')) throw new UsageError(`Unknown option ${a}. Run ${cmd} --help to see the options.`);
    else positional.push(a);
  }
  const first = positional[0];
  if (first === 'fix') throw new UsageError(`${cmd} fix was removed. Ask your agent to make the change from ${cmd} explain, then run ${cmd} verify.`);
  const extra = runtime.commands?.find((c) => c.name === first);
  if (first && (BUILT_IN.includes(first) || extra)) {
    args.command = first;
    const takesTarget = first === 'explain' || (extra?.target !== undefined);
    if (takesTarget) {
      args.target = positional[1];
      if (!args.target) throw new UsageError(first === 'explain' ? `Tell me which finding, for example: ${cmd} explain 1` : `Tell me which ${extra!.target!.name}, for example: ${cmd} ${first} ${extra!.target!.example}`);
      args.folder = positional[2] ?? '.';
    } else if (first === 'review' && positional[1] && /^\d+$/.test(positional[1])) {
      args.target = positional[1];
      args.folder = positional[2] ?? '.';
    } else args.folder = positional[1] ?? '.';
  } else if (first) args.folder = first;
  return args;
}

export function help(runtime: Runtime): string {
  const c = runtime.brand.command;
  const extra = (runtime.commands ?? []).map((x) => `  ${c} ${x.usage}`);
  return `${c} ${runtime.brand.version}

${runtime.tagline}

Usage
  ${c} [folder]              Measure and list what to fix first
  ${c} explain <n> [folder]  Show the cause, files and steps for finding n
${extra.join('\n')}${extra.length ? '\n' : ''}  ${c} verify [folder]       Check your changes against your last commit: measurements, tests, types and Chrome
  ${c} review [n] [folder]   Write a prompt for a second agent to review the change, against finding n
  ${c} ci [folder]           Compare a pull request with its base, for the GitHub Action
  ${c} issues [folder]       On main, open an issue for each measurement that got worse and each new finding
  ${c} alert [folder]        Open an issue for each problem in a real-user alert
  ${c} workflows [folder]    Write the GitHub workflows and agent prompts that fix those issues
  ${c} mcp [folder]          Start the MCP server for an AI agent

Options
  --all          Show every finding, not just the top 3
  --json         Print machine-readable output
  --nightly      Include the plugins that normally only run at night
  --no-cache     Measure again even if nothing changed
  --base <ref>   Commit to compare against in verify (default: HEAD) or issues
  --no-tests     Don't run tests in verify
  --no-types     Don't run the type check in verify
  --no-browser   Don't load pages in Chrome in verify
  --comment      In ci, post or update a comment on the pull request
  --force        In workflows, replace files that already exist
  --event <file> In alert, the event to read (default: the repository_dispatch payload)
  -h, --help     Show this help
  -v, --version  Show the version
`;
}

export async function runCli(argv: string[], runtime: Runtime): Promise<number> {
  const parsed = parseArgs(argv, runtime);
  if (parsed === 'help') {
    process.stdout.write(help(runtime));
    return 0;
  }
  if (parsed === 'version') {
    process.stdout.write(runtime.brand.version + '\n');
    return 0;
  }
  if (parsed.command === 'mcp') {
    serveStdio(runtime, parsed.folder);
    return new Promise<number>(() => {});
  }

  const { brand } = runtime;
  const tty = Boolean(process.stderr.isTTY) && !parsed.json;
  const status = (msg: string) => {
    if (tty) process.stderr.write(`\x1b[2m${msg}…\x1b[22m\n`);
  };
  const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  const { project, config } = await resolveConfig(runtime, parsed.folder);
  const out = (text: string, data: unknown) => process.stdout.write((parsed.json ? JSON.stringify(data, null, 2) : text) + '\n');

  switch (parsed.command) {
    case 'ci': {
      const result = await runCi(project.root, { brand, config, ...(parsed.comment ? { comment: true } : {}), ...(parsed.base ? { base: parsed.base } : {}), onStatus: (m) => process.stderr.write(m + '\n') });
      out(result.markdown, result);
      if (result.commentUrl) process.stderr.write(`Comment: ${result.commentUrl}\n`);
      return result.exitCode;
    }
    case 'issues': {
      const result = await runIssues(project.root, { brand, config, ...(parsed.base ? { base: parsed.base } : {}), nightly: parsed.nightly, onStatus: (m) => process.stderr.write(m + '\n') });
      out(formatIssues(brand, result), result);
      return 0;
    }
    case 'alert': {
      const result = await runAlert({ brand, config, ...(parsed.event ? { event: parsed.event } : {}), onStatus: (m) => process.stderr.write(m + '\n') });
      out(formatAlert(brand, result), result);
      return 0;
    }
    case 'workflows': {
      const files = writeWorkflows(project.root, runtime, parsed.force);
      out(formatWorkflows(runtime, files), files);
      return 0;
    }
    case 'verify': {
      const result = await verify(project.root, {
        brand,
        config,
        ...(parsed.base ? { base: parsed.base } : {}),
        ...(parsed.tests === false ? { tests: false } : {}),
        ...(parsed.types === false ? { types: false } : {}),
        ...(parsed.browser === false ? { browser: false } : {}),
        nightly: parsed.nightly,
        onStatus: status,
      });
      out(formatVerify(brand, result, { color }), result);
      return result.ok ? 0 : 1;
    }
    case 'review': {
      const packet = await prepareReview(project.root, {
        brand,
        config,
        ...(parsed.target ? { finding: parsed.target } : {}),
        ...(parsed.base ? { base: parsed.base } : {}),
        ...(parsed.tests === false ? { tests: false } : {}),
        ...(parsed.types === false ? { types: false } : {}),
        ...(parsed.browser === false ? { browser: false } : {}),
        onStatus: status,
      });
      out(packet.prompt, packet);
      return 0;
    }
    case 'explain': {
      const plugins = quickPlugins(config, parsed.nightly);
      const now = await measureCurrent(project.root, { brand, config, plugins, onStatus: status });
      const x = await explainFinding(project.root, brand, config, now, plugins, parsed.target!);
      if (!x) throw new UsageError(`No finding matches "${parsed.target}". Run ${brand.command} --all to list them.`);
      out(formatExplanation(x), x);
      return 0;
    }
    case 'check': {
      const plugins = quickPlugins(config, parsed.nightly);
      const now = await measureCurrent(project.root, { brand, config, plugins, noCache: parsed.noCache, onStatus: status });
      out(formatCheck(brand, now, plugins, { all: parsed.all, color }), now);
      return 0;
    }
    default: {
      const extra = runtime.commands!.find((c) => c.name === parsed.command)!;
      const result = await extra.run({ root: project.root, ...(parsed.target ? { target: parsed.target } : {}), config, status });
      out(result.text, result.data ?? result.text);
      return result.exitCode ?? 0;
    }
  }
}

/** Run a command line for a runtime and set the exit code. */
export function start(runtime: Runtime, argv = process.argv.slice(2)): void {
  runCli(argv, runtime).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`${runtime.brand.command}: ${err instanceof Error ? err.message : String(err)}\n`);
      if (process.env.STAYFAST_DEBUG && err instanceof Error) process.stderr.write(err.stack + '\n');
      process.exitCode = err instanceof UsageError ? 2 : 1;
    },
  );
}
