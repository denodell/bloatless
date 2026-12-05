---
name: bloatless
description: Reduce a web app's JavaScript bundle size with Bloatless. Use when asked to make pages lighter or faster to load, cut bundle size, find heavy dependencies, or fix a Bloatless finding.
---

# Reducing bundle size with Bloatless

Bloatless measures the JavaScript each page downloads on first load, lists what makes it heavy, and checks every change. Use its MCP tools (`analyze`, `why`, `explain`, `fix`, `verify`) when they're available, and the `npx bloatless` CLI otherwise. The CLI commands have the same names, and `--json` gives machine-readable output.

## The loop

1. Make sure the working tree is clean. Commit or stash first, so each fix is measured and undone on its own.
2. Run `analyze`. Findings come biggest saving first.
3. Take the top finding that's on first load and call `fix` with its number.
   - If `fix` returns a codemod or a command, call it again with `apply: true` (CLI: `bloatless fix <n> --yes`). It applies the change, verifies it, and undoes it if the page didn't get smaller or a check failed.
   - If `fix` returns steps, the finding needs judgment. Follow the steps, using `why` and `explain` to find the import to change. Then run `verify`.
4. Keep a change only when `verify` reports `ok: true` and `smaller: true`. Otherwise undo it and try a different approach, or move to the next finding.
5. Commit each kept fix on its own, with the verify receipt's numbers in the commit message.
6. Run `analyze` again before the next fix. Fixing one finding can change the others.

## Rules

- One finding per commit. Don't batch fixes, or verify can't tell which one helped or broke something.
- Never claim a saving that `verify` didn't measure. The savings in `analyze` are estimates.
- Don't lazy-load code the first screen needs to render. If a package is used during the first render, leave it, or make the first render not need it.
- When loading something lazily, put the `import()` where the code is first needed, such as a click handler or a route, and keep loading states and errors handled.
- If the tests or type check fail after a change, fix the change or undo it. Don't change the tests to make them pass.
- When a duplicate package spans major versions, explain the options to the person instead of forcing one version.
