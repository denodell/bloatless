#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { createServer } from './server.ts';

/**
 * stdio transport: one JSON-RPC message per line in, one per line out.
 * Anything else, such as build output, goes to stderr so it never corrupts the stream.
 */
const server = createServer(process.argv[2] ?? process.cwd());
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
  const messages = Array.isArray(msg) ? msg : [msg];
  for (const m of messages) {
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
