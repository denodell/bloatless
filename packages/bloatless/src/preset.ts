import { measureCurrent, parseJourneys, parseSize, type Brand, type ExtraCommand, type Project, type Runtime, type UserConfig } from 'stayfast';
import { bloatless } from './plugin.ts';
import { loadMap } from './plugin.ts';
import { formatWhy, why } from './why.ts';
import { VERSION } from './version.ts';

export const BLOATLESS: Brand = {
  name: 'Bloatless',
  command: 'bloatless',
  configKey: 'bloatless',
  homepage: 'https://github.com/denodell/stayfast/tree/main/packages/bloatless',
  version: VERSION,
};

/**
 * Without a stayfast.config.ts, settings come from a "bloatless" key in package.json:
 *
 *   "bloatless": { "budgets": { "/": "150 KB", "*": "200 KB" }, "journeys": [...] }
 */
export function preset(project: Project): UserConfig {
  const raw = project.pkg.bloatless ?? {};
  const budgets: Record<string, number> = {};
  for (const [page, value] of Object.entries(raw.budgets ?? {})) {
    const bytes = parseSize(value);
    if (bytes === undefined) throw new Error(`The budget for "${page}" isn't a size bloatless understands: ${JSON.stringify(value)}. Use a number of bytes or a string like "150 KB".`);
    budgets[page] = bytes;
  }
  return {
    ...(typeof raw.build === 'string' || typeof raw.dir === 'string' ? { app: { ...(raw.build ? { build: raw.build } : {}), ...(raw.dir ? { dir: raw.dir } : {}) } } : {}),
    journeys: parseJourneys(raw.journeys, 'bloatless.journeys'),
    plugins: [bloatless({ budgets, ...(typeof raw.sonda === 'string' ? { sonda: raw.sonda } : {}) })],
  };
}

export const whyCommand: ExtraCommand = {
  name: 'why',
  usage: 'why <name> [folder]   Show which imports pull a package or file into the first load',
  target: { name: 'package or file', description: 'A package name such as "chart.js", or a file path such as "src/editor.js".', example: 'chart.js' },
  title: 'Why is this on first load',
  description: 'Show the chain of imports that brings a package or file into each page, from the page entry. Use it to find the import to change.',
  async run({ root, target, config, status }) {
    const plugin = config.plugins.find((p) => p.id === 'bundle');
    if (!plugin) throw new Error('why needs the Bloatless plugin in the config.');
    const now = await measureCurrent(root, { brand: BLOATLESS, config, plugins: [plugin], onStatus: status });
    const map = loadMap(now.dirs.bundle ?? '');
    if (!map) throw new Error('No module map from the last measurement. Run bloatless --no-cache and try again.');
    const result = why(map, target!);
    return { text: formatWhy(result), data: result, exitCode: result.found ? 0 : 1 };
  },
};

export const runtime: Runtime = {
  brand: BLOATLESS,
  preset,
  commands: [whyCommand],
  tagline: "Compare two versions of your app's JavaScript, and check that a change made it lighter without breaking anything.",
};
