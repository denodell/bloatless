import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectProject, type Brief, type Budget, type Finding as StayfastFinding, type MeasureContext, type MeasurementPlugin, type Project } from 'stayfast';
import { findSondaReport, sondaAdapter } from './adapters/sonda.ts';
import { analyze } from './analyze.ts';
import { explain } from './explain.ts';
import type { Finding, ModuleMap } from './types.ts';

export interface BloatlessOptions {
  /** Compressed first-load bytes allowed per page. "*" covers pages without their own budget. */
  budgets?: Record<string, number>;
  /** Where Sonda writes its JSON reports, relative to the project. Defaults to .sonda. */
  sonda?: string;
}

const MAP_FILE = 'module-map.json';

export const FIRST_LOAD = 'firstLoad';

/** Bundle size, measured from Sonda's report: first-load JavaScript per page, and what could load later. */
export function bloatless(options: BloatlessOptions = {}): MeasurementPlugin {
  const budgets: Budget[] = Object.entries(options.budgets ?? {}).map(([subject, max]) => ({ metric: FIRST_LOAD, subject, max }));
  return {
    id: 'bundle',
    name: 'Bundle size',
    metrics: [
      {
        id: FIRST_LOAD,
        name: 'first-load JavaScript',
        unit: 'bytes',
        better: 'lower',
        // The same code always builds to the same bytes, but compression can move a few hundred.
        noise: { floor: 200, maxIncreasePercent: 0.5 },
      },
    ],
    needs: { build: true },
    schedule: 'quick',
    budgets,
    reviewNotes: [
      'A package moved behind import() should start downloading before the person needs it, or the interaction that uses it gets slower.',
      'Code the first screen needs to render should stay on first load.',
      'A lazy load needs its loading state and its error handled.',
    ],
    preflight(root) {
      const project = detectProject(root, 'bloatless');
      if (!project.deps.sonda && !options.sonda) throw new Error(setupHelp(project));
    },
    async measure(ctx) {
      const map = readMap(ctx, options);
      writeFileSync(join(ctx.cacheDir, MAP_FILE), JSON.stringify(map));
      const report = analyze(map);
      return {
        values: report.pages.map((p) => ({
          metric: FIRST_LOAD,
          subject: { kind: 'page' as const, key: p.name, label: p.name },
          samples: [p.compressedBytes],
        })),
        findings: report.findings.map(toStayfastFinding),
        artifacts: [{ label: 'module map', path: join(ctx.cacheDir, MAP_FILE) }],
        notes: map.notes,
      };
    },
    async explain(finding, ctx) {
      const map = loadMap(ctx.cacheDir);
      if (!map) return undefined;
      const x = explain(map, analyze(map), finding.id);
      if (!x) return undefined;
      const brief: Brief = {
        title: x.finding.title,
        steps: x.steps,
        files: x.importers.map((path) => ({ path })),
        check: { metric: FIRST_LOAD, ...(x.finding.pages[0] ? { subject: x.finding.pages[0] } : {}) },
      };
      if (x.chains?.found) {
        const chains = x.chains.pages.slice(0, 3).map((p) => `${p.page}: ${p.chain.join(' -> ')}`);
        brief.detail = `How it gets onto first load:\n${chains.join('\n')}`;
      }
      return brief;
    },
  };
}

/** The module map saved by the last measurement, for explain and why. */
export function loadMap(dir: string): ModuleMap | undefined {
  const file = join(dir, MAP_FILE);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
}

function readMap(ctx: MeasureContext, options: BloatlessOptions): ModuleMap {
  const project = detectProject(ctx.root, 'bloatless');
  const sonda = options.sonda ?? '.sonda';
  if (!project.deps.sonda && !options.sonda) throw new Error(setupHelp(project));
  const report = findSondaReport(project.root, sonda, ctx.build?.startedAt ?? 0);
  if (!report) throw new Error(`The build didn't write a Sonda report to ${sonda}. ${setupHelp(project, true)}`);
  return sondaAdapter(project.root, report);
}

function toStayfastFinding(f: Finding): StayfastFinding {
  const page = f.pages[0] ?? '/';
  return {
    id: f.key,
    title: f.title,
    subject: { kind: 'page', key: page, label: page },
    source: 'lab',
    estimate: { metric: FIRST_LOAD, change: -f.savings },
    summary: f.detail,
    fix: f.fix,
  };
}

const SETUP: Record<string, string> = {
  next: "import Sonda from 'sonda/next' in next.config.ts, wrap your config with Sonda({ format: ['html', 'json'], open: false }), set productionBrowserSourceMaps: true, and build with \"next build --webpack\"",
  nuxt: "add Sonda({ format: ['html', 'json'], open: false }) from 'sonda/nuxt' to modules in nuxt.config.ts, and set sourcemap: { client: true }",
  astro: "add Sonda({ format: ['html', 'json'], open: false }) from 'sonda/astro' to integrations in astro.config.mjs, and set vite.build.sourcemap: true",
  sveltekit: "add Sonda({ format: ['html', 'json'], open: false }) from 'sonda/sveltekit' to plugins in vite.config.ts, and set build.sourcemap: true",
  angular: "set statsJson: true and sourceMap: { scripts: true } in angular.json, and change your build script to \"ng build && sonda-angular --format=json --no-open\"",
};

function frameworkOf(project: Project): string | undefined {
  const d = project.deps;
  return d.next ? 'next' : d.nuxt ? 'nuxt' : d.astro ? 'astro' : d['@angular/core'] ? 'angular' : d['@sveltejs/kit'] ? 'sveltekit' : undefined;
}

export function setupHelp(project: Project, installed = false): string {
  const framework = frameworkOf(project);
  const steps = framework ? SETUP[framework] : "add Sonda's plugin for your bundler with format: ['html', 'json'] and open: false, and enable source maps";
  const start = installed ? 'Check that Sonda is set up' : `Bloatless measures builds with Sonda (sonda.dev). Install it with "${project.packageManager} add -D sonda"`;
  return `${start}: ${steps}. Setup for each bundler and framework: https://sonda.dev/getting-started.html`;
}
