import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { unifiedDiff } from '../src/fix/diff.ts';
import { lodashToEs } from '../src/fix/lodash.ts';
import { mask } from '../src/fix/mask.ts';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '../src/cli.ts');
const fixture = join(here, '../../../fixtures/vite-app');

test('mask blanks comments and strings but keeps positions and template expressions', () => {
  const src = "a // x\nb /* y */ 'q' `t${c}t`; r = /re'g/; d";
  const m = mask(src, { strings: true });
  assert.equal(m.length, src.length);
  assert.doesNotMatch(m, /x|y|q|re/);
  assert.match(m, /\$\{c\}/);
  assert.match(m, / d$/);
  // After a value, a slash is division, not a regex.
  assert.match(mask("a = b / c; e = 'z' / 2", { strings: true }), /b \/ c/);
  assert.match(mask(src, { strings: false }), /'q'/);
});

test('lodash default import becomes named imports, skipping comments and strings', () => {
  const src = [
    "import _ from 'lodash';",
    '// _.chain here is only a comment',
    'const s = "_.nope";',
    'export const a = _.capitalize(x) + _.upperFirst(`${_.capitalize(y)}`);',
  ].join('\n');
  const r = lodashToEs(src);
  assert.equal(r.changed, true);
  assert.equal(
    r.source,
    [
      "import { capitalize, upperFirst } from 'lodash-es';",
      '// _.chain here is only a comment',
      'const s = "_.nope";',
      'export const a = capitalize(x) + upperFirst(`${capitalize(y)}`);',
    ].join('\n'),
  );
});

test('lodash named, per-method and per-package imports move to lodash-es', () => {
  assert.equal(lodashToEs("import { debounce, throttle as t } from 'lodash';").source, "import { debounce, throttle as t } from 'lodash-es';");
  assert.equal(lodashToEs("import debounce from 'lodash/debounce';").source, "import { debounce } from 'lodash-es';");
  assert.equal(lodashToEs("import eq from 'lodash.isequal';").source, "import { isEqual as eq } from 'lodash-es';");
  assert.equal(lodashToEs("import type { Dictionary } from 'lodash';").source, "import type { Dictionary } from 'lodash-es';");
});

test('lodash members that clash with a local name get an alias', () => {
  const r = lodashToEs("import _ from 'lodash';\nconst merge = 1;\nexport const m = _.merge({}, {}) + merge;");
  assert.equal(r.source, "import { merge as lodashMerge } from 'lodash-es';\nconst merge = 1;\nexport const m = lodashMerge({}, {}) + merge;");
});

test('lodash files that can\'t be converted safely are left alone with a reason', () => {
  assert.match(lodashToEs("import _ from 'lodash';\n_.chain([1]).value();").skipped!, /_\.chain/);
  assert.match(lodashToEs("import _ from 'lodash';\n[1].map(_);").skipped!, /directly/);
  assert.match(lodashToEs("const _ = require('lodash');").skipped!, /require/);
  assert.match(lodashToEs("import fp from 'lodash/fp';").skipped!, /lodash\/fp/);
  assert.equal(lodashToEs("import x from 'lodash-es';").changed, false);
});

test('unifiedDiff shows removed lines before added ones, with context', () => {
  const d = unifiedDiff('a.js', 'one\ntwo\nthree\nfour', 'one\nTWO\nthree\nfour');
  assert.equal(d, ['--- a/a.js', '+++ b/a.js', '@@ -1,4 +1,4 @@', ' one', '-two', '+TWO', ' three', ' four'].join('\n'));
  assert.equal(unifiedDiff('a.js', 'same', 'same'), '');
});

const git = (cwd: string, ...args: string[]) =>
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });

function fixtureCopy(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bloatless-fix-'));
  for (const f of ['index.html', 'package.json', 'package-lock.json', 'src', 'node_modules']) {
    // Leave out packages the lockfile doesn't know about, such as a locally built Jankless: npm install removes them.
    cpSync(join(fixture, f), join(dir, f), {
      recursive: true,
      filter: (p) => !p.includes('node_modules/.cache') && !/node_modules\/(chrome-)?jankless(\/|$)/.test(p),
    });
  }
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  return dir;
}

const run = (dir: string, ...args: string[]) =>
  spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args, dir], { encoding: 'utf8', timeout: 300_000 });

const canRun = existsSync(join(fixture, 'node_modules')) && !process.env.BLOATLESS_OFFLINE;

test('fix end to end: lodash moves to lodash-es and the fix is kept', { skip: !canRun && 'fixture not installed, or BLOATLESS_OFFLINE set' }, () => {
  const dir = fixtureCopy();
  const res = run(dir, 'fix', 'lodash', '--yes', '--json');
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const outcome = JSON.parse(res.stdout);
  assert.equal(outcome.kept, true);
  assert.ok(outcome.verify.totalBefore - outcome.verify.totalAfter > 15_000);
  assert.match(readFileSync(join(dir, 'src/main.js'), 'utf8'), /import \{ capitalize \} from 'lodash-es';/);
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  assert.ok(pkg.dependencies['lodash-es']);
  assert.equal(pkg.dependencies.lodash, undefined);
  // Dev dependencies must survive the install, even though the build set NODE_ENV=production.
  assert.ok(existsSync(join(dir, 'node_modules/vite')));
});

test('fix end to end: a failing test undoes the fix completely', { skip: !canRun && 'fixture not installed, or BLOATLESS_OFFLINE set' }, () => {
  const dir = fixtureCopy();
  const pkgPath = join(dir, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  pkg.scripts.test = 'node -e "process.exit(1)"';
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  git(dir, 'commit', '-qam', 'failing test');
  const listInstalled = () => readdirSync(join(dir, 'node_modules')).filter((n) => n !== '.cache').sort();
  const installed = listInstalled();

  const res = run(dir, 'fix', 'lodash', '--yes', '--json');
  assert.equal(res.status, 1);
  const outcome = JSON.parse(res.stdout);
  assert.equal(outcome.kept, false);
  assert.match(outcome.message, /the tests failed/);
  assert.equal(git(dir, 'status', '--porcelain').stdout.trim(), '');
  assert.deepEqual(listInstalled(), installed);
});

test('fix refuses to start with uncommitted changes, and dry runs change nothing', { skip: !existsSync(join(fixture, 'node_modules')) && 'fixture not installed' }, () => {
  const dir = fixtureCopy();
  const dry = run(dir, 'fix', 'lodash', '--dry-run');
  assert.equal(dry.status, 0);
  assert.match(dry.stdout, /-import _ from 'lodash';\n\+import \{ capitalize \} from 'lodash-es';/);
  assert.equal(git(dir, 'status', '--porcelain').stdout.trim(), '');

  writeFileSync(join(dir, 'src/extra.js'), 'export {}\n');
  const res = run(dir, 'fix', 'lodash', '--yes');
  assert.equal(res.status, 1);
  assert.match(res.stderr, /uncommitted changes/);
});
