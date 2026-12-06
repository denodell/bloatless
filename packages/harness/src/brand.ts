/**
 * The harness has no name yet. Everything a user sees with its name in it comes from
 * here, so a preset like Bloatless can use its own, and the rename is one change.
 */
export interface Brand {
  /** As people see it, such as "Bloatless". */
  name: string;
  /** The command, such as "bloatless". */
  command: string;
  /** The key in package.json that holds settings, such as "bloatless". */
  configKey: string;
  homepage: string;
  version: string;
}

export const HARNESS: Brand = {
  name: 'Harness',
  command: 'harness',
  configKey: 'harness',
  homepage: 'https://github.com/denodell/bloatless',
  version: '0.1.0',
};

/** Marks the pull request comment, so later runs update it instead of adding another. */
export function commentMarker(brand: Brand): string {
  return `<!-- ${brand.command} -->`;
}

export function cacheName(brand: Brand): string {
  return brand.command;
}
