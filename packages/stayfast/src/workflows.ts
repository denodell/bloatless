import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FIRST_LABEL } from './issues.ts';
import type { Runtime } from './runtime.ts';

/**
 * The after-merge loop as files in the project: a workflow that measures pull requests and
 * opens issues on main, one that opens issues from real-user alerts, one that runs the agent
 * when an issue's perf: label changes, one that moves an issue to perf:verify when its fix
 * merges, and the agent's prompt for each state.
 */

export const STATES = ['investigate', 'fix', 'review', 'verify'] as const;

export interface WrittenFile {
  path: string;
  status: 'written' | 'kept';
}

export function workflowFiles(runtime: Runtime): Record<string, string> {
  const cmd = runtime.brand.command;
  const tools = ['check', 'explain', 'verify', 'review', ...(runtime.commands ?? []).map((c) => c.name)].map((t) => `mcp__perf__${t}`).join(',');
  const labels = JSON.stringify(STATES.map((s) => `perf:${s}`));
  const setup = `      - uses: actions/checkout@v6
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v6
        with:
          node-version: 24
          cache: npm
      - run: npm ci`;

  return {
    '.github/workflows/perf.yml': `name: Performance
on:
  pull_request:
  push:
    branches: [main]
  schedule:
    - cron: '17 3 * * *'

permissions:
  contents: read
  pull-requests: write

jobs:
  perf:
    runs-on: ubuntu-latest
    steps:
${setup}

      - name: Compare the pull request with its base
        if: github.event_name == 'pull_request'
        run: npx ${cmd} ci --comment
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}

      - name: Open an issue for each regression
        if: github.event_name != 'pull_request'
        run: npx ${cmd} issues \${{ github.event_name == 'schedule' && '--nightly' || '' }}
        env:
          # Issues opened with the default token don't start other workflows, and the agent workflow needs to start.
          GITHUB_TOKEN: \${{ secrets.PERF_BOT_TOKEN }}
`,

    '.github/workflows/perf-alert.yml': `name: Real-user alert
on:
  repository_dispatch:
    types: [perf-alert]

permissions:
  contents: read

jobs:
  issue:
    runs-on: ubuntu-latest
    steps:
${setup}

      - name: Open an issue for each problem in the alert
        run: npx ${cmd} alert
        env:
          GITHUB_TOKEN: \${{ secrets.PERF_BOT_TOKEN }}
`,

    '.github/workflows/perf-agent.yml': `name: Performance agent
on:
  issues:
    types: [labeled]

permissions:
  contents: read

jobs:
  agent:
    if: contains(fromJSON('${labels}'), github.event.label.name)
    runs-on: ubuntu-latest
    concurrency: perf-issue-\${{ github.event.issue.number }}
    steps:
${setup}

      - id: state
        env:
          LABEL: \${{ github.event.label.name }}
        run: echo "name=\${LABEL#perf:}" >> "$GITHUB_OUTPUT"

      - uses: anthropics/claude-code-action@v1
        with:
          prompt: |
            Follow the instructions in .github/perf/\${{ steps.state.outputs.name }}.md
            for issue #\${{ github.event.issue.number }}.
          anthropic_api_key: \${{ secrets.ANTHROPIC_API_KEY }}
          github_token: \${{ secrets.PERF_BOT_TOKEN }}
          claude_args: |
            --mcp-config '{"mcpServers":{"perf":{"command":"npx","args":["${cmd}","mcp"]}}}'
            --allowedTools 'Read,Edit,Write,Glob,Grep,${tools},Bash(git:*),Bash(gh:*)'
`,

    '.github/workflows/perf-merged.yml': `name: Queue verification
on:
  pull_request:
    types: [closed]

jobs:
  verify:
    if: github.event.pull_request.merged && startsWith(github.head_ref, 'perf/issue-')
    runs-on: ubuntu-latest
    steps:
      - env:
          GH_TOKEN: \${{ secrets.PERF_BOT_TOKEN }}
          BRANCH: \${{ github.head_ref }}
        run: |
          gh issue edit "\${BRANCH#perf/issue-}" --repo "$GITHUB_REPOSITORY" \\
            --remove-label perf:review --add-label perf:verify
`,

    '.github/perf/investigate.md': `# Investigate a performance problem

The issue number is in your instructions. Read the issue with \`gh issue view <number>\`. Its body says
what got worse or what was found, between which commits, and the last good commit. If its "Check a fix"
command uses \`--nightly\`, set \`nightly: true\` on every \`verify\` call below.

1. Reproduce it. Call the \`verify\` tool with \`base\` set to the last good commit, and \`tests\`, \`types\`
   and \`browser\` set to false. If nothing is worse, comment on the issue that it no longer reproduces,
   with the receipt, close the issue and stop.
2. Find the commit that caused it. List the commits with \`git log --oneline <last good>..HEAD\`. When
   there's more than one, check out the commit in the middle, call \`verify\` with the same \`base\`, and
   keep halving until one commit is left. Check out the branch you started on when you're done.
3. Find the cause in that commit. Read its change with \`git show <sha>\`, and call \`check\` and
   \`explain\` for any finding on the same page or journey.
4. Comment on the issue with the commit, the cause, the files involved and the receipts that show it.
   Name the smallest change you'd expect to fix it.
5. Move the issue on with \`gh issue edit <number> --remove-label ${FIRST_LABEL} --add-label perf:fix\`.

If the issue's hidden marker starts with \`field:\`, it came from real users and no check covers it yet.
Before step 1, write one that reproduces it: a journey that does what the issue describes, or the page
added to the page-load plugin's pages. Add it to the ${cmd} config, call \`check\` to see the problem,
and commit the check on a branch named \`perf/issue-<number>\` and push it, so the fix builds on it. Then steps 3 to 5
apply, with the commit that caused it found from the release the issue names, if you can.

If you can't find the cause, comment with what you tried and leave the label as it is, so a person can
pick it up.
`,

    '.github/perf/fix.md': `# Fix a performance problem

The issue number is in your instructions. The issue body says what got worse, and the comments include
the investigation. If its "Check a fix" command uses \`--nightly\`, set \`nightly: true\` on \`verify\`.

1. Count the open pull requests from \`perf/\` branches with
   \`gh pr list --state open --json headRefName --jq '[.[] | select(.headRefName | startswith("perf/"))] | length'\`.
   If there are three or more, comment on the issue that the fix is queued and stop.
2. Create a branch named \`perf/issue-<number>\`. If the investigation already pushed one with a new
   check, check that branch out instead.
3. Make the smallest change that removes the cause found in the investigation. Don't change budgets,
   the ${cmd} config or the tests.
4. Call the \`verify\` tool before committing. It compares your change with the last commit. If it doesn't
   report ok and improved, try again. If you can't get there, comment on the issue with what you tried,
   move the issue back to \`perf:investigate\` and stop.
5. Commit the change, push the branch and open a draft pull request. Its description says
   \`Part of #<number>\` and includes the verify receipt.
6. Move the issue on with \`gh issue edit <number> --remove-label perf:fix --add-label perf:review\`.
`,

    '.github/perf/review.md': `# Review a performance fix

The issue number is in your instructions. Another agent made a fix for it, and you have none of that
agent's context. Your job is to find what's wrong with the fix.

1. Find the pull request with \`gh pr list --head perf/issue-<number> --json number,url\`, and check it
   out with \`gh pr checkout <pr>\`.
2. Find where the branch started with \`git merge-base origin/main HEAD\`.
3. Call the \`review\` tool with \`base\` set to that commit. The issue body ends with a hidden marker.
   When it starts with \`finding:\`, the part after the plugin name is the finding id: pass it as
   \`finding\`. When the issue's "Check a fix" command uses \`--nightly\`, set \`nightly: true\`. Then
   follow the prompt the tool returns.
4. Also check that the change doesn't touch budgets, the ${cmd} config or the tests, and that the cause
   in the investigation explains the problem in the issue.
5. If you find a problem, comment on the pull request with it, move the issue back with
   \`gh issue edit <number> --remove-label perf:review --add-label perf:fix\` and stop.
6. If you don't, mark the pull request ready with \`gh pr ready <pr>\` and comment on it with what you
   checked. Leave the issue in \`perf:review\` for a person to review and merge.
`,

    '.github/perf/verify.md': `# Verify a merged performance fix

The fix for the issue in your instructions has merged into main.

1. Read the issue with \`gh issue view <number>\` and find the last good commit in its body.
2. Call the \`verify\` tool with \`base\` set to the last good commit, and \`tests\`, \`types\` and
   \`browser\` set to false. If the issue's "Check a fix" command uses \`--nightly\`, set \`nightly: true\`.
3. If nothing is worse, close the issue with a comment that includes the receipt.
4. If something is still worse, comment with the receipt and how much the fix helped, and move the
   issue back with \`gh issue edit <number> --remove-label perf:verify --add-label ${FIRST_LABEL}\`,
   so a fix that only partly worked goes around again.
`,
  };
}

/** Write the files, keeping any that already exist unless force is set, since they're meant to be edited. */
export function writeWorkflows(root: string, runtime: Runtime, force = false): WrittenFile[] {
  return Object.entries(workflowFiles(runtime)).map(([path, text]) => {
    const full = join(root, path);
    if (existsSync(full) && !force) return { path, status: 'kept' as const };
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
    return { path, status: 'written' as const };
  });
}

export function formatWorkflows(runtime: Runtime, files: WrittenFile[]): string {
  const lines = files.map((f) => `${f.status === 'written' ? 'Wrote' : 'Kept '}  ${f.path}`);
  if (files.some((f) => f.status === 'kept')) lines.push('', `Files that already exist are kept. Run ${runtime.brand.command} workflows --force to replace them.`);
  lines.push(
    '',
    'The workflows need two repository secrets:',
    '  ANTHROPIC_API_KEY  for the agent',
    '  PERF_BOT_TOKEN     a token that can write issues, pull requests and contents. Issues opened with the',
    '                     default token don\'t start other workflows, so the agent needs a token of its own.',
  );
  return lines.join('\n');
}
