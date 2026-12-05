const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_VALUE = new Map([...B64].map((c, i) => [c, i]));

/** Decode one segment of a source map's `mappings` string into numbers. */
export function decodeVlq(segment: string): number[] {
  const out: number[] = [];
  let value = 0;
  let shift = 0;
  for (const ch of segment) {
    const digit = B64_VALUE.get(ch);
    if (digit === undefined) throw new Error(`Bad source map character: ${ch}`);
    value += (digit & 31) << shift;
    if (digit & 32) {
      shift += 5;
    } else {
      out.push(value & 1 ? -(value >>> 1) : value >>> 1);
      value = 0;
      shift = 0;
    }
  }
  return out;
}

/**
 * Work out how many characters of the generated file came from each source.
 * Each mapping segment owns the characters up to the next segment on its line.
 */
export function bytesPerSource(code: string, map: { sources: string[]; mappings: string }): Map<number, number> {
  const totals = new Map<number, number>();
  const lines = code.split('\n');
  const mapLines = map.mappings.split(';');
  let source = 0;
  for (let li = 0; li < mapLines.length; li++) {
    const line = lines[li] ?? '';
    const segs = mapLines[li] ? mapLines[li]!.split(',') : [];
    let col = 0;
    const marks: { col: number; source: number | null }[] = [];
    for (const seg of segs) {
      if (!seg) continue;
      const v = decodeVlq(seg);
      col += v[0] ?? 0;
      if (v.length >= 4) {
        source += v[1] ?? 0;
        marks.push({ col, source });
      } else {
        marks.push({ col, source: null });
      }
    }
    for (let i = 0; i < marks.length; i++) {
      const m = marks[i]!;
      const end = i + 1 < marks.length ? marks[i + 1]!.col : line.length;
      if (m.source === null || end <= m.col) continue;
      totals.set(m.source, (totals.get(m.source) ?? 0) + (end - m.col));
    }
  }
  return totals;
}
