/** "118 KB", "4.2 KB", "830 B". Compressed sizes, so 1 KB = 1000 bytes like browsers show. */
export function kb(bytes: number): string {
  if (bytes < 1000) return `${Math.round(bytes)} B`;
  const k = bytes / 1000;
  return k < 10 ? `${k.toFixed(1)} KB` : `${Math.round(k)} KB`;
}

/** Show a module id the short way people recognize: a package name, or a source path. */
export function label(id: string, packageName?: string): string {
  if (packageName) return packageName;
  return id;
}

export function list(items: string[], max = 3): string {
  const shown = items.slice(0, max);
  const more = items.length - shown.length;
  const head = shown.length <= 1 ? (shown[0] ?? '') : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
  return more > 0 ? `${shown.join(', ')} and ${more} more` : head;
}
