import { LODASH_METHODS } from './data.ts';
import { mask } from './mask.ts';

export interface CodemodResult {
  source: string;
  changed: boolean;
  /** Why the file was left alone, when it couldn't be converted safely. */
  skipped?: string;
}

const METHOD_BY_LOWER = new Map(LODASH_METHODS.map((m) => [m.toLowerCase(), m]));
/** Members that only make sense on the lodash object or its chain wrapper. */
const NOT_STANDALONE = new Set(['chain', 'prototype', 'VERSION', 'templateSettings', 'runInContext', 'noConflict', 'mixin']);

const SPEC = String.raw`lodash(?:\.[a-z]+)?(?:\/[\w./-]+)?`;
const IMPORT_RE = new RegExp(String.raw`import\s+(type\s+)?([^'";]*?)\s+from\s*(['"])(${SPEC})\3[ \t]*;?`, 'g');
const OTHER_USE_RE = new RegExp(String.raw`(?:require|import)\s*\(\s*(['"])${SPEC}\1|export\s+[^;]*?from\s*(['"])${SPEC}\2`);
export const REFERENCES_LODASH = new RegExp(String.raw`(['"])${SPEC}\1`);

/** The lodash function a per-method import refers to: lodash/debounce, lodash.isequal and so on. */
function methodFromSpec(spec: string): string | undefined {
  const pkg = /^lodash\.([a-z]+)$/.exec(spec);
  if (pkg) return METHOD_BY_LOWER.get(pkg[1]!);
  const path = /^lodash\/([\w]+)(?:\.js)?$/.exec(spec);
  if (path) return METHOD_BY_LOWER.get(path[1]!.toLowerCase()) ?? path[1];
  return undefined;
}

const escape = (s: string) => s.replace(/[$]/g, '\\$');

/**
 * Move imports from lodash (CommonJS, so it ships whole) to lodash-es, as
 * named imports the bundler can trim:
 *
 *   import _ from 'lodash'          + _.capitalize(x)  ->  import { capitalize } from 'lodash-es' + capitalize(x)
 *   import { debounce } from 'lodash'                 ->  import { debounce } from 'lodash-es'
 *   import debounce from 'lodash/debounce'            ->  import { debounce } from 'lodash-es'
 *   import isEqual from 'lodash.isequal'              ->  import { isEqual } from 'lodash-es'
 *
 * A file is left alone when it uses lodash in a way that can't be converted
 * safely, such as require(), chaining, or passing the lodash object around.
 */
export function lodashToEs(source: string): CodemodResult {
  const noComments = mask(source, { strings: false });
  const code = mask(source, { strings: true });

  if (OTHER_USE_RE.test(noComments)) {
    return { source, changed: false, skipped: 'uses require(), import() or a re-export of lodash' };
  }

  interface Edit {
    from: number;
    to: number;
    text: string;
  }
  const edits: Edit[] = [];
  const importRanges: [number, number][] = [];
  const matches = [...noComments.matchAll(IMPORT_RE)];
  if (matches.length === 0) return { source, changed: false };
  for (const m of matches) importRanges.push([m.index!, m.index! + m[0].length]);

  const inImport = (pos: number) => importRanges.some(([a, b]) => pos >= a && pos < b);
  const identifierUsed = (name: string, ignore: Set<number>) => {
    const re = new RegExp(String.raw`(?<![\w$.])${escape(name)}(?![\w$])`, 'g');
    for (const u of code.matchAll(re)) if (!inImport(u.index!) && !ignore.has(u.index!)) return true;
    return false;
  };

  for (const m of matches) {
    const [whole, typeOnly, rawClause, , spec] = m;
    const clause = rawClause!.trim();
    const start = m.index!;
    const end = start + whole.length;
    const named: string[] = [];

    if (spec === 'lodash/fp' || spec!.startsWith('lodash/fp/')) {
      return { source, changed: false, skipped: 'uses lodash/fp, which lodash-es doesn\'t include' };
    }

    const perMethod = spec === 'lodash' ? undefined : methodFromSpec(spec!);
    if (spec !== 'lodash' && !perMethod) return { source, changed: false, skipped: `imports ${spec}` };

    // Split "X, { a, b as c }" / "{ a }" / "* as X" / "X".
    const braces = /\{([^}]*)\}/.exec(clause);
    if (braces) {
      for (const part of braces[1]!.split(',').map((p) => p.trim()).filter(Boolean)) named.push(part);
    }
    const head = clause.replace(/\{[^}]*\}/, '').replace(/,\s*$/, '').replace(/^\s*,/, '').trim();
    const namespace = /^\*\s+as\s+([\w$]+)$/.exec(head)?.[1];
    const defaultName = !namespace && head ? head.replace(/,$/, '').trim() : undefined;
    const objectName = namespace ?? defaultName;

    if (perMethod) {
      if (named.length) return { source, changed: false, skipped: `has named imports from ${spec}` };
      if (!objectName) continue;
      named.push(objectName === perMethod ? perMethod : `${perMethod} as ${objectName}`);
    } else if (objectName) {
      // Every use of the lodash object must be a plain member call such as _.capitalize.
      const uses = [...code.matchAll(new RegExp(String.raw`(?<![\w$.])${escape(objectName)}(?![\w$])`, 'g'))].filter((u) => !inImport(u.index!));
      const members = new Map<string, number[]>();
      for (const u of uses) {
        const after = /^\s*\.\s*([A-Za-z_$][\w$]*)/.exec(code.slice(u.index! + objectName.length));
        if (!after) return { source, changed: false, skipped: `uses ${objectName} directly, not only as ${objectName}.something` };
        const member = after[1]!;
        if (NOT_STANDALONE.has(member)) return { source, changed: false, skipped: `uses ${objectName}.${member}` };
        const list = members.get(member) ?? [];
        list.push(u.index!);
        members.set(member, list);
      }
      const ownUses = new Set(uses.map((u) => u.index!));
      for (const [member, positions] of members) {
        const local = identifierUsed(member, ownUses) || named.some((n) => n.split(/\s+as\s+/).at(-1) === member)
          ? `lodash${member[0]!.toUpperCase()}${member.slice(1)}`
          : member;
        named.push(local === member ? member : `${member} as ${local}`);
        for (const pos of positions) {
          const len = /^[\w$]+\s*\.\s*[\w$]+/.exec(code.slice(pos))![0].length;
          edits.push({ from: pos, to: pos + len, text: local });
        }
      }
    }

    const unique = [...new Set(named)];
    const text = unique.length
      ? `import ${typeOnly ?? ''}{ ${unique.join(', ')} } from 'lodash-es';`
      : '';
    edits.push({ from: start, to: end, text });
  }

  edits.sort((a, b) => b.from - a.from);
  let out = source;
  for (const e of edits) out = out.slice(0, e.from) + e.text + out.slice(e.to);
  return { source: out, changed: out !== source };
}
