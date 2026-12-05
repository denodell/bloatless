# Bloatless

Bloatless finds what's making your JavaScript heavy and lists it in plain words, sorted by how much you'd save. It works with Vite, webpack, Rspack, Rsbuild, esbuild, and any other bundler that writes source maps.

```sh
npx bloatless
```

You run that in your project folder and it builds the app, measures what each page downloads on first load, and prints the findings worth fixing first:

```
Bloatless · Vite 7.3.8 · 1 page

First-load JavaScript (brotli)
  /      120 KB

Top findings                                              saves about
 1  chart.js adds 58 KB to the first load                       58 KB
    src/utils/chart.js imports it normally, so the page downloads it
    before it can run.
    -> If it isn't needed for the first screen, load it with
       import() where it's used.
    bloatless why chart.js

 2  lodash can't be trimmed, so all 21 KB of it ships           21 KB
    ...
```

There's no plugin to install and no config file. Bloatless reads your existing bundler config, adds what it needs for the one build it runs, and leaves your own output folder alone.

## Find out why something is on first load

When a package turns up where you didn't expect it, `why` shows the chain of imports that brings it in:

```sh
npx bloatless why chart.js
```

```
/ loads it up front (56 KB):
  index.html
    -> src/main.js
    -> src/utils/index.js
    -> src/utils/chart.js
    -> chart.js
```

In this example, a barrel file in `src/utils` is the reason a chart library loads on every page. `why` also takes a file path, such as `bloatless why src/editor.js`.

For the full picture on one finding, `bloatless explain 1` shows the import chains, the files to change, and the steps to fix it.

### Time an interaction

A smaller bundle isn't always a faster page. When you load something lazily, the person who clicks the button that needs it has to wait for it to download. You can list the interactions people use most in `package.json`, and `verify` times each one on both builds over a throttled Fast 3G connection:

```json
{
  "bloatless": {
    "browser": {
      "interactions": [
        { "page": "/", "name": "Open the editor", "steps": [{ "click": "#edit" }], "waitFor": ".editor" }
      ]
    }
  }
}
```

```
Chrome  1 page loaded with no new errors
        "Open the editor" 814 ms (was 35 ms, on Fast 3G)

Smaller, but "Open the editor" now takes 814 ms on a slow connection, up from 35 ms.
```

A step is `{ "click": selector }`, `{ "hover": selector }`, `{ "type": [selector, text] }`, `{ "press": key }` or `{ "wait": ms }`, and `waitFor` is a selector that appears when the interaction is done. An interaction fails `verify` when it gets noticeably slower. If the trade is worth it to you, `maxMs` sets the slowest it may take, and it only fails above that. With [Jankless](https://github.com/denodell/jankless) installed, `verify` also compares how smooth each interaction is. `--no-browser` skips the browser check.

## Fix a finding

Some findings have a safe automatic fix. `fix` shows you the change before it makes it:

```sh
npx bloatless fix 2
```

```
Finding 2: lodash can't be trimmed, so all 21 KB of it ships (saves about 21 KB)

Switch 1 file from lodash to named imports from lodash-es, so the bundler can drop the functions you don't use.

--- a/src/main.js
+++ b/src/main.js
@@ -2,10 +2,10 @@
-import _ from 'lodash';
+import { capitalize } from 'lodash-es';
...

Then runs
  npm install lodash-es
  npm uninstall lodash

Apply this fix? It will be undone automatically if verify fails. [y/N]
```

Once you say yes, it makes the change and runs `verify`. If the page didn't get smaller, or a test or the type check failed, it puts your files and dependencies back the way they were. Your working tree needs to be clean first, so the fix can be checked and undone on its own.

The automatic fixes are:

- **lodash to lodash-es**, as named imports the bundler can trim. A file that uses lodash in a way that can't be converted safely, such as `_.chain`, is left alone and listed.
- **e18e's codemods** for packages that have one, such as `qs` and `object-assign`. These need `module-replacements-codemods` installed as a dev dependency, and `fix` tells you when that would help.
- **Deduping** a package installed twice at the same major version.

Other findings, like lazy loading, depend on how your app works, so `fix` gives you the steps instead. `--dry-run` shows the change without making it, and `--yes` applies it without asking.

## Check a change before you commit it

After you change something, `verify` compares your working tree with your last commit:

```sh
npx bloatless verify
```

```
Bloatless verify · against HEAD (c302ec3)

First-load JavaScript (brotli)
  /      120 KB -> 60 KB   -60 KB

Fixed
  chart.js adds 58 KB to the first load

Tests   214 passed (npm test)
Types   passed (tsc --noEmit)

Smaller, and nothing broke.
```

It builds your last commit in a temporary git worktree, so your own files aren't touched, and it runs your `test` script and the type check. With `puppeteer-core` installed as a dev dependency, it also loads each page of both builds in your installed Chrome and reports new errors and failed requests, such as a lazy chunk that 404s. The exit code is 1 when a page got bigger or a check failed, so it works in scripts and CI. Running `bloatless` on a clean checkout saves the "before" build, which makes `verify` faster later.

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

## Use it from your AI agent

The [bloatless-mcp](https://www.npmjs.com/package/bloatless-mcp) package is an MCP server that gives your agent the same tools: `analyze`, `why`, `explain`, `fix` and `verify`. The agent makes the changes that need judgment, and `verify` tells it whether each one worked.

```json
{
  "mcpServers": {
    "bloatless": { "command": "npx", "args": ["-y", "bloatless-mcp"] }
  }
}
```

The repo also has an [agent skill](https://github.com/denodell/bloatless/blob/main/skills/bloatless/SKILL.md) that teaches the agent the loop: one finding per commit, and only keep a change when `verify` passes. With Claude Code, you can copy the `skills/bloatless` folder into your project's `.claude/skills` folder.

## The checks

| Finding | What it means |
| --- | --- |
| Adds to the first load | A package your code imports normally is downloaded before the page can run. If it isn't needed for the first screen, loading it lazily takes it out of the first download. |
| Meant to load lazily, but ships in the first load | Something is loaded with `import()` in one place but imported normally somewhere else, so the lazy load does nothing. |
| Has a lighter replacement | A dependency has smaller or built-in alternatives, from the [e18e](https://e18e.dev) community's replacement lists. |
| Can't be trimmed | A package is only published as CommonJS, so the whole thing ships even if you use one function. |
| Copies ship | The same package is bundled more than once, usually as two versions. |
| Polyfills for old browsers | Code that adds features current browsers already have, such as core-js. |
| Languages ship on first load | Every language's data, such as moment's locales, downloads for every visitor. |
| Development build or tool | A development build, such as `react-dom.development.js`, or a devtools package ships to production. |
| Keeps code you don't use | The bundler kept files whose exports nothing uses, because it couldn't tell whether they have side effects. This one needs a Vite build. |
| Inlined into JavaScript | Images or fonts are inlined as text, which is bigger than the file and has to download before the page can run. |

Each saving is an estimate of the compressed bytes that would leave the first load. Bloatless works it out from the import graph and the minified size of each module, and it counts everything that would go with the change, including a package's own dependencies.

## Options

```
bloatless [folder]            Build, measure, and list the top findings
bloatless why <name> [folder] Show which imports pull a package or file into the first load
bloatless explain <n>         Show the import chains, files to change, and steps for finding n
bloatless fix <n>             Fix finding n where a safe automatic fix exists, then verify it
bloatless verify [folder]     Check your changes against your last commit: size, tests, and types
bloatless ci [folder]         Compare a pull request with its base, as the GitHub Action does

--all          Show every finding, not just the top 3
--json         Print machine-readable output
--dir <path>   Read an existing build output folder, which needs source maps
--no-cache     Build again even if nothing changed
--base <ref>   The commit verify compares against, HEAD by default
--no-tests     Skip the tests in verify
--no-types     Skip the type check in verify
--no-browser   Skip the Chrome check in verify
--metafile <p> For esbuild: run the build script, then read esbuild's metafile
--yes, -y      Apply a fix without asking
--dry-run      Show what a fix would change, without changing anything
--comment      In ci, post or update a comment on the pull request
```

A second run with no changes comes from a cache in `node_modules/.cache/bloatless`, so it's close to instant.

## Bundler support

- **Vite**, including Vite 8's Rolldown builds and SvelteKit, through Vite's own build with a hidden reporting plugin.
- **webpack 5** and **Rspack**, through your `webpack.config.js` or `rspack.config.js`. TypeScript configs work on Node 22.18 and later, and configs that import other TypeScript files need `jiti` installed.
- **Rsbuild**, through its own config and build API.
- **esbuild**, through its metafile. Have your build script write the metafile, then tell Bloatless where it is with `"metafile": "dist/meta.json"` in the `bloatless` settings, or `--metafile`. Bloatless runs your `build` script and reads it.
- **Anything else** that writes source maps. Bloatless runs your `build` script and reads the maps. You can also point it at a build you already have with `--dir dist`. Source maps say what's in each file but not who imports what, so `why` and the two lazy-loading checks aren't available this way.

Bloatless works out the bundler from the config file in your app folder. When your build script names a config somewhere else, such as `rsbuild build --config ../../rsbuild.config.ts`, it uses that one. In a monorepo, run it in the app's folder: the bundler can be installed at the repo root.

Next.js support is planned.

## Requirements

Node.js 20.19 or later, and your project's dependencies installed.

## License

MIT
