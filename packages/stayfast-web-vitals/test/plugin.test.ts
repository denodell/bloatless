import assert from 'node:assert/strict';
import { test } from 'node:test';
import { alertsOf, findingOf, realUsers, type WebVitalsAlert } from '../src/plugin.ts';

/** Shaped like what the web-vitals attribution build reports, reduced to the 75th percentile by your analytics. */
const INP: WebVitalsAlert = {
  metric: 'INP',
  page: '/catalog',
  value: 412,
  previous: 180,
  release: 'v1.4.2',
  previousRelease: 'v1.4.1',
  attribution: {
    interactionTarget: 'button.filter',
    interactionType: 'pointer',
    inputDelay: 40,
    processingDuration: 290,
    presentationDelay: 82,
    loadState: 'complete',
    longestScript: { subpart: 'processing-duration', intersectingDuration: 230, entry: { sourceURL: 'https://shop.test/assets/catalog-4f2a.js', sourceFunctionName: 'onFilterChange', invoker: 'BUTTON.filter.onclick' } },
  },
};

const LCP: WebVitalsAlert = {
  metric: 'LCP',
  page: '/',
  value: 3800,
  attribution: { target: 'img.hero', url: 'https://shop.test/images/hero.jpg', timeToFirstByte: 400, resourceLoadDelay: 2100, resourceLoadDuration: 900, elementRenderDelay: 400 },
};

const CLS: WebVitalsAlert = { metric: 'CLS', page: '/product', value: 0.24, previous: 0.04, attribution: { largestShiftTarget: 'div.banner', largestShiftValue: 0.21, loadState: 'dom-content-loaded' } };

test('an INP alert names the element, the slowest part and the script behind it', () => {
  const f = findingOf(INP);
  assert.equal(f.id, 'INP:/catalog:button.filter');
  assert.equal(f.title, 'INP on /catalog went from 180 ms to 412 ms for real users');
  assert.deepEqual(f.subject, { kind: 'interaction', key: '/catalog button.filter', label: 'button.filter on /catalog' });
  assert.equal(f.source, 'field');
  assert.equal(
    f.summary,
    'Measured on v1.4.2, compared with v1.4.1, at the 75th percentile. The slow interactions are clicks and taps on button.filter. Of 412 ms, 40 ms waiting to start, 290 ms running event handlers and 82 ms drawing the next frame. The longest script was onFilterChange in /assets/catalog-4f2a.js, run by BUTTON.filter.onclick, for 230 ms. A Jankless journey that clicks button.filter on /catalog would reproduce it in the lab.',
  );
  assert.equal(f.fix, 'Break up the work in the event handlers for button.filter, starting with onFilterChange, or move what can wait until after the next paint.');
});

test('the fix follows the slowest part of each metric', () => {
  const at = (attribution: WebVitalsAlert['attribution']) => findingOf({ ...INP, attribution: { ...INP.attribution, ...attribution } }).fix;
  assert.match(at({ inputDelay: 300, loadState: 'loading' })!, /^Something else was running when people interacted with button\.filter\./);
  assert.match(at({ presentationDelay: 400 })!, /^Change less on screen after people interact with button\.filter/);
  const keys = findingOf({ ...INP, release: undefined, attribution: { interactionTarget: '#search', interactionType: 'keyboard', loadState: 'loading', longestScript: { entry: { sourceURL: 'https://shop.test/app.js' } } } });
  assert.equal(keys.summary, 'The slow interactions are key presses on #search. The longest script was an anonymous function in /app.js. Most of them happened while the page was still loading. A Jankless journey that types into #search on /catalog would reproduce it in the lab.');
  assert.equal(keys.fix, undefined, 'no timing breakdown, no guess at the cause');
  const bare = findingOf({ metric: 'INP', page: '/', value: 300 });
  assert.equal(bare.title, 'INP on / is 300 ms for real users');
  assert.deepEqual(bare.subject, { kind: 'page', key: '/', label: '/' });
  assert.equal(bare.summary, '');

  const lcp = findingOf(LCP);
  assert.equal(lcp.id, 'LCP:/:img.hero');
  assert.equal(lcp.summary, "The largest element is img.hero, which loads /images/hero.jpg. Of 3800 ms, 400 ms waiting for the server, 2100 ms before the resource started loading, 900 ms loading it and 400 ms before it was drawn. Adding / to the page-load plugin's pages would reproduce it in the lab.");
  assert.equal(lcp.fix, 'Start loading /images/hero.jpg sooner: reference it in the HTML rather than from a script, and give it fetchpriority="high".');
  const lcpAt = (attribution: WebVitalsAlert['attribution']) => findingOf({ ...LCP, attribution: { ...LCP.attribution, ...attribution } }).fix;
  assert.match(lcpAt({ timeToFirstByte: 3000 })!, /^Make the server respond sooner for \//);
  assert.match(lcpAt({ resourceLoadDuration: 3000 })!, /^Make \/images\/hero\.jpg smaller/);
  assert.match(lcpAt({ elementRenderDelay: 3000 })!, /^Draw img\.hero sooner/);
  assert.equal(findingOf({ ...LCP, attribution: { elementRenderDelay: 1 } }).fix, 'Draw the largest element sooner, with less JavaScript or CSS blocking the page before it.');
  assert.equal(findingOf({ ...LCP, attribution: { resourceLoadDuration: 1 } }).fix, 'Make the largest element smaller, such as a compressed or resized image.');
  assert.equal(findingOf({ ...LCP, attribution: undefined }).fix, undefined);
});

test('a CLS alert says what moved and when', () => {
  const f = findingOf(CLS);
  assert.equal(f.title, 'CLS on /product went from 0.04 to 0.24 for real users');
  assert.equal(f.summary, "The largest shift, 0.21, moved div.banner while the page was loading. Adding /product to the page-load plugin's pages would reproduce it in the lab.");
  assert.equal(f.fix, "Reserve space for div.banner before it appears, with a width and height or a min-height, so what's around it doesn't move.");
  const late = findingOf({ ...CLS, attribution: { largestShiftTarget: 'ul.results', loadState: 'complete' } });
  assert.equal(late.summary, 'The largest shift moved ul.results after the page had loaded. A journey that does what people do on /product would reproduce it in the lab.');
  assert.equal(findingOf({ ...CLS, attribution: { largestShiftTarget: 'p' } }).summary.split('. ')[0], 'The largest shift moved p');
  const none = findingOf({ ...CLS, attribution: undefined });
  assert.equal(none.fix, undefined);
  assert.equal(findingOf({ metric: 'TTFB', page: '/', value: 1200 }).summary, "Adding / to the page-load plugin's pages would reproduce it in the lab.");
});

test('alerts come one at a time, as a list, or under alerts, and a bad one says what was expected', async () => {
  assert.equal(alertsOf(INP).length, 1);
  assert.equal(alertsOf([INP, LCP]).length, 2);
  assert.equal(alertsOf({ alerts: [INP, LCP, CLS] }).length, 3);
  assert.throws(() => alertsOf(null), /^Error: Expected an alert like/);
  assert.throws(() => alertsOf([INP, { metric: 'FID', page: '/', value: 1 }]), /^Error: Alert 2: "FID" isn't a metric this plugin reads\./);
  assert.throws(() => alertsOf({ metric: 'LCP', page: '/' }), /page and value are required/);

  const plugin = realUsers();
  assert.deepEqual(plugin.metrics, []);
  assert.equal(plugin.measure, undefined, 'real-user data is reported, not measured');
  assert.deepEqual((await plugin.fromEvent!({ alerts: [INP, CLS] })).map((f) => f.id), ['INP:/catalog:button.filter', 'CLS:/product:div.banner']);
});
