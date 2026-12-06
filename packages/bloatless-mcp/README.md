# bloatless-mcp

An MCP server for [Bloatless](https://github.com/denodell/bloatless). Your AI agent can use it to find what's on each page's first load that could load later, make one change at a time, and check that each change made the page smaller without breaking anything.

## Setup

Bloatless measures builds with [Sonda](https://sonda.dev), so your project needs Sonda set up first, as the [Bloatless README](https://github.com/denodell/bloatless#set-up) describes. Then you add the server to your agent's MCP config. The server runs in the folder your agent starts it in, which should be the project folder with your `package.json`:

```json
{
  "mcpServers": {
    "bloatless": { "command": "npx", "args": ["-y", "bloatless-mcp"] }
  }
}
```

With Claude Code, the same thing is one command:

```sh
claude mcp add bloatless -- npx -y bloatless-mcp
```

## Tools

| Tool | What it does |
| --- | --- |
| `analyze` | Builds the app and lists the findings, biggest saving first. |
| `why` | Shows the chain of imports that brings a package or file into the first load. |
| `explain` | Gives everything needed to fix one finding: the import chains, the files to change, and the steps. |
| `verify` | Compares your working tree with your last commit: size per page, findings fixed and added, whether the tests and type check pass, and new errors or slower interactions in Chrome. |

Each tool takes an optional `folder` if the project isn't the folder the server started in.

## How an agent uses it

You might ask your agent to "make the home page lighter". It calls `analyze`, picks the top finding, and calls `explain` for the steps. The agent edits the code, then calls `verify`. When `verify` reports `ok: true`, the page is smaller and the tests still pass, so the agent can commit the change. When it doesn't, the agent undoes the change and tries something else.

The server tells the agent to fix one finding per commit, so each change can be checked on its own.

## Requirements

Node.js 20.19 or later, Sonda with its JSON report enabled, and your project's dependencies installed.

## License

MIT
