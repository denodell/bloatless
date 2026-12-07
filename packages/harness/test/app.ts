import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const cli = join(here, '../src/cli.ts');

export const git = (cwd: string, ...args: string[]) =>
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });

export interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run the harness command line in a child process. Async, so a test can serve a fake GitHub API at the same time. */
export function harness(args: string[], env: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', cli, ...args],
      { encoding: 'utf8', timeout: 300_000, env: { ...process.env, NO_COLOR: '1', GITHUB_EVENT_PATH: '', GITHUB_EVENT_NAME: '', GITHUB_STEP_SUMMARY: '', GITHUB_TOKEN: '', GITHUB_REPOSITORY: '', ...env } },
      (err, stdout, stderr) => done({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });
}

/**
 * A tiny app the harness can build and measure with a fake plugin. src/app.txt describes it:
 * "page <path> <bytes>" adds a page, "extra <name>" adds a finding, "error" adds an uncaught
 * error to the page, "delay <ms>" slows the button, and "broken" fails the build.
 */
const BUILD = `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const lines = readFileSync('src/app.txt', 'utf8').split('\\n').map((l) => l.trim()).filter(Boolean);
if (lines.includes('broken')) { console.error('src/app.txt: broken'); process.exit(1); }
console.log('building, which would corrupt --json output if it went to stdout');
const pages = [], extras = [];
let error = false, delay = 0;
for (const line of lines) {
  const [kind, a, b] = line.split(' ');
  if (kind === 'page') pages.push({ path: a, bytes: Number(b) });
  else if (kind === 'extra') extras.push(a);
  else if (kind === 'error') error = true;
  else if (kind === 'delay') delay = Number(a);
}
mkdirSync('dist', { recursive: true });
writeFileSync('dist/weight.json', JSON.stringify({ pages, extras }));
writeFileSync('dist/index.html', \`<!doctype html><input id="q"><button id="go">Go</button><p id="done" hidden>Done</p>
<script>document.getElementById('go').onclick = () => setTimeout(() => { document.getElementById('done').hidden = false }, \${delay})</script>
\${error ? '<script>throw new Error("boom")</script>' : ''}\`);
`;

const CONFIG = `import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const weight = {
  id: 'weight',
  name: 'Weight',
  metrics: [
    { id: 'bytes', name: 'page weight', unit: 'bytes', better: 'lower', noise: 'exact' },
    { id: 'render', name: 'render time', unit: 'ms', better: 'lower', noise: { floor: 5, maxIncreasePercent: 10 } },
  ],
  needs: { build: true },
  budgets: [{ metric: 'bytes', subject: '*', max: 5000 }, { metric: 'bytes', subject: '/about', max: 2500 }],
  reviewNotes: ['Check nothing was deleted just to make the number smaller.'],
  measure(ctx) {
    const data = JSON.parse(readFileSync(join(ctx.build.dir, 'weight.json'), 'utf8'));
    writeFileSync(join(ctx.cacheDir, 'seen.json'), JSON.stringify(data));
    const subject = (path) => ({ kind: 'page', key: path, label: path });
    return {
      values: [
        ...data.pages.map((p) => ({ metric: 'bytes', subject: subject(p.path), samples: [p.bytes] })),
        ...data.pages.map((p) => ({ metric: 'render', subject: subject(p.path), samples: Array(ctx.runs).fill(40) })),
      ],
      findings: data.extras.map((name, i) => ({
        id: 'extra:' + name,
        title: name + ' is loaded on every page',
        subject: subject('/'),
        source: 'lab',
        estimate: { metric: 'bytes', change: -1000 * (i + 1) },
        summary: name + ' adds weight to every page.',
        fix: 'Load ' + name + ' only where it is used.',
      })),
      notes: ['These numbers are made up for testing.'],
    };
  },
  explain(finding, ctx) {
    if (finding.id === 'extra:plain') return undefined;
    const seen = JSON.parse(readFileSync(join(ctx.cacheDir, 'seen.json'), 'utf8'));
    return { title: finding.title, steps: ['Remove the line from src/app.txt.'], files: [{ path: 'src/app.txt', line: 2 }, { path: 'build.mjs' }], detail: 'Measured on ' + seen.pages.length + ' pages.' };
  },
};

const soak = {
  id: 'soak',
  name: 'Soak',
  schedule: 'nightly',
  metrics: [{ id: 'nodes', name: 'DOM nodes', unit: 'count', better: 'lower', noise: 'exact' }],
  needs: {},
  measure: () => ({ values: [{ metric: 'nodes', subject: { kind: 'flow', key: 'soak', label: 'an hour of use' }, samples: [120] }], findings: [] }),
};

const quiet = { id: 'quiet', name: 'Quiet', metrics: [], needs: {} };

export default {
  app: { build: 'node build.mjs' },
  journeys: JOURNEYS,
  plugins: [weight, soak, quiet],
};
`;

export const APP = 'page / 3000\npage /about 2000\nextra chart\nextra moment\n';

export function makeApp(options: { journeys?: unknown[]; modules?: string } = {}): string {
  const parent = mkdtempSync(join(tmpdir(), 'harness-e2e-'));
  // Packages such as puppeteer-core are found by walking up, so the cache in the app's own node_modules stays separate.
  if (options.modules) symlinkSync(options.modules, join(parent, 'node_modules'), 'dir');
  const dir = join(parent, 'app');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'tiny', private: true, type: 'module', scripts: { test: 'node test.mjs', typecheck: 'node typecheck.mjs' } }),
  );
  writeFileSync(join(dir, 'build.mjs'), BUILD);
  writeFileSync(join(dir, 'test.mjs'), "import { existsSync } from 'node:fs';\nif (existsSync('src/fail')) { console.log('# pass 2\\n# fail 1'); process.exit(1); }\nconsole.log('# pass 3');\n");
  writeFileSync(join(dir, 'typecheck.mjs'), "import { existsSync } from 'node:fs';\nif (existsSync('src/typefail')) { console.log('src/app.ts(1,1): error TS2322'); process.exit(1); }\n");
  writeFileSync(join(dir, 'harness.config.mjs'), CONFIG.replace('JOURNEYS', JSON.stringify(options.journeys ?? [])));
  writeFileSync(join(dir, 'src/app.txt'), APP);
  writeFileSync(join(dir, '.gitignore'), 'node_modules\ndist\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  return dir;
}

export function setApp(dir: string, text: string) {
  writeFileSync(join(dir, 'src/app.txt'), text);
}
