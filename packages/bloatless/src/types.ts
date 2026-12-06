/** The module map, made from a Sonda report. Everything else only reads it. */

export interface PackageRef {
  /** Package name from its package.json, e.g. "lodash" or "@scope/pkg". */
  name: string;
  /** Version from its package.json, or "unknown" if it couldn't be read. */
  version: string;
  /** Install folder relative to the project root. */
  dir: string;
}

export interface ModuleNode {
  /** Path relative to the project root, forward slashes, no query string. */
  id: string;
  package?: PackageRef;
}

export interface ImportEdge {
  from: string;
  to: string;
  /** True for `import()`, false for a normal import or require. */
  dynamic: boolean;
}

export interface ChunkNode {
  /** Output file, relative to the output folder. */
  file: string;
  /** Uncompressed bytes each module contributes to this chunk. */
  moduleBytes: Record<string, number>;
  /** Size of the output file on disk. */
  rawBytes: number;
  /** Size of the output file after brotli compression. */
  compressedBytes: number;
  /** Files inlined into this chunk as data: URLs, such as images and fonts. */
  inlineData?: { mime: string; rawBytes: number; compressedBytes: number }[];
}

export interface EntryNode {
  /** What people call this page: "/" for index.html, or the entry name. */
  name: string;
  /** Modules the bundler starts from for this page. */
  modules: string[];
  /** Every chunk file this page downloads before it can run. */
  initialChunks: string[];
}

export interface ModuleMap {
  version: 1;
  bundler: string;
  bundlerVersion?: string;
  root: string;
  modules: ModuleNode[];
  imports: ImportEdge[];
  chunks: ChunkNode[];
  entries: EntryNode[];
  hasImportGraph: boolean;
  /** Things the user should know about how the map was made. */
  notes: string[];
  /** Where the built files are, for the browser check. */
  outDir?: string;
  /** The fingerprint of the source the build in outDir came from. */
  buildKey?: string;
}

export type FindingKind = 'eager-package' | 'defeated-lazy';

export interface Finding {
  kind: FindingKind;
  /** Stable id, e.g. "eager-package:chart.js". */
  key: string;
  /** One line, plain words. */
  title: string;
  /** A sentence or two on the cause. */
  detail: string;
  /** What to do about it. */
  fix: string;
  /** Estimated compressed bytes saved on the page that gains most. */
  savings: number;
  /** Pages this affects, biggest saving first. */
  pages: string[];
  /** True when it only affects lazily loaded chunks, not first load. */
  lazyOnly?: boolean;
  /** A follow-up command that helps, e.g. "bloatless why chart.js". */
  hint?: string;
  /** Link to more reading. */
  url?: string;
  /** The package involved, if any. */
  package?: string;
  /** Modules that would leave the first load. Used to merge overlapping findings; not part of the output. */
  modules?: string[];
}

export interface PageSize {
  name: string;
  compressedBytes: number;
  rawBytes: number;
}

export interface Report {
  bloatless: string;
  bundler: string;
  bundlerVersion?: string;
  pages: PageSize[];
  findings: Finding[];
  hasImportGraph: boolean;
  notes: string[];
}
