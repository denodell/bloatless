# Bloatless

Bloatless compares two versions of your app's JavaScript, so you, or your AI agent, can check that a change made your pages lighter without breaking anything. It measures each build with [Sonda](https://sonda.dev), lists what to fix first, and checks each change against your last commit, or a pull request against its base.

## Set up

Bloatless reads the report from Sonda, Filip Sobol's bundle analyzer, so both go in as dev dependencies:

```sh
npm install -D bloatless sonda
```

Sonda's plugin goes in your bundler or framework config, with source maps enabled. Bloatless needs Sonda's JSON report, so `format` includes `'json'`. For Vite, that looks like this:

```js
import { defineConfig } from 'vite';
import Sonda from 'sonda/vite';

export default defineConfig({
  build: { sourcemap: true },
  plugins: [Sonda({ format: ['html', 'json'], open: false })],
});
```

Sonda's guides cover [webpack](https://sonda.dev/bundlers/webpack), [Rspack](https://sonda.dev/bundlers/rspack), [Rollup](https://sonda.dev/bundlers/rollup), [Rolldown](https://sonda.dev/bundlers/rolldown), [esbuild](https://sonda.dev/bundlers/esbuild), [Next.js](https://sonda.dev/frameworks/nextjs), [Nuxt](https://sonda.dev/frameworks/nuxt), [Astro](https://sonda.dev/frameworks/astro), [SvelteKit](https://sonda.dev/frameworks/sveltekit), and [Angular](https://sonda.dev/frameworks/angular-cli), and each one takes the same `format` and `open` options. With `open: false`, Sonda doesn't open its report after each build. Next.js builds need `next build --webpack`, because Sonda doesn't support Turbopack yet.

## Find what to fix first

You run Bloatless in your project folder. It runs your `build` script, reads the newest report in `.sonda`, and shows what each page downloads before it can run:

```sh
npx bloatless
```

```
Bloatless · Vite · 1 page

First-load JavaScript (brotli)
  /      149 KB

Top findings                                              saves about
 1  chart.js adds 57 KB to the first load                       57 KB
    src/utils/chart.js imports it normally, so the page downloads it
    before it can run.
    -> If it isn't needed for the first screen, load it with
       import() where it's used.
    bloatless why chart.js

 2  lodash adds 20 KB to the first load                         20 KB
    ...
```

Each finding is code on the first load that could load later instead. It's either a package your code imports normally, or a file that's meant to load lazily but gets pulled in by a normal import somewhere else. The saving is an estimate of the compressed bytes that would leave the first load, and it includes everything that goes with the change, such as a package's own dependencies. Sonda shows you what's in the bundle, and Bloatless tells you what to change first.

When a package turns up where you didn't expect it, `why` shows the chain of imports that brings it in:

```sh
npx bloatless why chart.js
```

```
/ loads it up front (55 KB):
  src/main.js
    -> src/utils/index.js
    -> src/utils/chart.js
    -> chart.js
```

In this example, a barrel file in `src/utils` is the reason a chart library loads on every page. `why` also takes a file path, such as `bloatless why src/editor.js`. For the full picture on one finding, `bloatless explain 1` shows the import chains, the files to change, and the steps to fix it.

## Check a change before you commit it

After you change something, `verify` compares your working tree with your last commit:

```sh
npx bloatless verify
```

```
Bloatless verify · against HEAD (c302ec3)

First-load JavaScript (brotli)
  /      149 KB -> 89 KB   -60 KB

Fixed
  chart.js adds 57 KB to the first load

Tests   214 passed (npm test)
Types   passed (tsc --noEmit)
Chrome  1 page loaded with no new errors

Smaller, and nothing broke.
```

It builds your last commit in a temporary git worktree, so your own files aren't touched, and it runs your `test` script and the type check. With `puppeteer-core` installed as a dev dependency, it also loads each page of both builds in your installed Chrome and reports new errors and failed requests, such as a lazy chunk that 404s. The exit code is 1 when a page got bigger or a check failed, so it works in scripts and CI. Running `bloatless` on a clean checkout saves the "before" build, which makes `verify` faster later.

### Time an interaction

A smaller bundle isn't always a faster page. When you load something lazily, the person who clicks the button that needs it has to wait for it to download. You can list the journeys people take most, such as opening the editor, in `package.json`, and `verify` times each one on both builds over a throttled Fast 3G connection:

```json
{
  "bloatless": {
    "journeys": [
      { "page": "/", "name": "Open the editor", "steps": [{ "action": "click", "selector": "#edit" }], "waitFor": ".editor" }
    ]
  }
}
```

```
Chrome  1 page loaded with no new errors
        "Open the editor" 814 ms (was 35 ms, on Fast 3G)

Smaller, but "Open the editor" now takes 814 ms on a slow connection, up from 35 ms.
```

A step is `{ "action": "click", "selector": … }`, `"hover"` with a `selector`, `"type"` with `text` and an optional `selector`, `"press"` with a `key`, or `"wait"` with `ms`, the same steps Jankless uses. `waitFor` is a selector that appears when the journey is done. A journey fails `verify` when it gets noticeably slower. If the trade is worth it to you, `maxMs` sets the slowest it may take, and it only fails above that. With [Jankless](https://github.com/denodell/jankless) installed, `verify` also compares how much jank each journey has. `--no-browser` skips the browser check.

## Let your agent fix it

Bloatless doesn't change your code. Your AI agent makes each change, and `verify` checks whether it made the page smaller without breaking anything.

The `bloatless-mcp` command, which comes with the `bloatless` package, is an MCP server with five tools: `check`, `explain`, `why`, `verify`, and `review`.

```json
{
  "mcpServers": {
    "bloatless": { "command": "npx", "args": ["-y", "--package", "bloatless", "bloatless-mcp"] }
  }
}
```

The repo also has an [agent skill](https://github.com/denodell/bloatless/blob/main/skills/bloatless/SKILL.md) with the loop the agent follows. It picks the top finding, makes one change and runs `verify`. Then a second agent reviews the change, and the first agent only commits it when both pass.

`bloatless review 1` writes the prompt for that second agent: the finding the change set out to fix, the `verify` receipt, the change itself, and the risks to check, such as a lazy load that makes a click slower. The second agent starts with none of the first agent's context, so it judges the change by what's in the prompt.

With Claude Code, you can copy the `skills/bloatless` folder into your project's `.claude/skills` folder.

## Comment on every pull request

The GitHub Action builds the pull request and its base branch, then posts one comment showing how first-load JavaScript changed on each page. It updates the same comment on later pushes instead of adding new ones.

```yaml
name: Bloatless
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  bloatless:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - uses: denodell/bloatless/action@v0
```

The comment lists only the pages that changed, and any finding the pull request adds or fixes, so it stays short on big apps:

> | Page | Before | After | Change | Budget |
> | --- | ---: | ---: | ---: | ---: |
> | `/` | 90 KB | 128 KB | +38 KB | **over 100 KB** |
>
> **New in this pull request**
> - date-fns adds 38 KB to the first load

If your app isn't in the repository's top folder, the action takes a `working-directory` input.

## Set a budget

A budget is the most first-load JavaScript a page can have. You set budgets in `package.json`, with `"*"` for every page that doesn't have its own:

```json
{
  "bloatless": {
    "budgets": {
      "/": "150 KB",
      "*": "200 KB"
    }
  }
}
```

Sizes are brotli compressed, the way a server sends them. Once budgets are set, `bloatless` shows each page against its budget, and `verify` fails when a change takes a page over its budget, or makes a page that's already over even bigger. A page that was over budget before your change doesn't fail `verify` unless the change makes it bigger.

In the GitHub Action, a pull request that goes over budget fails the check. When the extra size is worth it, a line in the pull request description that starts with `Bloatless:` and gives the reason lets it through, and the comment quotes the reason for reviewers.

## Options

```
bloatless [folder]             Build, measure, and list what to fix first
bloatless why <name> [folder]  Show which imports pull a package or file into the first load
bloatless explain <n> [folder] Show the import chains, files to change, and steps for finding n
bloatless verify [folder]      Check your changes against your last commit: size, tests, types, and Chrome
bloatless review [n] [folder]  Write a prompt for a second agent to review the change, against finding n
bloatless ci [folder]          Compare a pull request with its base, as the GitHub Action does
bloatless mcp [folder]         Start the MCP server, the same as bloatless-mcp

--all          Show every finding, not just the top 3
--json         Print machine-readable output
--no-cache     Measure again even if nothing changed
--base <ref>   The commit verify compares against, HEAD by default
--no-tests     Skip the tests in verify
--no-types     Skip the type check in verify
--no-browser   Skip the Chrome check in verify
--comment      In ci, post or update a comment on the pull request
```

A second run with no changes comes from a cache in `node_modules/.cache/bloatless`, so it's close to instant. If Sonda writes its reports somewhere other than `.sonda`, `"sonda": "reports/sonda"` in the `bloatless` settings tells Bloatless where they are.

## Requirements

Node.js 20.19 or later, Sonda with its JSON report enabled, and your project's dependencies installed.

## License

MIT
