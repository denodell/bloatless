/**
 * Blank out comments, keeping every other character in place, so an import
 * inside a comment isn't read as a real one and positions still line up with
 * the original source. Strings, template literals and regular expressions are
 * skipped over, so a "//" inside one isn't taken for a comment.
 */
export function mask(source: string): string {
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
    while (i < source.length) {
      const c = source[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === '`') {
        i++;
        lastSignificant = '`';
        return;
      }
      if (c === '$' && source[i + 1] === '{') {
        templateDepth.push(braceDepth);
        braceDepth++;
        i += 2;
        lastSignificant = '{';
        return;
      }
      i++;
    }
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
      i++;
      while (i < source.length && source[i] !== c && source[i] !== '\n') i += source[i] === '\\' ? 2 : 1;
      i++;
      lastSignificant = c;
      continue;
    }
    if (c === '`') {
      i++;
      scanTemplate();
      continue;
    }
    if (c === '/' && regexCanStart()) {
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
