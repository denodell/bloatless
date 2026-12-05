#!/usr/bin/env node
// Turns the results from run.mjs into one markdown report.
//
//   node validation/report.mjs               reads ../bloatless-validation/results
//   node validation/report.mjs --work <dir>

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const i = argv.indexOf('--work');
const work = resolve(i === -1 ? join(here, '..', '..', 'bloatless-validation') : argv[i + 1]);
const resultsDir = join(work, 'results');

const kb = (bytes) => {
  if (bytes === undefined || bytes === null) return '';
  const k = bytes / 1000;
  return k < 10 ? `${k.toFixed(1)} KB` : `${Math.round(k)} KB`;
};

export function buildReport(results) {
  const lines = ['# Bloatless on real apps', ''];
  const done = results.filter((r) => r.report);
  const kept = results.flatMap((r) => r.fixes.filter((f) => f.outcome?.kept));
  lines.push(
    `${results.length} app${results.length === 1 ? '' : 's'}, ${done.length} analyzed, ${results.length - done.length} stopped early. ` +
      `${kept.length} automatic fix${kept.length === 1 ? '' : 'es'} kept, saving ${kb(kept.reduce((a, f) => a + (f.measured ?? 0), 0))} of first-load JavaScript in total.`,
    '',
  );

  lines.push('| App | Bundler | Biggest page | Findings | Fixes kept | Measured saving | Status |', '| --- | --- | ---: | ---: | ---: | ---: | --- |');
  for (const r of results) {
    const biggest = r.report ? [...r.report.pages].sort((a, b) => b.compressedBytes - a.compressedBytes)[0] : undefined;
    const keptHere = r.fixes.filter((f) => f.outcome?.kept);
    const saved = keptHere.reduce((a, f) => a + (f.measured ?? 0), 0);
    const failedStep = r.steps.find((s) => !s.ok);
    lines.push(
      `| [${r.name}](https://github.com/${r.repo}) | ${r.report ? `${r.report.bundler} ${r.report.bundlerVersion ?? ''}`.trim() : ''} | ${biggest ? `\`${biggest.name}\` ${kb(biggest.compressedBytes)}` : ''} | ${r.report?.findings.length ?? ''} | ${keptHere.length} | ${saved ? kb(saved) : ''} | ${r.error ? `stopped at ${failedStep?.name ?? 'a step'}` : 'done'} |`,
    );
  }

  for (const r of results) {
    lines.push('', `## ${r.name}`, '', r.why ?? '', '');
    lines.push(`Commit [\`${(r.commit ?? r.ref ?? '').slice(0, 7)}\`](https://github.com/${r.repo}/tree/${r.commit ?? r.ref}), app folder \`${r.app}\`.`);
    if (r.error) {
      lines.push('', `**Stopped early:** ${r.error}`);
      const failed = r.steps.find((s) => !s.ok);
      if (failed) lines.push('', `The ${failed.name} step failed. If that's a setup problem rather than a Bloatless one, a setup step in apps.json usually fixes it.`);
    }
    if (!r.report) continue;

    lines.push('', '| Page | First load |', '| --- | ---: |');
    for (const p of [...r.report.pages].sort((a, b) => b.compressedBytes - a.compressedBytes).slice(0, 8)) {
      lines.push(`| \`${p.name}\` | ${kb(p.compressedBytes)} |`);
    }
    if (r.report.notes?.length) lines.push('', ...r.report.notes.map((n) => `> ${n}`));

    lines.push('', '### Findings', '');
    lines.push('Mark each one as you review it. A finding that isn\'t a real win shows which check needs work before launch.', '');
    r.report.findings.forEach((f, n) => {
      lines.push(`- [ ] **${n + 1}. ${f.title}** (about ${kb(f.savings)})`);
      lines.push(`  ${f.detail}`);
    });

    const fixes = r.fixes;
    if (fixes.length) {
      lines.push('', '### Automatic fixes', '');
      for (const f of fixes) {
        if (f.error) {
          lines.push(`- ${f.number}. ${f.title}: couldn't run. ${f.error}`);
        } else if (f.outcome?.kept) {
          lines.push(`- **Kept** ${f.number}. ${f.title}: estimated ${kb(f.estimate)}, measured ${kb(f.measured)}. Branch \`${f.branch}\`, commit \`${f.commit?.slice(0, 7)}\`.`);
        } else {
          lines.push(`- **Undone** ${f.number}. ${f.title}: ${f.outcome?.message ?? 'no outcome'}`);
        }
      }
    }
    if (r.manual.length) {
      lines.push('', '### Needs a person or an agent', '');
      for (const m of r.manual) lines.push(`- ${m.number}. ${m.title} (about ${kb(m.savings)})`);
    }
  }
  return lines.join('\n') + '\n';
}

function main() {
  if (!existsSync(resultsDir)) {
    console.error(`No results in ${resultsDir}. Run "node validation/run.mjs" first.`);
    process.exitCode = 1;
    return;
  }
  const results = readdirSync(resultsDir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(resultsDir, f), 'utf8')));
  const out = join(work, 'REPORT.md');
  writeFileSync(out, buildReport(results));
  console.log(`Wrote ${out}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
