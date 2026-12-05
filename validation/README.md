# Bloatless on real apps

Before 1.0, Bloatless needs to prove itself on apps that people really use, not just on the fixtures. This folder runs it on nine popular open-source apps, tries every automatic fix, and writes a report of what it found.

The run doesn't push anything or open pull requests. Pushing is disabled in every clone the script makes, so a fix can only leave your machine if you choose to send it.

## The apps

| App | Bundler | Why it's in the set |
| --- | --- | --- |
| [Excalidraw](https://github.com/excalidraw/excalidraw) | Vite 5 | A large, popular drawing app in a pnpm monorepo, with heavy dependencies and plenty of lazy loading. |
| [Outline](https://github.com/outline/outline) | Vite 8 | A team knowledge base with a rich editor and many routes in one app, on Vite's new Rolldown builds. |
| [Docmost](https://github.com/docmost/docmost) | Vite 8 | A smaller wiki app whose client depends on a workspace editor package. |
| [Actual](https://github.com/actualbudget/actual) | Vite 8 | A budgeting app with a worker build, in a Yarn 4 monorepo. |
| [Immich](https://github.com/immich-app/immich) | SvelteKit on Vite 8 | A photo app, to check that Bloatless copes with a framework's own build steps. |
| [Element](https://github.com/element-hq/element-web) | webpack 5 | A big chat app with a TypeScript webpack config, in a pnpm monorepo run by nx. |
| [Jitsi Meet](https://github.com/jitsi/jitsi-meet) | webpack 5 | A video calling app that lists Vite too, with several bundles and wasm files. |
| [Mattermost](https://github.com/mattermost/mattermost) | webpack 5 | A large team chat app whose webpack is installed at the monorepo root, not in the app. |
| [OHIF Viewer](https://github.com/OHIF/Viewers) | Rsbuild | A medical imaging viewer whose config is at the repo root and named in the build script. |

Each app is pinned to a commit in `apps.json`, so a second run measures the same code. Plain esbuild apps are rare enough that none made the list.

## Run it

You'll need Node 22.18 or later, git, and about 15 GB of free disk space. pnpm and Yarn come from corepack, so they don't need installing first. The first run takes one to two hours, mostly installing dependencies.

```sh
npm install
node validation/run.mjs
node validation/report.mjs
```

Clones, logs and results go in a `bloatless-validation` folder next to the repo. The run stops cleanly after each app, so you can stop it and run it again later: apps that already have results are skipped. A few other options:

```sh
node validation/run.mjs --only outline,docmost   # just these apps
node validation/run.mjs --force                  # run apps again
node validation/run.mjs --checks                 # also run each app's tests and type check during fixes
node validation/run.mjs --no-fix                 # analyze only
```

Installing and building an app runs that project's own scripts on your machine, the same as cloning it to work on it would.

## What it does for each app

1. Clones the repo at the pinned commit, and disables pushing in the clone.
2. Installs the dependencies and runs any setup step listed in `apps.json`.
3. Runs `bloatless --json` on the app folder.
4. Tries each finding that has an automatic fix on its own local branch, called `bloatless/<finding>`. A fix that's kept is committed on that branch, with the receipt in the results. A fix that didn't help is undone.
5. Lists the findings that need a person or an agent, with the steps from `explain`.

If an install or setup step fails, the app stops early, and the report says which step and where its log is. That's usually something to fix in `apps.json`, such as a missing setup step, rather than a problem in Bloatless.

## After the run

`REPORT.md` has a table of every app, then each app's pages, findings and fixes. Each finding has a checkbox for you to mark whether it's a real win. The ones that aren't are as useful as the ones that are, because they show which checks need work before launch.

The kept fixes are the starting point for pull requests. Each one is a single commit on its own branch, on top of a local setup commit that isn't meant for upstream, so it can be cherry-picked onto the project's main branch.
