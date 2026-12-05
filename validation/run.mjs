#!/usr/bin/env node
// Runs Bloatless on the real open-source apps in apps.json, one at a time.
// For each app: clone at the pinned commit, install, run any setup steps,
// analyze, then try each automatic fix on its own local branch.
// It never pushes: pushing is disabled in every clone it makes.
//
//   node validation/run.mjs                 every app, skipping ones already done
//   node validation/run.mjs --only outline  just these apps, comma separated
//   node validation/run.mjs --force         run apps again even if they have results
//   node validation/run.mjs --checks        run each app's tests and type check during fixes
//   node validation/run.mjs --no-fix        analyze only
//   node validation/run.mjs --work <dir>    where clones and results go

import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const cli = join(repoRoot, 'packages/bloatless/dist/cli.js');

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const option = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
};
const work = resolve(option('--work') ?? join(repoRoot, '..', 'bloatless-validation'));
const appsFile = resolve(option('--apps') ?? join(here, 'apps.json'));
const only = option('--only')?.split(',');
const force = flag('--force');
const checks = flag('--checks');
const noFix = flag('--no-fix');

const MINUTE = 60_000;

function log(message) {
  process.stdout.write(`[${new Date().toLocaleTimeString()}] ${message}\n`);
}

/** Run a command, streaming its output to a log file. Resolves with stdout, whatever the exit code. */
function run(argvWithOptions, { cwd, logFile, timeout = 30 * MINUTE }) {
  let args = [...argvWithOptions];
  let extra = {};
  if (typeof args.at(-1) === 'object') extra = args.pop();
  const dir = extra.cwd ? join(cwd, extra.cwd) : cwd;
  const attempt = (command) =>
    new Promise((done) => {
      const out = createWriteStream(logFile, { flags: 'a' });
      out.write(`\n$ (${dir}) ${command.join(' ')}\n`);
      const child = spawn(command[0], command.slice(1), { cwd: dir, env: { ...process.env, CI: '1' } });
      let stdout = '';
      const timer = setTimeout(() => child.kill('SIGTERM'), timeout);
      child.stdout.on('data', (d) => {
        stdout += d;
        out.write(d);
      });
      child.stderr.on('data', (d) => out.write(d));
      child.on('error', (err) => {
        clearTimeout(timer);
        out.end(`\n${err.message}\n`);
        done({ code: err.code === 'ENOENT' ? 'ENOENT' : 1, stdout });
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        out.end(signal ? `\nStopped: ${signal}\n` : '');
        done({ code: signal ? `timed out after ${timeout / MINUTE} minutes` : code, stdout });
      });
    });
  return attempt(args).then((res) =>
    // Node 25 no longer ships corepack. Fall back to running it through npx.
    res.code === 'ENOENT' && args[0] === 'corepack' ? attempt(['npx', '--yes', 'corepack', ...args.slice(1)]) : res,
  );
}

function git(cwd, ...args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(res.stderr || res.stdout).trim()}`);
  return res.stdout.trim();
}

function slug(text) {
  return text.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

async function step(summary, name, fn) {
  const started = Date.now();
  try {
    const result = await fn();
    summary.steps.push({ name, ok: true, seconds: Math.round((Date.now() - started) / 1000) });
    return result;
  } catch (err) {
    summary.steps.push({ name, ok: false, seconds: Math.round((Date.now() - started) / 1000), error: err.message });
    throw err;
  }
}

function ensureCli() {
  if (existsSync(cli)) return;
  log('Building bloatless first');
  const res = spawnSync('npm', ['run', 'build'], { cwd: repoRoot, stdio: 'inherit' });
  if (res.status !== 0) throw new Error('Building bloatless failed.');
}

async function runApp(app) {
  const clone = join(work, 'apps', app.name);
  const logFile = join(work, 'logs', `${app.name}.log`);
  const resultFile = join(work, 'results', `${app.name}.json`);
  const summary = { name: app.name, repo: app.repo, ref: app.ref, app: app.app, why: app.why, startedAt: new Date().toISOString(), steps: [], fixes: [], manual: [] };
  writeFileSync(logFile, `Bloatless run for ${app.name}\n`);

  try {
    await step(summary, 'clone', async () => {
      const url = existsSync(app.repo) ? resolve(app.repo) : `https://github.com/${app.repo}`;
      if (!existsSync(join(clone, '.git'))) {
        mkdirSync(clone, { recursive: true });
        git(clone, 'init', '-q');
        git(clone, 'remote', 'add', 'origin', url);
      }
      // Make pushing impossible from this clone.
      git(clone, 'remote', 'set-url', '--push', 'origin', 'pushing-is-disabled-for-the-bloatless-run');
      git(clone, 'fetch', '-q', '--depth', '1', 'origin', app.ref ?? 'HEAD');
      git(clone, 'checkout', '-q', '-f', '-B', 'bloatless-base', 'FETCH_HEAD');
      summary.commit = git(clone, 'rev-parse', 'HEAD');
    });

    await step(summary, 'install', async () => {
      const res = await run(app.install, { cwd: clone, logFile, timeout: 45 * MINUTE });
      if (res.code !== 0) throw new Error(`Install exited with ${res.code}. See ${logFile}.`);
    });

    for (const [i, command] of (app.prepare ?? []).entries()) {
      await step(summary, `prepare ${i + 1}`, async () => {
        const res = await run(command, { cwd: clone, logFile });
        if (res.code !== 0) throw new Error(`Setup step "${command.filter((c) => typeof c === 'string').join(' ')}" exited with ${res.code}. See ${logFile}.`);
      });
    }

    // Installs can touch lockfiles. Fix needs a clean tree, so keep those changes in a local commit.
    if (git(clone, 'status', '--porcelain')) {
      git(clone, 'add', '-A');
      git(clone, '-c', 'user.name=Bloatless run', '-c', 'user.email=run@bloatless.invalid', 'commit', '-q', '--no-verify', '-m', 'Local setup for the Bloatless run, not for upstream');
      summary.setupCommit = git(clone, 'rev-parse', 'HEAD');
      git(clone, 'branch', '-f', 'bloatless-base', 'HEAD');
    }

    const appDir = join(clone, app.app);
    summary.report = await step(summary, 'analyze', async () => {
      const res = await run(['node', cli, '--json', '--no-cache', appDir], { cwd: clone, logFile });
      if (res.code !== 0) throw new Error(`bloatless exited with ${res.code}. See ${logFile}.`);
      return JSON.parse(res.stdout);
    });
    log(`${app.name}: ${summary.report.findings.length} findings on ${summary.report.bundler}`);

    if (!noFix) {
      // A kept fix that changed packages leaves node_modules out of step with the base branch.
      let reinstall = false;
      const backToBase = async () => {
        git(clone, 'checkout', '-q', '-f', 'bloatless-base');
        if (reinstall) {
          const res = await run(app.install, { cwd: clone, logFile, timeout: 45 * MINUTE });
          if (res.code !== 0) throw new Error(`Reinstalling on the base branch exited with ${res.code}. See ${logFile}.`);
          reinstall = false;
        }
      };
      for (const [i, finding] of summary.report.findings.entries()) {
        const number = i + 1;
        await backToBase();
        const planRes = await run(['node', cli, 'fix', String(number), '--dry-run', '--json', appDir], { cwd: clone, logFile });
        let plan;
        try {
          plan = JSON.parse(planRes.stdout);
        } catch {
          summary.fixes.push({ number, title: finding.title, error: `Planning failed. See ${logFile}.` });
          continue;
        }
        if (plan.kind === 'manual') {
          summary.manual.push({ number, kind: finding.kind, title: finding.title, savings: finding.savings, summary: plan.summary, steps: plan.steps });
          continue;
        }

        const branch = `bloatless/${slug(finding.key)}`;
        git(clone, 'checkout', '-q', '-B', branch, 'bloatless-base');
        log(`${app.name}: trying fix ${number}, ${finding.title}`);
        const args = ['node', cli, 'fix', String(number), '--yes', '--json', '--no-browser', ...(checks ? [] : ['--no-tests', '--no-types']), appDir];
        const res = await run(args, { cwd: clone, logFile, timeout: 45 * MINUTE });
        let outcome;
        try {
          outcome = JSON.parse(res.stdout);
        } catch {
          summary.fixes.push({ number, title: finding.title, branch, error: `Fix failed to run. See ${logFile}.` });
          continue;
        }
        const entry = { number, kind: finding.kind, title: finding.title, estimate: finding.savings, branch, plan, outcome };
        if (outcome.kept) {
          if (plan.add?.length || plan.addDev?.length || plan.remove?.length || plan.commands?.length) reinstall = true;
          git(clone, 'add', '-A');
          git(clone, 'commit', '-q', '--no-verify', '-m', outcome.commitMessage ?? finding.title);
          entry.commit = git(clone, 'rev-parse', 'HEAD');
          entry.measured = outcome.verify ? outcome.verify.totalBefore - outcome.verify.totalAfter : undefined;
        }
        summary.fixes.push(entry);
      }
      await backToBase();
    }
  } catch (err) {
    summary.error = err.message;
    log(`${app.name}: stopped. ${err.message}`);
  }

  summary.finishedAt = new Date().toISOString();
  writeFileSync(resultFile, JSON.stringify(summary, null, 2));
  return summary;
}

async function main() {
  ensureCli();
  for (const d of ['apps', 'logs', 'results']) mkdirSync(join(work, d), { recursive: true });
  const apps = JSON.parse(readFileSync(appsFile, 'utf8')).filter((a) => !only || only.includes(a.name));
  log(`Running ${apps.length} app${apps.length === 1 ? '' : 's'}. Clones, logs and results go in ${work}`);
  for (const app of apps) {
    if (!force && existsSync(join(work, 'results', `${app.name}.json`))) {
      log(`${app.name}: already has results, skipping. Use --force to run it again.`);
      continue;
    }
    log(`${app.name}: starting`);
    const s = await runApp(app);
    const kept = s.fixes.filter((f) => f.outcome?.kept).length;
    log(`${app.name}: done. ${s.error ? 'Stopped early.' : `${kept} fix${kept === 1 ? '' : 'es'} kept, ${s.manual.length} for a person or agent.`}`);
  }
  log(`Finished. Run "node validation/report.mjs" to write the report.`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
