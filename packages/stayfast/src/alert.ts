import { readFileSync } from 'node:fs';
import type { Brand } from './brand.ts';
import type { StayfastConfig } from './config.ts';
import type { Finding } from './contract.ts';
import { issueLines, issueMarker, postIssues, type PlannedIssue } from './issues.ts';

export interface AlertOptions {
  brand: Brand;
  config: StayfastConfig;
  /** A JSON file with the event. Defaults to GITHUB_EVENT_PATH, where repository_dispatch puts its payload in client_payload. */
  event?: string;
  env?: NodeJS.ProcessEnv;
  onStatus?: (message: string) => void;
}

export interface AlertResult {
  issues: PlannedIssue[];
  note?: string;
}

export function readEvent(options: Pick<AlertOptions, 'brand' | 'event' | 'env'>): unknown {
  const env = options.env ?? process.env;
  const file = options.event ?? env.GITHUB_EVENT_PATH;
  if (!file) throw new Error(`${options.brand.command} alert reads an event from a file. Give one with --event, or run it in a repository_dispatch workflow.`);
  let event: any;
  try {
    event = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Couldn't read the event in ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return options.event || !event?.client_payload ? event : event.client_payload;
}

/**
 * Real-user data reports problems that already happened, so there's nothing to measure: each
 * plugin with fromEvent turns the event into findings, and each finding becomes an issue in
 * the investigate state, unless one is already open.
 */
export async function runAlert(options: AlertOptions): Promise<AlertResult> {
  const { brand } = options;
  const env = options.env ?? process.env;
  const event = readEvent(options);
  const listening = options.config.plugins.filter((p) => p.fromEvent);
  if (!listening.length) throw new Error(`No plugin in the config reads events. Add one with fromEvent, such as the real-user plugin.`);
  const issues: PlannedIssue[] = [];
  for (const plugin of listening) {
    for (const finding of await plugin.fromEvent!(event)) issues.push(fieldIssue(brand, plugin.id, finding));
  }
  const note = await postIssues(brand, env, issues, options.onStatus ?? (() => {}));
  return { issues, ...(note ? { note } : {}) };
}

export function fieldIssue(brand: Brand, plugin: string, finding: Finding): PlannedIssue {
  const key = `field:${plugin}:${finding.id}`;
  const lines = [
    finding.summary,
    ...(finding.fix ? ['', `**Where to start:** ${finding.fix}`] : []),
    '',
    '## Check a fix',
    '',
    'This came from real users, so no check in the suite covers it yet. The first step is to write one that reproduces it, such as a journey that does what they did or a page for the page-load plugin, and add it to the config. From then on, the same problem gets caught before merge.',
    '',
    `With the check in place, \`npx ${brand.command} verify\` compares a change with the last commit. After the fix ships, comparing this release with the next one in your analytics confirms it for real users.`,
    '',
    issueMarker(brand, key),
  ];
  return { key, title: finding.title, body: lines.join('\n') };
}

export function formatAlert(brand: Brand, result: AlertResult): string {
  if (!result.issues.length) return `${brand.name} alert\n\nThe event named no problem to open an issue for.\n`;
  return issueLines(`${brand.name} alert`, result.issues, result.note);
}
