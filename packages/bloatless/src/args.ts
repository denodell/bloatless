export interface Args {
  command: 'analyze' | 'why' | 'verify' | 'explain' | 'ci';
  target?: string;
  folder: string;
  all: boolean;
  json: boolean;
  noCache: boolean;
  base?: string;
  tests?: boolean;
  types?: boolean;
  comment?: boolean;
  sonda?: string;
  browser?: boolean;
}

export function parseArgs(argv: string[]): Args | 'help' | 'version' {
  const args: Args = { command: 'analyze', folder: '.', all: false, json: false, noCache: false };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-h' || a === '--help') return 'help';
    if (a === '-v' || a === '--version') return 'version';
    if (a === '--all') args.all = true;
    else if (a === '--json') args.json = true;
    else if (a === '--no-cache') args.noCache = true;
    else if (a === '--no-tests') args.tests = false;
    else if (a === '--comment') args.comment = true;
    else if (a === '--no-types') args.types = false;
    else if (a === '--no-browser') args.browser = false;
    else if (a === '--base') {
      const v = argv[++i];
      if (!v) throw new UsageError('--base needs a commit, for example: bloatless verify --base main');
      args.base = v;
    } else if (a.startsWith('--base=')) args.base = a.slice('--base='.length);
    else if (a === '--sonda') {
      const v = argv[++i];
      if (!v) throw new UsageError('--sonda needs a path, for example: bloatless --sonda .sonda');
      args.sonda = v;
    } else if (a.startsWith('--sonda=')) args.sonda = a.slice('--sonda='.length);
    else if (a.startsWith('-')) throw new UsageError(`Unknown option ${a}. Run bloatless --help to see the options.`);
    else positional.push(a);
  }
  if (positional[0] === 'fix') {
    throw new UsageError('bloatless fix was removed in 0.7. Ask your agent to make the change from bloatless explain, then run bloatless verify.');
  }
  if (positional[0] === 'why') {
    args.command = 'why';
    args.target = positional[1];
    if (!args.target) throw new UsageError('Tell me what to look for, for example: bloatless why chart.js');
    args.folder = positional[2] ?? '.';
  } else if (positional[0] === 'explain') {
    args.command = 'explain';
    args.target = positional[1];
    if (!args.target) throw new UsageError('Tell me which finding, for example: bloatless explain 1');
    args.folder = positional[2] ?? '.';
  } else if (positional[0] === 'ci') {
    args.command = 'ci';
    args.folder = positional[1] ?? '.';
  } else if (positional[0] === 'verify') {
    args.command = 'verify';
    args.folder = positional[1] ?? '.';
  } else if (positional[0]) {
    args.folder = positional[0];
  }
  return args;
}

export class UsageError extends Error {}
