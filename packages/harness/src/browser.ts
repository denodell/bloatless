import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Journey, Step } from './contract.ts';
import { findInstalledPackage } from './packages.ts';

/**
 * The browser step of verify: load the before and after builds in headless
 * Chrome, and compare what a person would notice. New errors, failed requests,
 * slower interactions and, when Jankless is installed, jankier ones.
 */

export interface PageCheck {
  page: string;
  /** Errors, failed requests and exceptions on the after build that the before build didn't have. */
  newErrors: string[];
}

export interface InteractionCheck {
  name: string;
  page: string;
  /** Median milliseconds from the first step until waitFor appeared, or until the steps finished. */
  beforeMs?: number;
  afterMs?: number;
  /** True when the after build took noticeably longer. */
  slower: boolean;
  /** Why it couldn't be measured, when it couldn't. */
  error?: string;
  /** Jankless's smoothness verdict, when Jankless is installed. */
  smoothness?: { verdict: string; text: string };
}

export interface BrowserResult {
  status: 'passed' | 'failed' | 'skipped';
  note?: string;
  pages: PageCheck[];
  interactions: InteractionCheck[];
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
};

/** A static server for a build folder, falling back to index.html for app routes. */
export function serve(dir: string): Promise<{ url: string; close: () => Promise<void> }> {
  const root = resolve(dir);
  const server: Server = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    let file = normalize(join(root, path));
    if (!file.startsWith(root + sep) && file !== root) {
      res.writeHead(403).end();
      return;
    }
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    if (!existsSync(file)) {
      // Asset requests that miss are real 404s; page routes fall back to the app shell.
      if (extname(path)) {
        res.writeHead(404).end();
        return;
      }
      file = join(root, 'index.html');
    }
    let body: Buffer;
    try {
      body = readFileSync(file);
    } catch {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(body);
  });
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      done({ url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) });
    });
  });
}

/** Load a package the way the project would, picking the "import" entry of a subpath export. */
async function importFrom(root: string, name: string, subpath = '.'): Promise<any | undefined> {
  const dir = findInstalledPackage(root, name);
  if (!dir) return undefined;
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const exp = pkg.exports?.[subpath] ?? (subpath === '.' ? pkg.exports : undefined);
    const pick = (e: any): string | undefined =>
      typeof e === 'string' ? e : e ? (pick(e.import) ?? pick(e.node) ?? pick(e.default)) : undefined;
    const entry = pick(exp) ?? (subpath === '.' ? (pkg.module ?? pkg.main ?? 'index.js') : undefined);
    if (!entry) return undefined;
    return await import(pathToFileURL(join(dir, entry)).href);
  } catch {
    return undefined;
  }
}

const CHROME_PATHS = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

function chromePath(): string | undefined {
  return process.env.CHROME_PATH ?? process.env.JANKLESS_CHROME_PATH ?? CHROME_PATHS.find(existsSync);
}

export interface BrowserOptions {
  pages: string[];
  journeys: Journey[];
  /** Runs per interaction per build. The median is used. */
  runs?: number;
  /** Where Jankless keeps its baselines. */
  janklessDir: string;
  onStatus?: (message: string) => void;
}

export async function checkInBrowser(root: string, beforeDir: string, afterDir: string, options: BrowserOptions): Promise<BrowserResult> {
  const skipped = (note: string): BrowserResult => ({ status: 'skipped', note, pages: [], interactions: [] });
  const puppeteer = await importFrom(root, 'puppeteer-core');
  if (!puppeteer) return skipped('Install puppeteer-core as a dev dependency to check pages in Chrome.');
  const executablePath = chromePath();
  if (!existsSync(join(afterDir, 'index.html'))) return skipped('The build has no index.html to load.');

  const status = options.onStatus ?? (() => {});
  const launch = puppeteer.launch ?? puppeteer.default?.launch;
  const networks = puppeteer.PredefinedNetworkConditions ?? puppeteer.default?.PredefinedNetworkConditions;
  const args = ['--no-first-run', '--no-default-browser-check'];
  if (process.getuid?.() === 0) args.push('--no-sandbox');
  let browser: any;
  try {
    browser = await launch.call(puppeteer.default ?? puppeteer, {
      headless: true,
      args,
      ...(executablePath ? { executablePath } : { channel: 'chrome' }),
    });
  } catch (err) {
    return skipped(`Couldn't start Chrome: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}. Set CHROME_PATH to its location.`);
  }

  const before = await serve(beforeDir);
  const after = await serve(afterDir);
  try {
    // Pages: compare errors on the after build with the before build.
    const pages: PageCheck[] = [];
    for (const page of options.pages) {
      status(`Loading ${page} in Chrome`);
      const a = await loadAndCollect(browser, after.url + page);
      const b = await loadAndCollect(browser, before.url + page);
      const known = new Set(b.map(strip));
      pages.push({ page, newErrors: a.filter((e) => !known.has(strip(e))) });
    }

    // Interactions: time them on a throttled connection, so a lazy chunk's download shows.
    const interactions: InteractionCheck[] = [];
    const runs = options.runs ?? 3;
    for (const it of options.journeys) {
      status(`Timing "${it.name}"`);
      const check: InteractionCheck = { name: it.name, page: it.page, slower: false };
      try {
        check.beforeMs = await timeInteraction(browser, before.url, it, runs, networks?.['Fast 3G']);
        check.afterMs = await timeInteraction(browser, after.url, it, runs, networks?.['Fast 3G']);
        const muchSlower = check.afterMs - check.beforeMs > Math.max(100, check.beforeMs * 0.5);
        check.slower = it.maxMs !== undefined ? check.afterMs > it.maxMs : muchSlower;
      } catch (err) {
        check.error = err instanceof Error ? err.message.split('\n')[0] : String(err);
      }
      interactions.push(check);
    }
    await browser.close();
    browser = undefined;

    // Smoothness: Jankless compares the after build with the before build, when it's installed.
    const adhoc = await importFrom(root, 'jankless', './adhoc');
    const chrome = await importFrom(root, 'chrome-jankless');
    if (adhoc?.measureAdhoc && chrome?.chromeAdapter) {
      for (const [i, it] of options.journeys.entries()) {
        const check = interactions[i]!;
        if (check.error) continue;
        status(`Measuring smoothness of "${it.name}" with Jankless`);
        const steps = it.steps;
        const label = `harness-${it.name.replace(/[^\w-]+/g, '-')}`;
        const adapter = chrome.chromeAdapter({ ...(executablePath ? { executablePath } : {}), ...(process.getuid?.() === 0 ? { args: ['--no-sandbox'] } : {}) });
        try {
          await adhoc.measureAdhoc({ url: before.url + it.page, steps, label, baseline: 'record', dir: options.janklessDir }, { adapter });
          const outcome = await adhoc.measureAdhoc({ url: after.url + it.page, steps, label, baseline: 'compare', dir: options.janklessDir }, { adapter });
          check.smoothness = { verdict: outcome.verdict, text: String(outcome.text ?? '').split('\n')[0] ?? '' };
        } catch (err) {
          check.smoothness = { verdict: 'not-compared', text: err instanceof Error ? err.message.split('\n')[0]! : String(err) };
        }
      }
    }

    const failed =
      pages.some((p) => p.newErrors.length) ||
      interactions.some((i) => i.slower || i.error || i.smoothness?.verdict === 'worse');
    return { status: failed ? 'failed' : 'passed', pages, interactions };
  } finally {
    if (browser) await browser.close().catch(() => {});
    await before.close();
    await after.close();
  }
}

/** Error text without the server address, so the same error on both builds matches. */
function strip(message: string): string {
  return message.replace(/http:\/\/127\.0\.0\.1:\d+/g, '').replace(/\b[\w-]+-[A-Za-z0-9_-]{8}\.js\b/g, '[chunk].js');
}

async function loadAndCollect(browser: any, url: string): Promise<string[]> {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('console', (m: any) => {
    if (m.type() === 'error') errors.push(`Console error: ${m.text()}`);
  });
  page.on('pageerror', (e: any) => errors.push(`Uncaught error: ${e?.message ?? String(e)}`));
  const failedUrls = new Set<string>();
  page.on('response', (r: any) => {
    if (r.status() >= 400) {
      failedUrls.add(r.url());
      errors.push(`Request failed: ${r.url()} (${r.status()})`);
    }
  });
  page.on('requestfailed', (r: any) => {
    // A 404 is also reported as an aborted request; one line is enough.
    if (!failedUrls.has(r.url())) errors.push(`Request failed: ${r.url()} (${r.failure()?.errorText ?? 'failed'})`);
  });
  try {
    await page.goto(url, { waitUntil: 'networkidle0', timeout: 30_000 });
  } catch (err) {
    errors.push(`Page didn't load: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
  }
  await page.close();
  // Chrome logs a console error for every failed request too; one line each is enough.
  return [...new Set(errors.filter((e) => !/^Console error: Failed to load resource/.test(e)))];
}

async function timeInteraction(browser: any, origin: string, it: Journey, runs: number, network: unknown): Promise<number> {
  const times: number[] = [];
  for (let run = 0; run < runs; run++) {
    // A fresh context each run, so lazy chunks aren't already cached.
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    try {
      await page.goto(origin + it.page, { waitUntil: 'networkidle0', timeout: 30_000 });
      if (network) await page.emulateNetworkConditions(network);
      const start = Date.now();
      for (const step of it.steps) await runStep(page, step);
      if (it.waitFor) await page.waitForSelector(it.waitFor, { visible: true, timeout: 15_000 });
      times.push(Date.now() - start);
    } finally {
      await context.close();
    }
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)]!;
}

async function runStep(page: any, step: Step) {
  if (step.action === 'click') await page.click(step.selector);
  else if (step.action === 'hover') await page.hover(step.selector);
  else if (step.action === 'type') {
    if (step.selector) await page.type(step.selector, step.text);
    else await page.keyboard.type(step.text);
  } else if (step.action === 'press') await page.keyboard.press(step.key);
  else await new Promise((r) => setTimeout(r, step.ms));
}
