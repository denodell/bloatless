/**
 * Blank out comments, and optionally string contents, keeping every other
 * character in place. Codemods search the masked copy, so a match inside a
 * comment or a string is never edited, and positions still line up with the
 * original source.
 */
export function mask(source: string, options: { strings: boolean }): string {
  const out = source.split('');
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (out[i] !== '\n') out[i] = ' ';
  };

  // Each entry is the brace depth inside a template literal's ${ } expression.
  const templateDepth: number[] = [];
  let braceDepth = 0;
  let lastSignificant = '';
  let i = 0;

  const regexCanStart = () => lastSignificant === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(lastSignificant) || /\b(return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)$/.test(source.slice(Math.max(0, i - 10), i).trimEnd());

  const scanTemplate = () => {
    // i is just past a backtick, or just past the } that ends an expression.
    const start = i;
    while (i < source.length) {
      const c = source[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === '`') {
        if (options.strings) blank(start, i);
        i++;
        lastSignificant = '`';
        return;
      }
      if (c === '$' && source[i + 1] === '{') {
        if (options.strings) blank(start, i);
        templateDepth.push(braceDepth);
        braceDepth++;
        i += 2;
        lastSignificant = '{';
        return;
      }
      i++;
    }
    if (options.strings) blank(start, i);
  };

  while (i < source.length) {
    const c = source[i]!;
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      const stop = end === -1 ? source.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === '"' || c === "'") {
      const start = i;
      i++;
      while (i < source.length && source[i] !== c && source[i] !== '\n') i += source[i] === '\\' ? 2 : 1;
      i++;
      if (options.strings) blank(start + 1, i - 1);
      lastSignificant = c;
      continue;
    }
    if (c === '`') {
      i++;
      scanTemplate();
      continue;
    }
    if (c === '/' && regexCanStart()) {
      const start = i;
      i++;
      let inClass = false;
      while (i < source.length && source[i] !== '\n') {
        const r = source[i];
        if (r === '\\') {
          i += 2;
          continue;
        }
        if (r === '[') inClass = true;
        else if (r === ']') inClass = false;
        else if (r === '/' && !inClass) break;
        i++;
      }
      i++;
      while (i < source.length && /[a-z]/i.test(source[i]!)) i++;
      if (options.strings) blank(start + 1, i);
      lastSignificant = '/';
      continue;
    }
    if (c === '{') braceDepth++;
    if (c === '}') {
      braceDepth--;
      if (templateDepth.length && templateDepth.at(-1) === braceDepth) {
        templateDepth.pop();
        i++;
        scanTemplate();
        continue;
      }
    }
    if (!/\s/.test(c)) lastSignificant = c;
    i++;
  }
  return out.join('');
}
