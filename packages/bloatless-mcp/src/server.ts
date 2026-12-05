import { resolve } from 'node:path';
import {
  analyze,
  applyFix,
  buildModuleMap,
  formatPlan,
  planFix,
  directDepsOf,
  explain,
  formatExplanation,
  formatTerminal,
  formatVerify,
  formatWhy,
  verify,
  VERSION,
  why,
} from 'bloatless';

/**
 * A small MCP server over the bloatless engine. It speaks JSON-RPC 2.0, one
 * message per line, which is all the stdio transport needs, so it has no
 * dependencies beyond bloatless itself.
 */

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const INSTRUCTIONS = `Bloatless finds what makes a web app's JavaScript heavy and checks fixes.
Typical loop: call analyze, pick the top finding, then call fix with its number. If fix has an automatic change, call it again with apply: true. If it returns steps instead, make the change yourself and call verify.
Fix one finding per commit. Only keep a change when verify reports ok: true.`;

const folderProp = {
  folder: { type: 'string', description: 'Project folder with package.json. Defaults to the folder the server started in.' },
};

export const TOOLS = [
  {
    name: 'analyze',
    title: 'Analyze bundle size',
    description:
      'Build the app and list what makes its first-load JavaScript heavy, biggest saving first. Each finding says what is wrong, why, and what to do. Results are cached, so a second call without code changes is fast.',
    inputSchema: {
      type: 'object',
      properties: { ...folderProp, all: { type: 'boolean', description: 'List every finding, not just the top 10.' } },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'why',
    title: 'Why is this on first load',
    description: 'Show the chain of imports that brings a package or file into each page, from the page entry. Use it to find the import to change.',
    inputSchema: {
      type: 'object',
      properties: { ...folderProp, target: { type: 'string', description: 'A package name such as "chart.js", or a file path such as "src/editor.js".' } },
      required: ['target'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'explain',
    title: 'Explain a finding',
    description: 'Everything needed to fix one finding: the import chains, the app files that import it, and the steps to take, ending with verify.',
    inputSchema: {
      type: 'object',
      properties: {
        ...folderProp,
        finding: { type: ['string', 'number'], description: 'The finding number from analyze (1 is the biggest), its key, or a package name.' },
      },
      required: ['finding'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'fix',
    title: 'Fix a finding',
    description:
      'Plan an automatic fix for one finding: lodash to lodash-es, e18e codemods, or deduping. Returns the change and the commands it would run. With apply: true it makes the change, runs verify, and undoes everything if the page didn\'t get smaller or a check failed. The working tree must be clean. Findings that need judgment, such as lazy loading, come back as steps for you to follow instead.',
    inputSchema: {
      type: 'object',
      properties: {
        ...folderProp,
        finding: { type: ['string', 'number'], description: 'The finding number from analyze, its key, or a package name.' },
        apply: { type: 'boolean', description: 'Make the change and verify it. Defaults to false, which only shows the plan.' },
      },
      required: ['finding'],
    },
  },
  {
    name: 'verify',
    title: 'Verify a change',
    description:
      'Compare the working tree with the last commit: first-load size per page, findings fixed and added, whether the tests and type check pass, and, when puppeteer-core is installed, new errors in Chrome and slower interactions. ok is true only when no page got bigger and nothing failed. Call it after every change.',
    inputSchema: {
      type: 'object',
      properties: {
        ...folderProp,
        base: { type: 'string', description: 'Commit to compare against. Defaults to HEAD.' },
        tests: { type: 'boolean', description: 'Run the project tests. Defaults to true.' },
        types: { type: 'boolean', description: 'Run the type check. Defaults to true.' },
        browser: { type: 'boolean', description: 'Load pages and time configured interactions in Chrome. Defaults to true; skipped when puppeteer-core is not installed.' },
      },
    },
  },
];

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

export function createServer(defaultFolder = process.cwd()): Server {
  // Builds use one cache folder per project, so run tool calls one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };

  const folderOf = (args: any) => resolve(defaultFolder, typeof args?.folder === 'string' ? args.folder : '.');

  async function reportWithProject(folder: string) {
    const { project, map } = await buildModuleMap(folder);
    return { project, map, report: analyze(map, { packageManager: project.packageManager, directDeps: directDepsOf(project.root) }) };
  }

  async function report(folder: string) {
    const { project, map } = await buildModuleMap(folder);
    return { map, report: analyze(map, { packageManager: project.packageManager, directDeps: directDepsOf(project.root) }) };
  }

  async function callTool(name: string, args: any): Promise<{ text: string; structured?: object; isError?: boolean }> {
    const folder = folderOf(args);
    switch (name) {
      case 'analyze': {
        const { report: r } = await report(folder);
        const text = formatTerminal(r, { all: Boolean(args?.all), top: 10 }) + '\n\nCall explain with a finding number for the steps to fix it.';
        return { text, structured: r };
      }
      case 'why': {
        if (typeof args?.target !== 'string') return { text: 'Pass target: a package name or a file path.', isError: true };
        const { map } = await buildModuleMap(folder);
        const result = why(map, args.target);
        const text = map.hasImportGraph ? formatWhy(result) : 'This build has no import graph (source maps only), so why is not available.';
        return { text, structured: result, isError: !result.found };
      }
      case 'explain': {
        if (args?.finding === undefined) return { text: 'Pass finding: a number from analyze, a key or a package name.', isError: true };
        const { map, report: r } = await report(folder);
        const x = explain(map, r, args.finding);
        if (!x) return { text: `No finding matches "${args.finding}". There are ${r.findings.length} findings; call analyze to list them.`, isError: true };
        return { text: formatExplanation(x), structured: x };
      }
      case 'fix': {
        if (args?.finding === undefined) return { text: 'Pass finding: a number from analyze, a key or a package name.', isError: true };
        const { project, map, report: r } = await reportWithProject(folder);
        const plan = await planFix({ project, map, report: r }, args.finding);
        if (!plan) return { text: `No finding matches "${args.finding}". Call analyze to list them.`, isError: true };
        const planText = formatPlan(plan, project);
        if (plan.kind === 'manual' || !args.apply) {
          const tail = plan.kind === 'manual' ? '\n\nMake this change yourself, then call verify.' : '\n\nCall fix again with apply: true to make this change and verify it.';
          return { text: planText + tail, structured: plan };
        }
        const outcome = await applyFix(project, plan, {});
        const parts = [planText, outcome.verify ? formatVerify(outcome.verify) : '', outcome.message];
        if (outcome.commitMessage) parts.push(`Suggested commit message: ${outcome.commitMessage}`);
        return { text: parts.filter(Boolean).join('\n\n'), structured: { plan, outcome }, isError: !outcome.kept };
      }
      case 'verify': {
        const result = await verify(folder, { base: args?.base, tests: args?.tests, types: args?.types, browser: args?.browser });
        return { text: formatVerify(result), structured: result };
      }
      default:
        throw new RpcError(-32602, `Unknown tool: ${name}`);
    }
  }

  return {
    async handle(msg) {
      const reply = (result: object) => ({ jsonrpc: '2.0', id: msg.id, result });
      const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
      const isRequest = msg.id !== undefined && msg.id !== null;

      if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
        return isRequest ? fail(-32600, 'Invalid request') : undefined;
      }
      if (!isRequest) return undefined; // Notifications such as notifications/initialized need no reply.

      try {
        switch (msg.method) {
          case 'initialize': {
            const asked = msg.params?.protocolVersion;
            return reply({
              protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: 'bloatless', title: 'Bloatless', version: VERSION },
              instructions: INSTRUCTIONS,
            });
          }
          case 'ping':
            return reply({});
          case 'tools/list':
            return reply({ tools: TOOLS });
          case 'tools/call': {
            const { name, arguments: args } = msg.params ?? {};
            try {
              const out = await serial(() => callTool(name, args ?? {}));
              return reply({
                content: [{ type: 'text', text: out.text }],
                ...(out.structured ? { structuredContent: out.structured } : {}),
                isError: Boolean(out.isError),
              });
            } catch (err) {
              if (err instanceof RpcError) throw err;
              // Tool failures go back as results, so the agent can read them and react.
              const text = err instanceof Error ? err.message : String(err);
              return reply({ content: [{ type: 'text', text }], isError: true });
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
