/**
 * Bundlers set process.env.NODE_ENV to "production" while they build, and it
 * stays set. Child processes such as npm install would inherit it and skip dev
 * dependencies, so every command the harness runs gets the environment as it
 * was when the harness started.
 */
const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

export function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (ORIGINAL_NODE_ENV === undefined) delete env.NODE_ENV;
  else env.NODE_ENV = ORIGINAL_NODE_ENV;
  if ('NODE_ENV' in extra) env.NODE_ENV = extra.NODE_ENV;
  return env;
}
