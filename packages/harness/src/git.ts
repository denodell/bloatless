import { spawnSync } from 'node:child_process';
import { relative } from 'node:path';
import { childEnv } from './env.ts';

function git(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', env: childEnv() });
  return { ok: res.status === 0, out: (res.stdout ?? '').trim(), err: (res.stderr ?? '').trim() };
}

export interface GitInfo {
  /** The repository's top folder. */
  top: string;
  /** The project folder relative to the top, '' when they're the same. */
  sub: string;
  head: string;
  /** True when there are no uncommitted changes under the project folder. */
  clean: boolean;
}

export function gitInfo(dir: string): GitInfo | undefined {
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return undefined;
  const head = git(dir, ['rev-parse', 'HEAD']);
  if (!head.ok) return undefined;
  const status = git(dir, ['status', '--porcelain', '--untracked-files=normal', '--', '.']);
  return {
    top: top.out,
    sub: relative(top.out, dir).split('\\').join('/'),
    head: head.out,
    clean: status.ok && status.out === '',
  };
}

export function resolveRef(dir: string, ref: string): string | undefined {
  const r = git(dir, ['rev-parse', '--verify', `${ref}^{commit}`]);
  return r.ok ? r.out : undefined;
}

export function addWorktree(top: string, path: string, sha: string): void {
  git(top, ['worktree', 'remove', '--force', path]);
  const r = git(top, ['worktree', 'add', '--detach', '--force', path, sha]);
  if (!r.ok) throw new Error(`Couldn't check out ${sha.slice(0, 7)} to build it: ${r.err}`);
}

export function removeWorktree(top: string, path: string): void {
  git(top, ['worktree', 'remove', '--force', path]);
  git(top, ['worktree', 'prune']);
}
