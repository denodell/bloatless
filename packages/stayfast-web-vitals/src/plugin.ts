import { formatValue } from 'stayfast';
import type { Finding, MeasurementPlugin, Subject } from 'stayfast';

/**
 * An alert from your analytics: a Core Web Vital at the 75th percentile for one page, with the
 * attribution from the web-vitals library's attribution build for a typical slow visit. Only
 * the fields this plugin reads are listed; anything else is ignored.
 */
export interface WebVitalsAlert {
  metric: 'INP' | 'LCP' | 'CLS' | 'FCP' | 'TTFB';
  page: string;
  /** The 75th percentile now: milliseconds, or the CLS score. */
  value: number;
  /** The 75th percentile for the release before. */
  previous?: number;
  release?: string;
  previousRelease?: string;
  attribution?: InpAttribution & LcpAttribution & ClsAttribution;
}

interface InpAttribution {
  interactionTarget?: string;
  interactionType?: 'pointer' | 'keyboard';
  inputDelay?: number;
  processingDuration?: number;
  presentationDelay?: number;
  loadState?: string;
  longestScript?: { subpart?: string; intersectingDuration?: number; entry?: { sourceURL?: string; sourceFunctionName?: string; invoker?: string } };
}

interface LcpAttribution {
  target?: string;
  url?: string;
  timeToFirstByte?: number;
  resourceLoadDelay?: number;
  resourceLoadDuration?: number;
  elementRenderDelay?: number;
}

interface ClsAttribution {
  largestShiftTarget?: string;
  largestShiftValue?: number;
}

const METRICS = ['INP', 'LCP', 'CLS', 'FCP', 'TTFB'];

export const SHAPE =
  'Expected an alert like {"metric": "INP", "page": "/catalog", "value": 412, "previous": 180, "attribution": {...}}, a list of them, or {"alerts": [...]}. metric is one of INP, LCP, CLS, FCP and TTFB.';

export function realUsers(): MeasurementPlugin {
  return {
    id: 'realUsers',
    name: 'Real users',
    metrics: [],
    needs: {},
    reviewNotes: [
      "Check the change fixes what real users hit, not only the lab check written for it. The check reproduces one path, and the alert's attribution names the element and script people actually ran into.",
    ],
    async fromEvent(event) {
      return alertsOf(event).map(findingOf);
    },
  };
}

export function alertsOf(event: unknown): WebVitalsAlert[] {
  const list = Array.isArray(event) ? event : event && typeof event === 'object' && Array.isArray((event as any).alerts) ? (event as any).alerts : [event];
  return list.map((a: any, i: number) => {
    const where = list.length > 1 ? `Alert ${i + 1}: ` : '';
    if (!a || typeof a !== 'object') throw new Error(`${where}${SHAPE}`);
    if (!METRICS.includes(a.metric)) throw new Error(`${where}"${a.metric}" isn't a metric this plugin reads. ${SHAPE}`);
    if (typeof a.page !== 'string' || typeof a.value !== 'number') throw new Error(`${where}page and value are required. ${SHAPE}`);
    return a as WebVitalsAlert;
  });
}

const fmt = (metric: string, n: number) => formatValue(n, metric === 'CLS' ? 'score' : 'ms');
const shortUrl = (url: string) => url.replace(/^https?:\/\/[^/]+/i, '');

function list(items: string[]): string {
  return items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/** The part with the most time, of those given. */
function biggest<K extends string>(parts: [K, number | undefined][]): K | undefined {
  const known = parts.filter((p): p is [K, number] => typeof p[1] === 'number');
  return known.length ? known.reduce((a, b) => (b[1] > a[1] ? b : a))[0] : undefined;
}

export function findingOf(alert: WebVitalsAlert): Finding {
  const { metric, page, value, previous } = alert;
  const a = alert.attribution ?? {};
  const target = metric === 'INP' ? a.interactionTarget : metric === 'LCP' ? a.target : metric === 'CLS' ? a.largestShiftTarget : undefined;
  const subject: Subject = metric === 'INP' && target ? { kind: 'interaction', key: `${page} ${target}`, label: `${target} on ${page}` } : { kind: 'page', key: page, label: page };
  const title = previous !== undefined ? `${metric} on ${page} went from ${fmt(metric, previous)} to ${fmt(metric, value)} for real users` : `${metric} on ${page} is ${fmt(metric, value)} for real users`;
  const releases = alert.release ? [`Measured on ${alert.release}${alert.previousRelease ? `, compared with ${alert.previousRelease}` : ''}, at the 75th percentile.`] : [];
  const { summary, fix } = metric === 'INP' ? inp(alert, target) : metric === 'LCP' ? lcp(alert, target) : metric === 'CLS' ? cls(alert, target) : other(alert);
  return {
    id: `${metric}:${page}${target ? `:${target}` : ''}`,
    title,
    subject,
    source: 'field',
    summary: [...releases, ...summary].join(' '),
    ...(fix ? { fix } : {}),
  };
}

function inp(alert: WebVitalsAlert, target?: string) {
  const a = alert.attribution ?? {};
  const on = target ?? 'the page';
  const summary: string[] = [];
  if (target) summary.push(`The slow interactions are ${a.interactionType === 'keyboard' ? 'key presses' : 'clicks and taps'} on ${target}.`);
  const parts = [
    a.inputDelay !== undefined ? `${fmt('INP', a.inputDelay)} waiting to start` : '',
    a.processingDuration !== undefined ? `${fmt('INP', a.processingDuration)} running event handlers` : '',
    a.presentationDelay !== undefined ? `${fmt('INP', a.presentationDelay)} drawing the next frame` : '',
  ].filter(Boolean);
  if (parts.length) summary.push(`Of ${fmt('INP', alert.value)}, ${list(parts)}.`);
  const script = a.longestScript?.entry;
  const fn = script?.sourceFunctionName;
  if (script && (fn || script.sourceURL)) {
    summary.push(`The longest script was ${fn || 'an anonymous function'}${script.sourceURL ? ` in ${shortUrl(script.sourceURL)}` : ''}${script.invoker ? `, run by ${script.invoker}` : ''}${a.longestScript?.intersectingDuration ? `, for ${fmt('INP', a.longestScript.intersectingDuration)}` : ''}.`);
  }
  if (a.loadState && a.loadState !== 'complete') summary.push('Most of them happened while the page was still loading.');
  if (target) summary.push(`A Jankless journey that ${a.interactionType === 'keyboard' ? 'types into' : 'clicks'} ${target} on ${alert.page} would reproduce it in the lab.`);
  const slowest = biggest([
    ['input', a.inputDelay],
    ['processing', a.processingDuration],
    ['presentation', a.presentationDelay],
  ]);
  const fix =
    slowest === 'input'
      ? `Something else was running when people interacted with ${on}. Look for long tasks around then, such as hydration or a third-party script, and break them up.`
      : slowest === 'processing'
        ? `Break up the work in the event handlers for ${on}${fn ? `, starting with ${fn}` : ''}, or move what can wait until after the next paint.`
        : slowest === 'presentation'
          ? `Change less on screen after people interact with ${on}: render fewer elements, or avoid layout work that touches the whole page.`
          : undefined;
  return { summary, fix };
}

function lcp(alert: WebVitalsAlert, target?: string) {
  const a = alert.attribution ?? {};
  const summary: string[] = [];
  const resource = a.url ? shortUrl(a.url) : undefined;
  if (target) summary.push(`The largest element is ${target}${resource ? `, which loads ${resource}` : ''}.`);
  const parts = [
    a.timeToFirstByte !== undefined ? `${fmt('LCP', a.timeToFirstByte)} waiting for the server` : '',
    a.resourceLoadDelay !== undefined ? `${fmt('LCP', a.resourceLoadDelay)} before the resource started loading` : '',
    a.resourceLoadDuration !== undefined ? `${fmt('LCP', a.resourceLoadDuration)} loading it` : '',
    a.elementRenderDelay !== undefined ? `${fmt('LCP', a.elementRenderDelay)} before it was drawn` : '',
  ].filter(Boolean);
  if (parts.length) summary.push(`Of ${fmt('LCP', alert.value)}, ${list(parts)}.`);
  summary.push(`Adding ${alert.page} to the page-load plugin's pages would reproduce it in the lab.`);
  const slowest = biggest([
    ['server', a.timeToFirstByte],
    ['delay', a.resourceLoadDelay],
    ['load', a.resourceLoadDuration],
    ['render', a.elementRenderDelay],
  ]);
  const what = resource ?? 'the largest element';
  const fix =
    slowest === 'server'
      ? `Make the server respond sooner for ${alert.page}, such as by caching the page or moving work off the request.`
      : slowest === 'delay'
        ? `Start loading ${what} sooner: reference it in the HTML rather than from a script, and give it fetchpriority="high".`
        : slowest === 'load'
          ? `Make ${what} smaller, such as a compressed or resized image.`
          : slowest === 'render'
            ? `Draw ${target ?? 'the largest element'} sooner, with less JavaScript or CSS blocking the page before it.`
            : undefined;
  return { summary, fix };
}

function cls(alert: WebVitalsAlert, target?: string) {
  const a = alert.attribution ?? {};
  const summary: string[] = [];
  if (target) summary.push(`The largest shift${a.largestShiftValue !== undefined ? `, ${fmt('CLS', a.largestShiftValue)},` : ''} moved ${target}${a.loadState === 'complete' ? ' after the page had loaded' : a.loadState ? ' while the page was loading' : ''}.`);
  summary.push(
    a.loadState === 'complete'
      ? `A journey that does what people do on ${alert.page} would reproduce it in the lab.`
      : `Adding ${alert.page} to the page-load plugin's pages would reproduce it in the lab.`,
  );
  const fix = target ? `Reserve space for ${target} before it appears, with a width and height or a min-height, so what's around it doesn't move.` : undefined;
  return { summary, fix };
}

function other(alert: WebVitalsAlert) {
  return { summary: [`Adding ${alert.page} to the page-load plugin's pages would reproduce it in the lab.`], fix: undefined };
}
