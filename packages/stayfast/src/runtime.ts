import type { Brand } from './brand.ts';
import { loadConfig, type StayfastConfig, type UserConfig } from './config.ts';
import { detectProject, type Project } from './project.ts';

export interface CommandResult {
  text: string;
  data?: unknown;
  exitCode?: number;
}

/** A command a preset adds, such as Bloatless's `why`. It's offered on the command line and as an MCP tool. */
export interface ExtraCommand {
  name: string;
  /** One line for --help, such as "why <name> [folder]  Show which imports pull a package into the first load". */
  usage: string;
  /** What the argument is, for errors and the MCP tool's schema. Leave out for a command that takes none. */
  target?: { name: string; description: string; example: string };
  title: string;
  description: string;
  run(input: { root: string; target?: string; config: StayfastConfig; status: (m: string) => void }): Promise<CommandResult>;
}

/** What a command line or MCP server needs to know: whose name to use, where the config comes from, and any extra commands. */
export interface Runtime {
  brand: Brand;
  /** Supplies the config when the project has no stayfast.config.ts. */
  preset?: (project: Project) => UserConfig;
  commands?: ExtraCommand[];
  /** One line on what the tool is for, shown at the top of --help and to agents. */
  tagline: string;
}

export async function resolveConfig(runtime: Runtime, folder: string): Promise<{ project: Project; config: StayfastConfig }> {
  const project = detectProject(folder, runtime.brand.command);
  return { project, config: await loadConfig(project, runtime.preset) };
}
