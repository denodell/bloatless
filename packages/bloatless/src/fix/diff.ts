/** A unified diff of two versions of a file, with three lines of context, like git shows. */
export function unifiedDiff(file: string, before: string, after: string): string {
  const a = before.split('\n');
  const b = after.split('\n');
  const ops = lineOps(a, b);

  const hunks: string[] = [];
  const context = 3;
  let i = 0;
  while (i < ops.length) {
    if (ops[i]!.kind === ' ') {
      i++;
      continue;
    }
    // Grow the hunk while changes are within 2 * context lines of each other.
    let start = Math.max(0, i - context);
    let end = i;
    while (end < ops.length) {
      let next = end;
      while (next < ops.length && ops[next]!.kind === ' ') next++;
      if (next >= ops.length || next - end > context * 2) break;
      while (next < ops.length && ops[next]!.kind !== ' ') next++;
      end = next;
    }
    end = Math.min(ops.length, end + context);
    const slice = ops.slice(start, end);
    const aStart = slice[0]!.a + 1;
    const bStart = slice[0]!.b + 1;
    const aLen = slice.filter((o) => o.kind !== '+').length;
    const bLen = slice.filter((o) => o.kind !== '-').length;
    hunks.push(`@@ -${aStart},${aLen} +${bStart},${bLen} @@`, ...slice.map((o) => o.kind + o.text));
    i = end;
    start = end;
  }
  if (hunks.length === 0) return '';
  return [`--- a/${file}`, `+++ b/${file}`, ...hunks].join('\n');
}

interface Op {
  kind: ' ' | '-' | '+';
  text: string;
  /** Line index in the old and new file at this point. */
  a: number;
  b: number;
}

/** Longest-common-subsequence line diff. Fine for source files; very large files fall back to replace-all. */
function lineOps(a: string[], b: string[]): Op[] {
  if (a.length * b.length > 4_000_000) {
    return [
      ...a.map((text, i): Op => ({ kind: '-', text, a: i, b: 0 })),
      ...b.map((text, i): Op => ({ kind: '+', text, a: a.length, b: i })),
    ];
  }
  const n = a.length;
  const m = b.length;
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      ops.push({ kind: ' ', text: a[i]!, a: i, b: j });
      i++;
      j++;
    } else if (j < m && (i >= n || lcs[i]![j + 1]! > lcs[i + 1]![j]!)) {
      ops.push({ kind: '+', text: b[j]!, a: i, b: j });
      j++;
    } else {
      ops.push({ kind: '-', text: a[i]!, a: i, b: j });
      i++;
    }
  }
  return ops;
}
