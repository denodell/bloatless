import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { explainFinding, formatExplanation } from './explain.ts';
import { formatCheck, formatVerify, numberedFindings } from './receipt.ts';
import { prepareReview } from './review.ts';
import { resolveConfig, type Runtime } from './runtime.ts';
import { verify } from './verify.ts';
import { measureCurrent, quickPlugins } from './versions.ts';

/**
 * A small MCP server over the harness. It speaks JSON-RPC 2.0, one message per line,
 * which is all the stdio transport needs, so it has no dependencies.
 */

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

function instructions(runtime: Runtime): string {
  return `${runtime.tagline}
Typical loop: call check, call explain on the top finding, make the change yourself, then call verify.
When verify reports ok: true, call review and give its prompt to a second agent that has none of your context. Keep the change only if that agent approves; otherwise revise or undo it.
Fix one finding per commit.`;
}

const folderProp = {
  folder: { type: 'string', description: 'Project folder with package.json. Defaults to the folder the server started in.' },
};

export function toolsFor(runtime: Runtime) {
  const builtIn = [
    {
      name: 'check',
      title: 'Measure and list findings',
      description: 'Build and measure the app with every quick plugin, and list what to fix first. Results are cached, so a second call without code changes is fast.',
      inputSchema: { type: 'object', properties: { ...folderProp, all: { type: 'boolean', description: 'List every finding, not just the top 10.' } } },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'explain',
      title: 'Explain a finding',
      description: 'Everything needed to fix one finding: the cause, the files to change, and the steps to take, ending with verify.',
      inputSchema: {
        type: 'object',
        properties: { ...folderProp, finding: { type: ['string', 'number'], description: 'The finding number from check (1 is the first), its id, or words from its title.' } },
        required: ['finding'],
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'verify',
      title: 'Verify a change',
      description:
        'Compare the working tree with the last commit on every quick measurement, list findings fixed and added, run the tests and type check, and load pages in Chrome when puppeteer-core is installed. ok is true only when nothing got worse and nothing failed. Call it after every change.',
      inputSchema: {
        type: 'object',
        properties: {
          ...folderProp,
          base: { type: 'string', description: 'Commit to compare against. Defaults to HEAD.' },
          tests: { type: 'boolean', description: 'Run the project tests. Defaults to true.' },
          types: { type: 'boolean', description: 'Run the type check. Defaults to true.' },
          browser: { type: 'boolean', description: 'Load pages and time journeys in Chrome. Defaults to true.' },
          nightly: { type: 'boolean', description: 'Include the plugins that normally only run at night. Defaults to false.' },
        },
      },
    },
    {
      name: 'review',
      title: 'Prepare a review',
      description:
        'Write a prompt for a second agent to review the change: the finding it set out to fix, the verify receipt, the change itself and the risks to check. Give the prompt to an agent with none of your context, and keep the change only if it approves.',
      inputSchema: {
        type: 'object',
        properties: {
          ...folderProp,
          finding: { type: ['string', 'number'], description: 'The number or id of the finding the change was meant to fix, as listed before the change.' },
          base: { type: 'string', description: 'Commit to compare against, such as where a branch started. Defaults to HEAD.' },
          nightly: { type: 'boolean', description: 'Include the plugins that normally only run at night. Defaults to false.' },
        },
      },
      annotations: { readOnlyHint: true },
    },
  ];
  const extra = (runtime.commands ?? []).map((c) => ({
    name: c.name,
    title: c.title,
    description: c.description,
    inputSchema: {
      type: 'object',
      properties: { ...folderProp, ...(c.target ? { target: { type: 'string', description: c.target.description } } : {}) },
      ...(c.target ? { required: ['target'] } : {}),
    },
    annotations: { readOnlyHint: true },
  }));
  return [...builtIn, ...extra];
}

interface Message {
  jsonrpc: '2.0';
  id?: string | number | null;
  method?: string;
  params?: any;
}

export interface Server {
  /** Handle one incoming message. Resolves to the reply, or undefined for notifications. */
  handle(message: Message): Promise<object | undefined>;
}

export function createServer(runtime: Runtime, defaultFolder = process.cwd()): Server {
  const { brand } = runtime;
  // Builds use one cache folder per project, so run tool calls one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };
  const folderOf = (args: any) => resolve(defaultFolder, typeof args?.folder === 'string' ? args.folder : '.');

  async function callTool(name: string, args: any): Promise<{ text: string; structured?: object; isError?: boolean }> {
    const { project, config } = await resolveConfig(runtime, folderOf(args));
    const plugins = quickPlugins(config);
    switch (name) {
      case 'check': {
        const now = await measureCurrent(project.root, { brand, config, plugins });
        const findings = numberedFindings(now, plugins).map(({ n, plugin, finding }) => ({ n, plugin: plugin.id, ...finding }));
        return { text: formatCheck(brand, now, plugins, { all: Boolean(args?.all) }), structured: { results: now.results, findings } };
      }
      case 'explain': {
        if (args?.finding === undefined) return { text: 'Pass finding: a number from check, an id or words from its title.', isError: true };
        const now = await measureCurrent(project.root, { brand, config, plugins });
        const x = await explainFinding(project.root, brand, config, now, plugins, String(args.finding));
        if (!x) return { text: `No finding matches "${args.finding}". Call check to list them.`, isError: true };
        return { text: formatExplanation(x), structured: x };
      }
      case 'verify': {
        const result = await verify(project.root, {
          brand,
          config,
          ...(typeof args?.base === 'string' ? { base: args.base } : {}),
          ...(args?.tests === false ? { tests: false } : {}),
          ...(args?.types === false ? { types: false } : {}),
          ...(args?.browser === false ? { browser: false } : {}),
          ...(args?.nightly === true ? { nightly: true } : {}),
        });
        return { text: formatVerify(brand, result), structured: result };
      }
      case 'review': {
        const packet = await prepareReview(project.root, {
          brand,
          config,
          ...(args?.finding !== undefined ? { finding: String(args.finding) } : {}),
          ...(typeof args?.base === 'string' ? { base: args.base } : {}),
          ...(args?.nightly === true ? { nightly: true } : {}),
        });
        return { text: packet.prompt, structured: packet };
      }
      default: {
        const extra = runtime.commands?.find((c) => c.name === name);
        if (!extra) throw new RpcError(-32602, `Unknown tool: ${name}`);
        if (extra.target && typeof args?.target !== 'string') return { text: `Pass target: ${extra.target.description}`, isError: true };
        const result = await extra.run({ root: project.root, ...(typeof args?.target === 'string' ? { target: args.target } : {}), config, status: () => {} });
        return { text: result.text, ...(result.data ? { structured: result.data as object } : {}), isError: (result.exitCode ?? 0) !== 0 };
      }
    }
  }

  return {
    async handle(msg) {
      const reply = (result: object) => ({ jsonrpc: '2.0', id: msg.id, result });
      const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
      const isRequest = msg.id !== undefined && msg.id !== null;
      if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return isRequest ? fail(-32600, 'Invalid request') : undefined;
      if (!isRequest) return undefined; // Notifications such as notifications/initialized need no reply.
      try {
        switch (msg.method) {
          case 'initialize': {
            const asked = msg.params?.protocolVersion;
            return reply({
              protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: brand.command, title: brand.name, version: brand.version },
              instructions: instructions(runtime),
            });
          }
          case 'ping':
            return reply({});
          case 'tools/list':
            return reply({ tools: toolsFor(runtime) });
          case 'tools/call': {
            const { name, arguments: args } = msg.params ?? {};
            try {
              const out = await serial(() => callTool(name, args ?? {}));
              return reply({ content: [{ type: 'text', text: out.text }], ...(out.structured ? { structuredContent: out.structured } : {}), isError: Boolean(out.isError) });
            } catch (err) {
              if (err instanceof RpcError) throw err;
              // Tool failures go back as results, so the agent can read them and react.
              return reply({ content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true });
            }
          }
          default:
            return fail(-32601, `Method not found: ${msg.method}`);
        }
      } catch (err) {
        if (err instanceof RpcError) return fail(err.code, err.message);
        return fail(-32603, err instanceof Error ? err.message : String(err));
      }
    },
  };
}

class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** The stdio transport: one JSON-RPC message per line in, one per line out. Anything else goes to stderr. */
export function serveStdio(runtime: Runtime, folder = process.cwd()): void {
  const server = createServer(runtime, resolve(folder));
  // Builds send stdout to stderr while they run, so keep the real stdout for replies.
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const write = (msg: object) => stdoutWrite(JSON.stringify(msg) + '\n');
  // Builds and test runners sometimes log with console.log. Keep that off stdout.
  console.log = (...args: unknown[]) => process.stderr.write(args.map(String).join(' ') + '\n');
  console.info = console.log;
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    for (const m of Array.isArray(msg) ? msg : [msg]) {
      const p = server.handle(m).then((reply) => {
        if (reply) write(reply);
      });
      pending.add(p);
      p.finally(() => pending.delete(p));
    }
  });
  lines.on('close', async () => {
    await Promise.allSettled(pending);
    process.exit(0);
  });
}
