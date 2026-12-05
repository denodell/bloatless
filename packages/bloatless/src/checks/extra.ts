import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '../graph.ts';
import { kb, list } from '../format.ts';
import type { Finding } from '../types.ts';

/** Packages that exist to add features old browsers lack. */
const POLYFILLS = [
  /^core-js(-pure)?$/, /^regenerator-runtime$/, /^@babel\/polyfill$/, /^babel-polyfill$/, /^react-app-polyfill$/,
  /^whatwg-fetch$/, /^unfetch$/, /^es6-promise$/, /^promise-polyfill$/, /^intersection-observer$/,
  /^resize-observer-polyfill$/, /^@juggle\/resize-observer$/, /^url-polyfill$/, /^abortcontroller-polyfill$/,
  /^@webcomponents\/webcomponentsjs$/, /^smoothscroll-polyfill$/, /^focus-visible$/, /^element-closest$/,
  /^classlist-polyfill$/, /^custom-event-polyfill$/, /^array-flat-polyfill$/, /^globalthis$/,
];
/** Polyfills get their own finding, so the package checks leave them out. */
export function isPolyfill(name: string): boolean {
  return POLYFILLS.some((re) => re.test(name));
}
const LEGACY_IDS = /^(?:vite\/legacy-polyfills|virtual:vite\/legacy|\0?vite\/legacy)/;

/** Packages only meant for development. */
const DEVTOOLS = [
  /^@tanstack\/[\w-]*devtools/, /^@redux-devtools\//, /^redux-devtools/, /^redux-logger$/, /^@welldone-software\/why-did-you-render$/,
  /^react-devtools/, /^vconsole$/, /^eruda$/, /^mobx-react-devtools$/, /^@vue\/devtools/, /^vue-devtools/, /^stats\.js$/,
  /^@hookform\/devtools$/, /^jotai-devtools$/, /^zustand-devtools/, /^@apollo\/client-devtools/, /^msw$/,
];

const LOCALE_FILE = /(?:^|\/)(?:locales?|i18n|langs?|translations|nls|lang)\/([a-z]{2,3}(?:[-_][A-Za-z0-9]{2,4})?)(?:\/[\w.-]+)?\.(?:[mc]?js|json|ts)$/;
const ASSET_FILE = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|mp3|mp4|webm|wav)$/i;

const MIN_BYTES = 2_000;

function packageBytes(page: Page, match: (name: string, id: string) => boolean): Map<string, number> {
  const out = new Map<string, number>();
  for (const [id, bytes] of page.shares) {
    const pkg = page.graph.modules.get(id)?.package;
    const name = pkg?.name ?? (LEGACY_IDS.test(id) ? '@vitejs/plugin-legacy' : undefined);
    if (name && match(name, id)) out.set(name, (out.get(name) ?? 0) + bytes);
  }
  return out;
}

function browserslistOf(root: string): string | undefined {
  try {
    const rc = join(root, '.browserslistrc');
    if (existsSync(rc)) return readFileSync(rc, 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean).join(', ');
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const b = pkg.browserslist;
    if (typeof b === 'string') return b;
    if (Array.isArray(b)) return b.join(', ');
    if (b && Array.isArray(b.production)) return b.production.join(', ');
  } catch {
    // No browserslist.
  }
  return undefined;
}

/** Polyfills for old browsers on first load. */
export function polyfills(page: Page): Finding[] {
  const found = packageBytes(page, (name) => POLYFILLS.some((re) => re.test(name)) || name === '@vitejs/plugin-legacy');
  const bytes = [...found.values()].reduce((a, b) => a + b, 0);
  if (bytes < MIN_BYTES) return [];
  const names = [...found.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n);
  const targets = browserslistOf(page.graph.map.root);
  return [
    {
      kind: 'polyfills',
      key: 'polyfills',
      title: `Polyfills for old browsers add ${kb(bytes)} to the first load`,
      detail: `${list(names)} ${names.length === 1 ? 'adds' : 'add'} features that current browsers already have. Every visitor downloads them, even on a browser that doesn't need them.`,
      fix: targets
        ? `Your browserslist is "${targets}". Check which browsers you really support, narrow the list, for example to "defaults", and remove the polyfills those browsers don't need.`
        : 'Check which browsers you really support, set a browserslist that matches, for example "defaults", and remove the polyfills those browsers don\'t need.',
      savings: bytes,
      pages: [page.name],
      package: names[0],
    },
  ];
}

/** Every language's translations or locale data shipped to everyone. */
export function locales(page: Page): Finding[] {
  const byDir = new Map<string, { codes: Set<string>; bytes: number[]; owner: string }>();
  for (const [id, bytes] of page.shares) {
    const m = LOCALE_FILE.exec(id);
    if (!m) continue;
    const dir = id.slice(0, id.length - m[0].length + m[0].indexOf('/', 1));
    const owner = page.graph.modules.get(id)?.package?.name ?? dir;
    const entry = byDir.get(dir) ?? { codes: new Set(), bytes: [], owner };
    entry.codes.add(m[1]!.toLowerCase());
    entry.bytes.push(bytes);
    byDir.set(dir, entry);
  }
  const findings: Finding[] = [];
  for (const [dir, { codes, bytes, owner }] of byDir) {
    if (codes.size < 5) continue;
    // One language is needed; the rest could load on demand.
    const total = bytes.reduce((a, b) => a + b, 0);
    const savings = total - Math.max(...bytes);
    if (savings < MIN_BYTES) continue;
    const moment = owner === 'moment';
    findings.push({
      kind: 'locales',
      key: `locales:${dir}`,
      package: owner.includes('/') && !owner.startsWith('@') ? undefined : owner,
      title: `${codes.size} languages from ${owner} ship on first load`,
      detail: `Every visitor downloads the language data for all ${codes.size} languages in ${dir}, though each person only needs one.`,
      fix: moment
        ? 'With webpack, keep only the languages you use with new webpack.ContextReplacementPlugin(/moment[/\\\\]locale/, /en|sv/). Better still, replace moment, which doesn\'t need this.'
        : 'Load the language a person needs with import() when you know it, instead of importing them all up front.',
      savings,
      pages: [page.name],
    });
  }
  return findings;
}

/** Development builds and devtools in the production bundle. */
export function devBuilds(page: Page): Finding[] {
  const findings: Finding[] = [];
  const devFiles = new Map<string, number>();
  for (const [id, bytes] of page.shares) {
    if (!/\.development\.[mc]?js$/.test(id)) continue;
    const name = page.graph.modules.get(id)?.package?.name ?? id;
    devFiles.set(name, (devFiles.get(name) ?? 0) + bytes);
  }
  for (const [name, bytes] of devFiles) {
    if (bytes < MIN_BYTES) continue;
    findings.push({
      kind: 'dev-build',
      key: `dev-build:${name}`,
      package: name,
      title: `The development build of ${name} ships to production`,
      detail: 'Development builds include warnings and checks that make them bigger and slower than the production build.',
      fix: 'Your build isn\'t setting process.env.NODE_ENV to "production". Check the mode your bundler runs in, and any define or DefinePlugin settings.',
      savings: bytes,
      pages: [page.name],
    });
  }
  for (const [name, bytes] of packageBytes(page, (n) => DEVTOOLS.some((re) => re.test(n)))) {
    if (bytes < MIN_BYTES) continue;
    findings.push({
      kind: 'dev-build',
      key: `dev-build:${name}`,
      package: name,
      title: `${name} is a development tool, but it ships to production`,
      detail: `It adds ${kb(bytes)} that only helps while you're developing.`,
      fix: 'Load it only in development, for example with if (import.meta.env.DEV) { await import(\'…\') }, or render it behind a check that your bundler removes from production builds.',
      savings: bytes,
      pages: [page.name],
    });
  }
  return findings;
}

/** Code kept only because the bundler couldn't prove it was safe to drop. */
export function sideEffects(page: Page): Finding[] {
  const kept = page.graph.map.keptWithoutExports;
  if (!kept?.length) return [];
  const byOwner = new Map<string, { bytes: number; files: string[]; isPackage: boolean }>();
  for (const id of kept) {
    const bytes = page.shares.get(id);
    if (!bytes) continue;
    const pkg = page.graph.modules.get(id)?.package;
    const owner = pkg?.name ?? 'your code';
    const entry = byOwner.get(owner) ?? { bytes: 0, files: [], isPackage: Boolean(pkg) };
    entry.bytes += bytes;
    entry.files.push(id);
    byOwner.set(owner, entry);
  }
  const findings: Finding[] = [];
  for (const [owner, { bytes, files, isPackage }] of byOwner) {
    if (bytes < 3_000) continue;
    findings.push({
      kind: 'side-effects',
      key: `side-effects:${owner}`,
      package: isPackage ? owner : undefined,
      title: isPackage ? `${owner} keeps ${kb(bytes)} of code you don't use` : `${kb(bytes)} of your own code ships without being used`,
      detail: `${list(isPackage ? files.map((f) => f.slice(f.lastIndexOf(owner))) : files)} ${files.length === 1 ? 'is' : 'are'} in the bundle although nothing uses ${files.length === 1 ? 'its' : 'their'} exports. The bundler kept ${files.length === 1 ? 'it' : 'them'} because it couldn't tell whether running the code has side effects.`,
      fix: isPackage
        ? `Import from the specific file you need instead of the package root, or ask the ${owner} maintainers to add "sideEffects": false to its package.json.`
        : 'If these files only export things, add "sideEffects": false to your package.json, or list the files that really do have side effects, such as CSS imports.',
      savings: bytes,
      pages: [page.name],
    });
  }
  return findings;
}

/** Images, fonts and other files inlined into JavaScript as text. */
export function inlineAssets(page: Page): Finding[] {
  // Raw imports (?raw) are modules of their own; data: URLs are counted from the output files.
  const raw: [string, number][] = [];
  for (const [id, bytes] of page.shares) if (ASSET_FILE.test(id)) raw.push([id, bytes]);
  const dataUrls = page.chunks.flatMap((c) => c.inlineData ?? []);
  const total = raw.reduce((a, [, b]) => a + b, 0) + dataUrls.reduce((a, d) => a + d.compressedBytes, 0);
  if (total < 4_000) return [];
  // Name the asset files the page imports, which is where the data: URLs come from.
  const reach = page.hasGraph ? page.reach() : new Set<string>();
  const named = new Set(raw.map(([id]) => id));
  for (const m of page.graph.map.modules) if (ASSET_FILE.test(m.id) && reach.has(m.id)) named.add(m.id);
  const assets = [...named].map((id): [string, number] => [id, page.shares.get(id) ?? 0]);
  if (assets.length === 0) for (const d of dataUrls) assets.push([`a ${d.mime} file`, d.compressedBytes]);
  assets.sort((a, b) => b[1] - a[1]);
  const bundler = page.graph.map.bundler;
  return [
    {
      kind: 'inline-assets',
      key: 'inline-assets',
      title: `${assets.length} ${noun(assets.map(([id]) => id))} inlined into JavaScript ${assets.length === 1 ? 'adds' : 'add'} ${kb(total)}`,
      detail: `${list(assets.map(([id]) => id))} ${assets.length === 1 ? 'is' : 'are'} inlined as text, which is bigger than the file and has to download before the page can run.`,
      fix:
        bundler === 'vite'
          ? 'Import them as files so the browser loads them separately: lower build.assetsInlineLimit, and drop ?raw or ?inline from the imports.'
          : 'Serve them as files so the browser loads them separately, for example with webpack\'s asset/resource type or a lower url-loader limit.',
      savings: total,
      pages: [page.name],
    },
  ];
}

const FONT_FILE = /\.(?:woff2?|ttf|otf|eot)$/i;
const MEDIA_FILE = /\.(?:mp3|mp4|webm|wav)$/i;

function noun(ids: string[]): string {
  const one = ids.length === 1;
  if (ids.every((id) => FONT_FILE.test(id))) return one ? 'font' : 'fonts';
  if (ids.every((id) => !FONT_FILE.test(id) && !MEDIA_FILE.test(id))) return one ? 'image' : 'images';
  return one ? 'file' : 'files';
}
