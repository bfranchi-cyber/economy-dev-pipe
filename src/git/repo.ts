import type { Environment } from '../run/env-profiles.js';
import { createGitRunner, gitFailure, gitOk, type GitResult, type GitRunner } from './git.js';

const PIPELINE_FOLDER = '.agentflow';
const FEATURE_BRANCH_PREFIX = 'agentflow/';
/** Same pattern as `TicketKeySchema` in `engine/schemas.ts`, which `git/` may not import. */
const TICKET_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;

/** The Feature Branch for one Ticket, `agentflow/<KEY>`. */
export function featureBranchName(key: string): string {
  return `${FEATURE_BRANCH_PREFIX}${key}`;
}

export function isProtected(branch: string, protectedBranches: readonly string[]): boolean {
  return protectedBranches.includes(branch);
}

/** Refuses a protected branch. Commit and push call this before they write. */
export function requireUnprotected(
  branch: string,
  protectedBranches: readonly string[],
): GitResult<void> {
  if (isProtected(branch, protectedBranches)) {
    return gitFailure(
      'E_PROTECTED_BRANCH',
      `Branch "${branch}" is protected and cannot be written.`,
    );
  }
  return gitOk(undefined);
}

/**
 * Paths from `git status --porcelain=v1 -z`. A rename or copy record is followed by its source
 * path as a separate field, which is skipped; only the path the entry now names is returned.
 */
function parsePorcelainPaths(output: string): string[] {
  const paths: string[] = [];
  let skipNext = false;
  for (const field of output.split('\0')) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (field.length === 0) continue;
    const status = field.slice(0, 2);
    paths.push(field.slice(3));
    skipNext = status.startsWith('R') || status.startsWith('C');
  }
  return paths;
}

export function isPipelinePath(path: string): boolean {
  return path === PIPELINE_FOLDER || path.startsWith(`${PIPELINE_FOLDER}/`);
}

export interface Repo {
  readonly root: string;
  /** Runs git in the repository, returning stdout. Used by the other git modules. */
  run(args: readonly string[], environment?: Environment): Promise<GitResult<string>>;
  currentBranch(): Promise<GitResult<string>>;
  headSha(): Promise<GitResult<string>>;
  /**
   * Uncommitted paths, sorted, excluding git-ignored files (git's default) and everything under
   * `.agentflow/`, which is covered by the config digest instead (FR-43).
   */
  uncommittedPaths(): Promise<GitResult<string[]>>;
  /** Fails with E_TREE_DIRTY, naming the files, when `uncommittedPaths` is not empty. */
  checkCleanTree(): Promise<GitResult<void>>;
  /**
   * Checks out `agentflow/<key>`, creating it from `base` when it does not exist. An existing
   * branch is checked out as it is; it is never reset.
   */
  ensureFeatureBranch(key: string, base: string): Promise<GitResult<string>>;
}

function trimmed(result: GitResult<string>): GitResult<string> {
  return result.ok ? gitOk(result.value.trim()) : result;
}

export function createRepo(root: string, git: GitRunner = createGitRunner()): Repo {
  const run = (args: readonly string[], environment?: Environment) =>
    git({ cwd: root, args, environment });

  const uncommittedPaths = async (): Promise<GitResult<string[]>> => {
    const status = await run([
      '--no-optional-locks',
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
    ]);
    if (!status.ok) return status;
    const paths = parsePorcelainPaths(status.value).filter((path) => !isPipelinePath(path));
    return gitOk(paths.toSorted());
  };

  return {
    root,
    run,
    async currentBranch() {
      return trimmed(await run(['symbolic-ref', '--short', 'HEAD']));
    },
    async headSha() {
      return trimmed(await run(['rev-parse', '--verify', 'HEAD']));
    },
    uncommittedPaths,
    async checkCleanTree() {
      const dirty = await uncommittedPaths();
      if (!dirty.ok) return dirty;
      if (dirty.value.length === 0) return gitOk(undefined);
      return gitFailure(
        'E_TREE_DIRTY',
        `Working tree has uncommitted changes: ${dirty.value.join(', ')}`,
      );
    },
    async ensureFeatureBranch(key, base) {
      if (!TICKET_KEY.test(key) || base.length === 0 || base.startsWith('-')) {
        return gitFailure('E_BAD_INPUT', `Ticket key "${key}" or base "${base}" is not valid.`);
      }
      const name = featureBranchName(key);
      const existing = await run(['for-each-ref', '--format=%(refname)', `refs/heads/${name}`]);
      if (!existing.ok) return existing;

      const exists = existing.value.split('\n').includes(`refs/heads/${name}`);
      const switched = exists
        ? await run(['switch', name])
        : await run(['switch', '-c', name, base]);
      return switched.ok ? gitOk(name) : switched;
    },
  };
}
