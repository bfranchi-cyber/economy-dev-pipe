import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitOk, type GitResult } from './git.js';
import type { Repo } from './repo.js';

/** The record's Snapshot shape (`snapshots` map in the Server Record). */
export interface Snapshot {
  /** The tree id from `git write-tree` over the temporary index. */
  id: string;
  /** HEAD commit sha when the Snapshot was taken. */
  head: string;
  /** ISO 8601 UTC timestamp from the injected clock. */
  created_at: string;
  /** Paths that differ between the HEAD tree and this Snapshot's tree, sorted, with `/` separators. */
  paths: string[];
}

export interface SnapshotOptions {
  /** Returns the current ISO 8601 UTC time. Defaults to the system clock. */
  now?: () => string;
}

/** The pathspec that keeps the whole pipeline folder out of every Snapshot (FR-43). */
// A glob, not a literal: git refuses a literal pathspec that names an ignored path, and `.agentflow/` is
// git-ignored in a real project. The glob excludes the folder whether or not it is ignored, and never adds it.
const PIPELINE_EXCLUDE = ':(exclude,glob)**/.agentflow/**';

const SNAPSHOT_FOLDER_PREFIX = 'agentflow-snapshot-';
const SNAPSHOT_INDEX_NAME = 'index';

function systemNow(): string {
  return new Date().toISOString();
}

/** The paths of a NUL-separated `git diff-tree -z --name-only` output, sorted. */
function parseNulPaths(output: string): string[] {
  return output
    .split('\0')
    .filter((path) => path.length > 0)
    .toSorted();
}

/** Paths that differ between two trees (or commits, which git peels to their trees). */
async function diffTrees(repo: Repo, from: string, to: string): Promise<GitResult<string[]>> {
  const diff = await repo.run(['diff-tree', '-r', '-z', '--name-only', '--no-renames', from, to]);
  return diff.ok ? gitOk(parseNulPaths(diff.value)) : diff;
}

/**
 * Takes a Snapshot of the working tree without touching the real index or working tree. The tree is
 * built in a temporary index file (`GIT_INDEX_FILE`) filled by `add -A`, with `.agentflow/` and
 * git-ignored files left out. The temporary index is removed when the Snapshot ends, even on failure.
 */
export async function takeSnapshot(
  repo: Repo,
  options: SnapshotOptions = {},
): Promise<GitResult<Snapshot>> {
  const head = await repo.headSha();
  if (!head.ok) return head;

  const scratch = await mkdtemp(join(tmpdir(), SNAPSHOT_FOLDER_PREFIX));
  try {
    const environment = { GIT_INDEX_FILE: join(scratch, SNAPSHOT_INDEX_NAME) };
    const added = await repo.run(['add', '-A', '--', '.', PIPELINE_EXCLUDE], environment);
    if (!added.ok) return added;

    const written = await repo.run(['write-tree'], environment);
    if (!written.ok) return written;
    const id = written.value.trim();

    const paths = await diffTrees(repo, head.value, id);
    if (!paths.ok) return paths;

    return gitOk({
      id,
      head: head.value,
      created_at: (options.now ?? systemNow)(),
      paths: paths.value,
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Paths that differ between two Snapshot trees, given by tree id. Added, changed and deleted alike. */
export function diffSnapshots(repo: Repo, from: string, to: string): Promise<GitResult<string[]>> {
  return diffTrees(repo, from, to);
}

/**
 * Paths that differ from the previous end Snapshot or the baseline (`last`), for the check at a
 * Run start and before the `spec` and `plan` Gates (FR-41).
 */
export function unattributedChanges(
  repo: Repo,
  current: string,
  last: string,
): Promise<GitResult<string[]>> {
  return diffTrees(repo, last, current);
}

/**
 * True when the commit's tree equals the given tree id. A Run Report uses this to catch edits made
 * after a commit (status `0` verification, B6).
 */
export async function verifyCommitTree(
  repo: Repo,
  head: string,
  treeId: string,
): Promise<GitResult<boolean>> {
  const tree = await repo.run(['rev-parse', '--verify', `${head}^{tree}`]);
  if (!tree.ok) return tree;
  return gitOk(tree.value.trim() === treeId);
}
