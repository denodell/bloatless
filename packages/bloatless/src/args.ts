export interface Args {
  command: 'analyze' | 'why' | 'verify' | 'fix' | 'explain' | 'ci';
  target?: string;
  folder: string;
  all: boolean;
  json: boolean;
  dir?: string;
  noCache: boolean;
  base?: string;
  tests?: boolean;
  types?: boolean;
  yes?: boolean;
  dryRun?: boolean;
  verify?: boolean;
  comment?: boolean;
  metafile?: string;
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
    else if (a === '--yes' || a === '-y') args.yes = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--comment') args.comment = true;
    else if (a === '--no-verify') args.verify = false;
    else if (a === '--no-types') args.types = false;
    else if (a === '--no-browser') args.browser = false;
    else if (a === '--base') {
      const v = argv[++i];
      if (!v) throw new UsageError('--base needs a commit, for example: bloatless verify --base main');
      args.base = v;
    } else if (a.startsWith('--base=')) args.base = a.slice('--base='.length);
    else if (a === '--dir') {
      const v = argv[++i];
      if (!v) throw new UsageError('--dir needs a folder, for example: bloatless --dir dist');
      args.dir = v;
    } else if (a.startsWith('--dir=')) args.dir = a.slice('--dir='.length);
    else if (a === '--metafile') {
      const v = argv[++i];
      if (!v) throw new UsageError('--metafile needs a path, for example: bloatless --metafile dist/meta.json');
      args.metafile = v;
    } else if (a.startsWith('--metafile=')) args.metafile = a.slice('--metafile='.length);
    else if (a.startsWith('-')) throw new UsageError(`Unknown option ${a}. Run bloatless --help to see the options.`);
    else positional.push(a);
  }
  if (positional[0] === 'why') {
    args.command = 'why';
    args.target = positional[1];
    if (!args.target) throw new UsageError('Tell me what to look for, for example: bloatless why chart.js');
    args.folder = positional[2] ?? '.';
  } else if (positional[0] === 'fix' || positional[0] === 'explain') {
    args.command = positional[0];
    args.target = positional[1];
    if (!args.target) throw new UsageError(`Tell me which finding, for example: bloatless ${positional[0]} 1`);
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
