import type { Stats } from 'node:fs';
import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  DiscardRefPayload,
  ErrorCode,
  PendingEffect,
  RestoreSnapshotPayload,
} from '../engine/schemas.js';
import type { Environment } from '../run/env-profiles.js';
import { gitFailure, gitOk, type GitResult } from './git.js';
import { isPipelinePath, type Repo } from './repo.js';

/** A journal row that restores or discards git state. Only these rows carry a typed payload. */
export type GitEffect = Extract<PendingEffect, { payload: unknown }>;

/**
 * A git failure that reached the journal. Filesystem failures are not wrapped: they propagate as
 * their own errors. Either way the journal keeps the effect pending for retry.
 */
export class GitEffectError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'GitEffectError';
    this.code = code;
  }
}

/** Every pathspec names exactly the path given: no magic, no globbing, no `:` prefixes. */
const LITERAL_PATHSPECS: Environment = { GIT_LITERAL_PATHSPECS: '1' };

/** The ref a Run's discard creates: `refs/agentflow/<KEY>/<run-id>`, one per Run (FR-43). */
export function discardRefName(key: string, runId: string): string {
  return `refs/agentflow/${key}/${runId}`;
}

export function isGitEffect(effect: PendingEffect): effect is GitEffect {
  return 'payload' in effect;
}

/**
 * Executes one typed Git journal row through the repository runner. Replay-safe: a discard whose
 * ref already holds the tree is a no-op, and a restore to the same start tree leaves the same files.
 * Throws `GitEffectError` on a git failure and lets filesystem errors through; the journal keeps the
 * row pending in both cases.
 */
export async function executeGitEffect(repo: Repo, effect: PendingEffect): Promise<void> {
  if (!isGitEffect(effect)) {
    throw new GitEffectError('E_BAD_INPUT', `Effect ${effect.kind} carries no Git payload.`);
  }
  const result =
    effect.kind === 'discard_ref'
      ? await discardRef(repo, effect.payload)
      : await restoreSnapshot(repo, effect.payload);
  if (!result.ok) throw new GitEffectError(result.code, result.message);
}

/** The object type of an id, or the git failure when the id names no object. */
async function objectType(repo: Repo, id: string): Promise<GitResult<string>> {
  const result = await repo.run(['cat-file', '-t', id]);
  return result.ok ? gitOk(result.value.trim()) : result;
}

async function requireTree(repo: Repo, id: string): Promise<GitResult<void>> {
  const type = await objectType(repo, id);
  if (!type.ok) return type;
  if (type.value !== 'tree') {
    return gitFailure('E_GIT_FAILED', `${id} is a ${type.value}, not a tree.`);
  }
  return gitOk(undefined);
}

/** The object a ref points to, read from an exact-name `for-each-ref` listing. */
function refTarget(listing: string, ref: string): string | undefined {
  for (const line of listing.split('\n')) {
    const [objectName, refName] = line.trim().split(' ');
    if (refName === ref) return objectName;
  }
  return undefined;
}

/**
 * The internal identity of the discard and pin commits, kept apart from the user's pipeline
 * identity. Signing is not overridden: the user's git signing policy applies to these commits too.
 */
const TREE_COMMIT_ENVIRONMENT: Environment = {
  GIT_AUTHOR_NAME: 'AgentFlow',
  GIT_AUTHOR_EMAIL: 'agentflow@localhost.invalid',
  GIT_AUTHOR_DATE: '@0 +0000',
  GIT_COMMITTER_NAME: 'AgentFlow',
  GIT_COMMITTER_EMAIL: 'agentflow@localhost.invalid',
  GIT_COMMITTER_DATE: '@0 +0000',
};

/** The tree a ref's commit points to, or undefined when the ref does not exist. */
async function currentTree(repo: Repo, ref: string): Promise<GitResult<string | undefined>> {
  const listed = await repo.run(['for-each-ref', '--format=%(objectname) %(refname)', ref]);
  if (!listed.ok) return listed;
  const target = refTarget(listed.value, ref);
  if (target === undefined) return gitOk(undefined);
  const tree = await repo.run(['rev-parse', '--verify', `${target}^{tree}`]);
  return tree.ok ? gitOk(tree.value.trim()) : tree;
}

function sameTreeOrRefuse(ref: string, existing: string, tree: string): GitResult<void> {
  if (existing === tree) return gitOk(undefined);
  return gitFailure(
    'E_GIT_FAILED',
    `${ref} already holds tree ${existing}, not ${tree}; it was not overwritten.`,
  );
}

/**
 * Publishes a tree under a ref as a parentless commit, so the tree is reachable and `git show` can
 * read it. The ref is created with a zero old value: an existing ref is judged by its tree and
 * never overwritten. A create that loses a race is judged again against the ref that now stands.
 */
async function publishTreeRef(
  repo: Repo,
  ref: string,
  tree: string,
  message: string,
): Promise<GitResult<void>> {
  const type = await requireTree(repo, tree);
  if (!type.ok) return type;

  const current = await currentTree(repo, ref);
  if (!current.ok) return current;
  if (current.value !== undefined) return sameTreeOrRefuse(ref, current.value, tree);

  const made = await repo.run(['commit-tree', tree, '-m', message], TREE_COMMIT_ENVIRONMENT);
  if (!made.ok) return made;
  const commit = made.value.trim();

  const created = await repo.run(['update-ref', ref, commit, '0'.repeat(commit.length)]);
  if (created.ok) return gitOk(undefined);

  const after = await currentTree(repo, ref);
  if (!after.ok) return after;
  if (after.value === undefined) return created;
  return sameTreeOrRefuse(ref, after.value, tree);
}

/** Keeps the failed Run's tree reachable under its ref (a commit wrapping the tree). */
function discardRef(repo: Repo, payload: DiscardRefPayload): Promise<GitResult<void>> {
  return publishTreeRef(repo, payload.ref, payload.tree, `agentflow discard ${payload.run_id}`);
}

const TICKET_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Pins live beside, never under, the discard refs in `refs/agentflow/`: no ref is a parent of another. */
const PIN_NAMESPACE = 'refs/agentflow-snapshots';

/**
 * `start` and `end` are the Run's pins. `capture-<tree>` is a capture pin: named by the tree it holds, so a
 * capture that a refused journal commit left behind never blocks a later capture of a different tree.
 */
export type SnapshotRole = 'start' | 'end' | `capture-${string}`;

/** Pins the tree a recovery is about to discard, before any journal row names it. Same tree: a no-op. */
export function pinCapture(
  repo: Repo,
  key: string,
  runId: string,
  tree: string,
): Promise<GitResult<void>> {
  return pinSnapshot(repo, key, runId, `capture-${tree}`, tree);
}

/**
 * Pins a Run's snapshot tree under `refs/agentflow-snapshots/<KEY>/<runId>/<role>` so git keeps it
 * reachable. Same-tree replay is a no-op; a different tree is refused. Inputs are validated first.
 */
export async function pinSnapshot(
  repo: Repo,
  key: string,
  runId: string,
  role: SnapshotRole,
  tree: string,
): Promise<GitResult<void>> {
  if (!TICKET_KEY.test(key)) return gitFailure('E_BAD_INPUT', `Ticket key "${key}" is not valid.`);
  if (!RUN_ID.test(runId)) return gitFailure('E_BAD_INPUT', `Run id "${runId}" is not valid.`);
  const ref = `${PIN_NAMESPACE}/${key}/${runId}/${role}`;
  const formed = await repo.run(['check-ref-format', ref]);
  if (!formed.ok) return gitFailure('E_BAD_INPUT', `${ref} is not a valid ref name.`);
  return publishTreeRef(repo, ref, tree, `agentflow pin ${role} ${key} ${runId}`);
}

/** Pins the start tree of a Run, taken before the Run is issued. */
export function pinStartSnapshot(
  repo: Repo,
  key: string,
  runId: string,
  tree: string,
): Promise<GitResult<void>> {
  return pinSnapshot(repo, key, runId, 'start', tree);
}

/** Each path of a tree (files, symlinks and submodules) mapped to its object type. */
async function listTree(repo: Repo, tree: string): Promise<GitResult<Map<string, string>>> {
  const listed = await repo.run(['ls-tree', '-r', '-z', '--full-tree', tree]);
  if (!listed.ok) return listed;

  const entries = new Map<string, string>();
  for (const record of listed.value.split('\0')) {
    if (record.length === 0) continue;
    const tab = record.indexOf('\t');
    const [, type] = record.slice(0, tab).split(' ');
    entries.set(record.slice(tab + 1), type ?? '');
  }
  return gitOk(entries);
}

/** A missing path, or one below a file, is absent. Matched on the error code, not its realm. */
function isAbsentPathError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  return error.code === 'ENOENT' || error.code === 'ENOTDIR';
}

async function statOrUndefined(target: string): Promise<Stats | undefined> {
  try {
    return await lstat(target);
  } catch (error) {
    if (isAbsentPathError(error)) return undefined;
    throw error;
  }
}

/**
 * Writes one path's start-tree content into the worktree. `git restore --worktree` never touches
 * the index, and it writes the blob's own bytes.
 */
async function restoreFile(repo: Repo, snapshot: string, path: string): Promise<GitResult<void>> {
  const restored = await repo.run(
    ['restore', `--source=${snapshot}`, '--worktree', '--', path],
    LITERAL_PATHSPECS,
  );
  return restored.ok ? gitOk(undefined) : restored;
}

/**
 * True when an existing, untracked, git-ignored file sits at `path`. Ignored data is outside every
 * Snapshot (FR-43), so the diff-based journal never names it; if one is named anyway, the restore
 * refuses rather than skipping it.
 */
async function isIgnoredFile(repo: Repo, path: string): Promise<GitResult<boolean>> {
  const ignored = await repo.run(
    ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', path],
    LITERAL_PATHSPECS,
  );
  return ignored.ok ? gitOk(ignored.value.length > 0) : ignored;
}

/** Removes a file the Run added, which the start tree does not hold. A directory is never removed. */
async function removeRunFile(repo: Repo, path: string): Promise<GitResult<void>> {
  const target = join(repo.root, ...path.split('/'));
  const info = await statOrUndefined(target);
  if (info === undefined) return gitOk(undefined);

  if (info.isDirectory()) {
    throw new Error(`Refusing to remove directory ${path} during restore.`);
  }
  await rm(target);
  return gitOk(undefined);
}

/**
 * Returns exactly the journaled paths to the start tree in the worktree. Every path the start tree
 * holds is written back; every other path is removed. The start tree is verified before any file
 * is touched, so a missing tree leaves the Run's work as it was.
 */
async function restoreSnapshot(
  repo: Repo,
  payload: RestoreSnapshotPayload,
): Promise<GitResult<void>> {
  const pipelinePath = payload.paths.find(isPipelinePath);
  if (pipelinePath !== undefined) {
    return gitFailure(
      'E_BAD_INPUT',
      `${pipelinePath} is inside .agentflow/ and is never restored.`,
    );
  }
  const tree = await requireTree(repo, payload.snapshot);
  if (!tree.ok) return tree;
  const entries = await listTree(repo, payload.snapshot);
  if (!entries.ok) return entries;

  // Every refusal is decided before the first write, so a refused restore changes no file.
  for (const path of payload.paths) {
    if (entries.value.has(path)) continue;
    const ignored = await isIgnoredFile(repo, path);
    if (!ignored.ok) return ignored;
    if (ignored.value) {
      return gitFailure(
        'E_GIT_FAILED',
        `${path} is an ignored file outside the Run's Snapshot; the restore refused and changed nothing.`,
      );
    }
  }

  for (const path of payload.paths) {
    const type = entries.value.get(path);
    if (type === 'commit') {
      return gitFailure('E_GIT_FAILED', `${path} is a submodule; restoring it is not supported.`);
    }
    const step =
      type === undefined
        ? await removeRunFile(repo, path)
        : await restoreFile(repo, payload.snapshot, path);
    if (!step.ok) return step;
  }
  return gitOk(undefined);
}
