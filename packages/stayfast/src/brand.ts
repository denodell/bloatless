/**
 * Everything a user sees with Stayfast's name in it comes from here, so a preset like
 * Bloatless can use its own.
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

export const STAYFAST: Brand = {
  name: 'Stayfast',
  command: 'stayfast',
  configKey: 'stayfast',
  homepage: 'https://stayfast.dev',
  version: '0.1.0',
};

/** Marks the pull request comment, so later runs update it instead of adding another. */
export function commentMarker(brand: Brand): string {
  return `<!-- ${brand.command} -->`;
}
