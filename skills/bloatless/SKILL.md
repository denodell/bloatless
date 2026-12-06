---
name: bloatless
description: Make a web app's pages lighter with Bloatless, one verified change at a time. Use when asked to cut bundle size, make pages load faster, find what's on first load that doesn't need to be, or fix a Bloatless finding.
---

# Making pages lighter with Bloatless

Bloatless reads the app's Sonda report, lists what's on each page's first load that could load later, and compares two versions of the app so you can prove a change helped. You make the changes. Use its MCP tools (`analyze`, `why`, `explain`, `verify`) when they're available, and the `npx bloatless` CLI otherwise. The CLI commands have the same names, and `--json` gives machine-readable output.

If Bloatless says Sonda isn't set up, follow the setup steps in its error message before anything else, and commit that change on its own.

## The loop

1. Make sure the working tree is clean. Commit or stash first, so each change is measured on its own.
2. Run `analyze`. Findings come biggest saving first.
3. Take the top finding that's on first load and run `explain` with its number. It gives the import chains, the files to change and the steps. Use `why` when you need to trace a package or file further.
4. Make the change.
5. Run `verify`. Keep the change only when it reports `ok: true` and `smaller: true`. Otherwise undo it with `git checkout -- .` and try a different approach, or move to the next finding.
6. Commit each kept change on its own, with the verify receipt's numbers in the commit message.
7. Run `analyze` again before the next change. Fixing one finding can change the others.

## Rules

- One finding per commit. Don't batch changes, or verify can't tell which one helped or broke something.
- Never claim a saving that `verify` didn't measure. The savings in `analyze` are estimates.
- Don't lazy-load code the first screen needs to render. If a package is used during the first render, leave it, or make the first render not need it.
- When loading something lazily, put the `import()` where the code is first needed, such as a click handler or a route, and keep loading states and errors handled.
- If `verify` reports an interaction got slower, the lazy load is costing users time. Preload it earlier, or leave it on first load and tell the person about the trade.
- If the tests or type check fail after a change, fix the change or undo it. Don't change the tests to make them pass.
