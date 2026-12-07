import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Journey, MeasurementPlugin, Step } from './contract.ts';
import type { Project } from './project.ts';

export interface AppConfig {
  /** The command that builds the app. Defaults to the build script. */
  build?: string;
  /** The folder with the built pages, for the Chrome check. Found automatically when it's left out. */
  dir?: string;
}

export interface StayfastConfig {
  app: AppConfig;
  /** What a change is compared with: a fresh build of the base commit, or a stored result. */
  reference: 'fresh' | 'stored';
  journeys: Journey[];
  plugins: MeasurementPlugin[];
}

export type UserConfig = Partial<Omit<StayfastConfig, 'journeys'>> & { journeys?: unknown[] };

export function defineConfig(config: UserConfig): UserConfig {
  return config;
}

const CONFIG_FILES = ['stayfast.config.ts', 'stayfast.config.mts', 'stayfast.config.mjs', 'stayfast.config.js'];

/**
 * A config file wins. Without one, a preset such as Bloatless supplies the config from
 * its own settings in package.json.
 */
export async function loadConfig(project: Project, preset?: (project: Project) => UserConfig): Promise<StayfastConfig> {
  const file = CONFIG_FILES.map((f) => join(project.root, f)).find(existsSync);
  let user: UserConfig | undefined;
  if (file) {
    try {
      const mod = await import(pathToFileURL(file).href);
      user = mod.default ?? mod;
    } catch (err) {
      const hint = file.endsWith('ts') ? ' TypeScript config files need Node 22.18 or later.' : '';
      throw new Error(`Couldn't load ${file}: ${err instanceof Error ? err.message : String(err)}.${hint}`);
    }
  } else if (preset) {
    user = preset(project);
  }
  if (!user) throw new Error(`No stayfast.config.ts in ${project.root}. It lists the plugins to measure with.`);
  const journeys = parseJourneys(user.journeys);
  const plugins = user.plugins ?? [];
  if (plugins.length === 0) throw new Error('The config has no plugins, so there is nothing to measure.');
  return { app: user.app ?? {}, reference: user.reference ?? 'fresh', journeys, plugins };
}

export function parseJourneys(value: unknown, where = 'journeys'): Journey[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`"${where}" should be a list of journeys.`);
  return value.map((it: any, i) => {
    const at = `${where}[${i}]`;
    if (typeof it?.name !== 'string' || !Array.isArray(it?.steps) || it.steps.length === 0) {
      throw new Error(`${at} needs a "name" and at least one step in "steps".`);
    }
    const steps = it.steps.map((s: any, j: number) => parseStep(s, `${at}.steps[${j}]`));
    return {
      name: it.name,
      page: typeof it.page === 'string' ? it.page : '/',
      steps,
      ...(typeof it.waitFor === 'string' ? { waitFor: it.waitFor } : {}),
      ...(it.loop === true ? { loop: true } : {}),
      ...(typeof it.maxMs === 'number' ? { maxMs: it.maxMs } : {}),
    };
  });
}

function parseStep(s: any, at: string): Step {
  const ok =
    ((s?.action === 'click' || s?.action === 'hover') && typeof s.selector === 'string') ||
    (s?.action === 'type' && typeof s.text === 'string') ||
    (s?.action === 'press' && typeof s.key === 'string') ||
    (s?.action === 'wait' && typeof s.ms === 'number');
  if (!ok) {
    throw new Error(
      `${at} should be one of { "action": "click", "selector": … }, { "action": "hover", "selector": … }, ` +
        '{ "action": "type", "text": …, "selector"?: … }, { "action": "press", "key": … } or { "action": "wait", "ms": … }.',
    );
  }
  return s as Step;
}
