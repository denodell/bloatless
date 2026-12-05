import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findInstalledPackage } from '../adapters/shared.ts';
import type { Project } from '../detect.ts';
import { explain, findFinding } from '../explain.ts';
import type { Finding, ModuleMap, Report } from '../types.ts';
import { E18E_CODEMODS } from './data.ts';
import { filesMentioning } from './files.ts';
import { lodashToEs } from './lodash.ts';

export interface FileEdit {
  file: string;
  before: string;
  after: string;
}

export interface FixPlan {
  /** codemod: edits files and packages. command: runs a package manager command. manual: needs a person or an agent. */
  kind: 'codemod' | 'command' | 'manual';
  number: number;
  finding: Finding;
  /** One line on what the fix does. */
  summary: string;
  edits: FileEdit[];
  /** Packages to install as dependencies, and as dev dependencies. */
  add: string[];
  addDev: string[];
  remove: string[];
  commands: string[][];
  /** Files left alone because they couldn't be converted safely. */
  skipped: { file: string; reason: string }[];
  /** For manual fixes: what to do. */
  steps: string[];
}

export interface PlanContext {
  project: Project;
  map: ModuleMap;
  report: Report;
}

function readPackageJson(root: string): Record<string, any> {
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
}

export async function planFix(ctx: PlanContext, ref: string | number): Promise<FixPlan | undefined> {
  const found = findFinding(ctx.report, ref);
  if (!found) return undefined;
  const { finding, number } = found;
  const base: FixPlan = { kind: 'manual', number, finding, summary: '', edits: [], add: [], addDev: [], remove: [], commands: [], skipped: [], steps: [] };
  const manual = (summary: string, extra: string[] = []): FixPlan => ({
    ...base,
    kind: 'manual',
    summary,
    steps: [...extra, ...(explain(ctx.map, ctx.report, number)?.steps ?? [])],
  });

  const pkg = finding.package;
  if (pkg && (finding.kind === 'commonjs' || finding.kind === 'replaceable') && /^lodash(\.[a-z]+)?$/.test(pkg)) {
    return planLodash(ctx, base, pkg);
  }

  if (pkg && finding.kind === 'replaceable' && E18E_CODEMODS.includes(pkg)) {
    const codemods = await loadE18e(ctx.project.root);
    if (!codemods) {
      return manual(`e18e has a codemod for ${pkg}, but it isn't installed.`, [
        `Install it with "${installCommand(ctx.project, ['module-replacements-codemods'], true).join(' ')}", then run bloatless fix ${number} again. Or make the change yourself:`,
      ]);
    }
    return planE18e(ctx, base, pkg, codemods);
  }

  if (finding.kind === 'duplicate' && pkg) return planDedupe(ctx, base, pkg, manual);

  return manual('This one needs a judgment call about your code, so bloatless doesn\'t change it automatically. Your AI agent can make the change using these steps, or you can.');
}

function planLodash(ctx: PlanContext, base: FixPlan, pkg: string): FixPlan {
  const root = ctx.project.root;
  const files = filesMentioning(root, pkg);
  const edits: FileEdit[] = [];
  const skipped: FixPlan['skipped'] = [];
  for (const file of files) {
    const before = readFileSync(join(root, file), 'utf8');
    const result = lodashToEs(before);
    if (result.skipped) skipped.push({ file, reason: result.skipped });
    else if (result.changed) edits.push({ file, before, after: result.source });
  }
  const pkgJson = readPackageJson(root);
  const deps = { ...pkgJson.dependencies, ...pkgJson.devDependencies };
  const add = deps['lodash-es'] ? [] : ['lodash-es'];
  const removeAll = skipped.length === 0;
  const remove = removeAll && (pkgJson.dependencies?.[pkg] || pkgJson.devDependencies?.[pkg]) ? [pkg] : [];
  const addDev: string[] = [];
  const typesPkg = `@types/${pkg}`;
  if (removeAll && deps[typesPkg]) {
    remove.push(typesPkg);
    if (!deps['@types/lodash-es']) addDev.push('@types/lodash-es');
  }
  if (edits.length === 0) {
    return { ...base, kind: 'manual', summary: `Couldn't convert any imports of ${pkg} automatically.`, skipped, steps: explainSteps(ctx, base.number) };
  }
  return {
    ...base,
    kind: 'codemod',
    summary: `Switch ${edits.length} file${edits.length === 1 ? '' : 's'} from ${pkg} to named imports from lodash-es, so the bundler can drop the functions you don't use.`,
    edits,
    add,
    addDev,
    remove,
    skipped,
  };
}

type E18eCodemods = Record<string, (options?: unknown) => { transform: (input: { file: { filename: string; source: string } }) => string | Promise<string> }>;

/** e18e's codemods are optional: they bring a native parser, so bloatless only uses them when installed. */
async function loadE18e(root: string): Promise<E18eCodemods | undefined> {
  const tryImport = async (url: string) => {
    try {
      const mod = await import(url);
      return (mod.codemods ?? mod.default) as E18eCodemods;
    } catch {
      return undefined;
    }
  };
  try {
    const own = createRequire(import.meta.url).resolve('module-replacements-codemods');
    const found = await tryImport(pathToFileURL(own).href);
    if (found) return found;
  } catch {
    // Not installed next to bloatless.
  }
  const dir = findInstalledPackage(root, 'module-replacements-codemods');
  return dir ? tryImport(pathToFileURL(join(dir, 'index.js')).href) : undefined;
}

async function planE18e(ctx: PlanContext, base: FixPlan, pkg: string, codemods: E18eCodemods): Promise<FixPlan> {
  const root = ctx.project.root;
  const codemod = codemods[pkg]!();
  const edits: FileEdit[] = [];
  const skipped: FixPlan['skipped'] = [];
  for (const file of filesMentioning(root, pkg)) {
    const before = readFileSync(join(root, file), 'utf8');
    try {
      const after = await codemod.transform({ file: { filename: join(root, file), source: before } });
      if (after !== before) edits.push({ file, before, after });
      else skipped.push({ file, reason: 'the e18e codemod made no change' });
    } catch (err) {
      skipped.push({ file, reason: `the e18e codemod failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  const pkgJson = readPackageJson(root);
  const remove = skipped.length === 0 && (pkgJson.dependencies?.[pkg] || pkgJson.devDependencies?.[pkg]) ? [pkg] : [];
  if (edits.length === 0) {
    return { ...base, kind: 'manual', summary: `The e18e codemod for ${pkg} didn't change any files.`, skipped, steps: explainSteps(ctx, base.number) };
  }
  return { ...base, kind: 'codemod', summary: `Replace ${pkg} in ${edits.length} file${edits.length === 1 ? '' : 's'} using e18e's codemod.`, edits, remove, skipped };
}

function planDedupe(ctx: PlanContext, base: FixPlan, pkg: string, manual: (s: string, extra?: string[]) => FixPlan): FixPlan {
  const versions = [...new Set(ctx.map.modules.filter((m) => m.package?.name === pkg).map((m) => m.package!.version))];
  const majors = new Set(versions.map((v) => v.split('.')[0]));
  const pm = ctx.project.packageManager;
  if (majors.size > 1) {
    const why = pm === 'npm' ? `npm ls ${pkg}` : `${pm} why ${pkg}`;
    const override = pm === 'npm' ? '"overrides"' : pm === 'yarn' ? '"resolutions"' : '"pnpm.overrides"';
    return {
      ...base,
      kind: 'manual',
      summary: `The copies of ${pkg} are different major versions (${versions.join(', ')}), so deduping can't merge them. Someone has to decide which version the app should use.`,
      steps: [
        `Run "${why}" to see which packages depend on each version.`,
        `If one of your own dependencies needs the older version, check whether a newer release of it uses ${pkg} ${versions.at(-1)}, and upgrade it.`,
        `If the versions are compatible for what your app uses, force one version with ${override} in package.json.`,
        'Reinstall, then run bloatless verify to confirm the page got smaller and the tests and type check still pass.',
      ],
    };
  }
  if (pm === 'bun') return manual('bun has no dedupe command yet.');
  return {
    ...base,
    kind: 'command',
    summary: `Run "${pm} dedupe" so only one copy of ${pkg} is installed.`,
    commands: [[pm, 'dedupe']],
  };
}

function explainSteps(ctx: PlanContext, n: number): string[] {
  return explain(ctx.map, ctx.report, n)?.steps ?? [];
}

export function installCommand(project: Project, pkgs: string[], dev = false): string[] {
  const pm = project.packageManager;
  if (pm === 'npm') return ['npm', 'install', ...(dev ? ['--save-dev'] : []), ...pkgs];
  return [pm, 'add', ...(dev ? ['-D'] : []), ...pkgs];
}

export function uninstallCommand(project: Project, pkgs: string[]): string[] {
  const pm = project.packageManager;
  return pm === 'npm' ? ['npm', 'uninstall', ...pkgs] : [pm, 'remove', ...pkgs];
}
