# Bloatless

Bloatless finds what's making your JavaScript heavy and lists it in plain words, sorted by how much you'd save. It works with Vite, webpack, and any other bundler that writes source maps.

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

It builds your last commit in a temporary git worktree, so your own files aren't touched, and it runs your `test` script and the type check. The exit code is 1 when a page got bigger or a check failed, so it works in scripts and CI. Running `bloatless` on a clean checkout saves the "before" build, which makes `verify` faster later.

## Use it from your AI agent

The [bloatless-mcp](https://www.npmjs.com/package/bloatless-mcp) package is an MCP server that gives your agent the same four steps: `analyze`, `why`, `explain` and `verify`. The agent makes the code change, and `verify` tells it whether the change worked.

```json
{
  "mcpServers": {
    "bloatless": { "command": "npx", "args": ["-y", "bloatless-mcp"] }
  }
}
```

## The checks

| Finding | What it means |
| --- | --- |
| Adds to the first load | A package your code imports normally is downloaded before the page can run. If it isn't needed for the first screen, loading it lazily takes it out of the first download. |
| Meant to load lazily, but ships in the first load | Something is loaded with `import()` in one place but imported normally somewhere else, so the lazy load does nothing. |
| Has a lighter replacement | A dependency has smaller or built-in alternatives, from the [e18e](https://e18e.dev) community's replacement lists. |
| Can't be trimmed | A package is only published as CommonJS, so the whole thing ships even if you use one function. |
| Copies ship | The same package is bundled more than once, usually as two versions. |

Each saving is an estimate of the compressed bytes that would leave the first load. Bloatless works it out from the import graph and the minified size of each module, and it counts everything that would go with the change, including a package's own dependencies.

## Options

```
bloatless [folder]            Build, measure, and list the top findings
bloatless why <name> [folder] Show which imports pull a package or file into the first load
bloatless verify [folder]     Check your changes against your last commit: size, tests, and types

--all          Show every finding, not just the top 3
--json         Print machine-readable output
--dir <path>   Read an existing build output folder, which needs source maps
--no-cache     Build again even if nothing changed
--base <ref>   The commit verify compares against, HEAD by default
--no-tests     Skip the tests in verify
--no-types     Skip the type check in verify
```

A second run with no changes comes from a cache in `node_modules/.cache/bloatless`, so it's close to instant.

## Bundler support

- **Vite** and Rollup-based setups, through Vite's own build with a hidden reporting plugin.
- **webpack 5**, through your `webpack.config.js`, `.mjs`, or `.cjs`. TypeScript configs aren't supported yet.
- **Anything else** that writes source maps. Bloatless runs your `build` script and reads the maps. You can also point it at a build you already have with `--dir dist`. Source maps say what's in each file but not who imports what, so `why` and the two lazy-loading checks aren't available this way.

Next.js support is planned.

## Requirements

Node.js 20.19 or later, and your project's dependencies installed.

## License

MIT
