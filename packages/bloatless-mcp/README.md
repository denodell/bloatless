# bloatless-mcp

An MCP server for [Bloatless](https://github.com/denodell/bloatless). Your AI agent can use it to find what's making your JavaScript heavy, fix one problem at a time, and check that each fix made the page smaller without breaking anything.

## Setup

Add it to your agent's MCP config. The server runs in the folder your agent starts it in, which should be the project folder with your `package.json`:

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
| `fix` | Shows the automatic fix for a finding, when there is one. With `apply: true` it makes the change, verifies it, and undoes it if it didn't help. |
| `verify` | Compares your working tree with your last commit: size per page, findings fixed and added, and whether the tests and type check pass. |

Each tool takes an optional `folder` if the project isn't the folder the server started in.

## How an agent uses it

You might ask your agent to "make the home page lighter". It calls `analyze` and picks the top finding, then calls `fix`. If there's an automatic fix, the agent applies it, and the server verifies it and keeps it only if it helped. If the finding needs judgment, such as lazy loading a chart, `fix` gives the agent the steps, and the agent edits the code and calls `verify`. When `verify` reports `ok: true`, the change is smaller and the tests still pass, so the agent can commit it.

The server tells the agent to fix one finding per commit, so each change can be checked on its own.

## Requirements

Node.js 20.19 or later, and your project's dependencies installed.

## License

MIT
