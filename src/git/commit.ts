import { posix } from 'node:path';
import { gitFailure, gitOk, type GitResult } from './git.js';
import { diffSnapshots } from './snapshot.js';
import { isPipelinePath, requireUnprotected, type Repo } from './repo.js';

const RUN_TRAILER = 'Agentflow-Run';
const RUN_ID = /^[A-Za-z0-9._-]+$/;
/** Pathspecs are literal, so a file name with `*` or `[` is never read as a glob. */
const LITERAL_PATHSPECS = { GIT_LITERAL_PATHSPECS: '1' } as const;
const FIELD_SEPARATOR = '\x1f';
const RECORD_SEPARATOR = '\x1e';

export interface RunCommitRequest {
  /** The Ticket key, for example `PROJ-1`. */
  key: string;
  /** The Goal id the Run worked on. */
  goalId: string;
  /** The phase the commit belongs to. */
  phase: string;
  /** One line describing the change. */
  summary: string;
  /** The Run id, recorded in the `Agentflow-Run` trailer. */
  runId: string;
  /** The Goal's `files` globs. A path outside all of them is still committed, with a warning. */
  goalFiles: readonly string[];
  /** The Run's start Snapshot tree id. */
  startTree: string;
  /** The Run's end Snapshot tree id. */
  endTree: string;
  /** Branches that must never be written, from config `git.protected`. */
  protectedBranches: readonly string[];
}

export type RunCommitOutcome =
  | { status: 'committed'; sha: string; paths: string[]; warnings: string[] }
  | { status: 'already-committed'; sha: string }
  | { status: 'no-changes'; message: string };

/** The commit already made for this Run, found by its `Agentflow-Run` trailer on HEAD's history. */
async function findRunCommit(repo: Repo, runId: string): Promise<GitResult<string | undefined>> {
  const trailer = `${RUN_TRAILER}: ${runId}`;
  const log = await repo.run([
    'log',
    '--fixed-strings',
    `--grep=${trailer}`,
    '--format=%H%x1f%B%x1e',
    'HEAD',
  ]);
  if (!log.ok) return log;

  for (const record of log.value.split(RECORD_SEPARATOR)) {
    const [sha, body] = record.trim().split(FIELD_SEPARATOR);
    if (sha && body?.split('\n').includes(trailer)) return gitOk(sha);
  }
  return gitOk(undefined);
}

function commitSubject(request: RunCommitRequest): string {
  return `${request.key} ${request.goalId} ${request.phase}: ${request.summary}`;
}

/**
 * Commits exactly the paths that differ between a Run's start and end Snapshots, on the current
 * Feature Branch. The real index is not reset: the Run's paths are staged and committed with
 * `commit --only -- <paths>`, which leaves any other staged file staged and uncommitted.
 *
 * A second call for the same Run finds the commit by its trailer and returns it (AD-20).
 */
export async function commitRunDiff(
  repo: Repo,
  request: RunCommitRequest,
): Promise<GitResult<RunCommitOutcome>> {
  if (!RUN_ID.test(request.runId)) {
    return gitFailure('E_BAD_INPUT', `Run id "${request.runId}" is not valid.`);
  }
  const branch = await repo.currentBranch();
  if (!branch.ok) return branch;
  const unprotected = requireUnprotected(branch.value, request.protectedBranches);
  if (!unprotected.ok) return unprotected;

  const existing = await findRunCommit(repo, request.runId);
  if (!existing.ok) return existing;
  if (existing.value !== undefined) {
    return gitOk({ status: 'already-committed', sha: existing.value });
  }

  const diff = await diffSnapshots(repo, request.startTree, request.endTree);
  if (!diff.ok) return diff;
  const paths = diff.value;

  const pipelinePaths = paths.filter(isPipelinePath);
  if (pipelinePaths.length > 0) {
    return gitFailure(
      'E_BAD_INPUT',
      `Pipeline paths are never committed: ${pipelinePaths.join(', ')}`,
    );
  }
  if (paths.length === 0) {
    return gitOk({
      status: 'no-changes',
      message: `Run ${request.runId} changed no files; nothing to commit.`,
    });
  }

  const staged = await repo.run(['add', '-A', '--', ...paths], LITERAL_PATHSPECS);
  if (!staged.ok) return staged;

  const committed = await repo.run(
    [
      'commit',
      '--only',
      '-m',
      commitSubject(request),
      '-m',
      `${RUN_TRAILER}: ${request.runId}`,
      '--',
      ...paths,
    ],
    LITERAL_PATHSPECS,
  );
  if (!committed.ok) return committed;

  const sha = await repo.headSha();
  if (!sha.ok) return sha;

  const warnings = paths
    .filter((path) => !request.goalFiles.some((glob) => posix.matchesGlob(path, glob)))
    .map((path) => `${path} is outside the files of Goal ${request.goalId}; committed anyway.`);
  return gitOk({ status: 'committed', sha: sha.value, paths, warnings });
}
