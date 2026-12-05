import type { ModuleMap } from '../types.ts';
import { importFromProject } from './shared.ts';
import { graphPlugin, STATS_OPTIONS, statsToModuleMap, type CapturedGraph } from './webpack.ts';

/**
 * Rsbuild is the usual way to build a web app with Rspack. It loads its own
 * config, then builds with Rspack, so the stats and module graph are the same
 * as Rspack's. Bloatless loads the config through Rsbuild's API, points the
 * output at its own folder, and adds the graph plugin.
 */
export async function rsbuildAdapter(root: string, outDir: string, configPath?: string): Promise<ModuleMap> {
  const { mod, version } = await importFromProject(root, '@rsbuild/core');
  const { loadConfig, createRsbuild } = mod;
  if (typeof createRsbuild !== 'function') throw new Error('This version of @rsbuild/core has no createRsbuild API.');

  const { content } = await loadConfig({ cwd: root, ...(configPath ? { path: configPath } : {}) });
  const config: any = typeof content === 'function' ? await content({ env: 'production', command: 'build', envMode: 'production' }) : content;
  const sink: { graph?: CapturedGraph } = {};
  const userRspack = config.tools?.rspack;

  const rsbuildConfig = {
    ...config,
    mode: 'production',
    output: {
      ...config.output,
      distPath: { ...(config.output?.distPath ?? {}), root: outDir },
      cleanDistPath: true,
      // Hidden maps don't change the code; they let bloatless count minified bytes per module.
      sourceMap: { ...(typeof config.output?.sourceMap === 'object' ? config.output.sourceMap : {}), js: 'hidden-source-map' },
    },
    performance: { ...config.performance, printFileSize: false },
    tools: {
      ...config.tools,
      rspack: [
        ...(Array.isArray(userRspack) ? userRspack : userRspack ? [userRspack] : []),
        (rspackConfig: any) => {
          rspackConfig.plugins = [...(rspackConfig.plugins ?? []), graphPlugin(sink)];
        },
      ],
    },
  };

  const rsbuild = await createRsbuild({ cwd: root, rsbuildConfig, loadEnv: true });
  let captured: any;
  rsbuild.onAfterBuild(({ stats }: any) => {
    captured = stats;
  });
  const result = await rsbuild.build();
  await result?.close?.();
  if (!captured) throw new Error('Rsbuild finished but reported no build.');

  // With several environments (such as web and node), measure the one that runs in the browser.
  let stats = captured;
  if (Array.isArray(captured.stats)) {
    stats =
      captured.stats.find((s: any) => /web|browser/.test(String(s.compilation?.options?.target ?? ''))) ??
      captured.stats.find((s: any) => s.compilation?.name === 'web') ??
      captured.stats[0];
  }
  if (stats.hasErrors?.()) {
    const first = stats.toJson({ all: false, errors: true }).errors?.[0];
    throw new Error(`Rsbuild build failed: ${first?.message ?? 'unknown error'}`);
  }
  const outputPath = stats.compilation?.outputOptions?.path ?? outDir;
  const map = statsToModuleMap(stats.toJson(STATS_OPTIONS), root, outputPath, version, sink.graph);
  return { ...map, bundler: 'rsbuild', outDir: outputPath };
}
