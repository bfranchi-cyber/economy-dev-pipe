import { z } from 'zod';
import {
  TicketKeySchema,
  type Plan,
  type ServerRecord,
  type ToolEnvelope,
} from '../engine/schemas.js';
import { commitRunDiff, type RunCommitOutcome } from '../git/commit.js';
import type { Repo } from '../git/repo.js';
import { takeSnapshot, type Snapshot } from '../git/snapshot.js';
import type { FileLayer } from '../store/file-layer.js';
import { isMissingFile } from '../store/fs-error.js';
import { readCurrentPlan } from './doc.js';
import { ok } from './envelope.js';
import {
  LAST_END_SNAPSHOT,
  ToolFailure,
  commitSnapshotKey,
  createToolSupport,
  endSnapshotKey,
  loadSettings,
  requireCurrentGoal,
  runCall,
  startSnapshotKey,
  unwrapGit,
  type RunAuthority,
  type RunGuard,
  type ToolSupportOptions,
} from './tool-support.js';

const CommitPrepareInputSchema = z
  .object({
    key: TicketKeySchema,
    run_id: z.string().min(1),
    goal_id: z.string().min(1),
    phase: z.string().min(1),
    summary: z.string().min(1),
  })
  .strict();
type CommitPrepareInput = z.infer<typeof CommitPrepareInputSchema>;

export interface CommitToolsOptions extends ToolSupportOptions {
  /** The repository whose Run changes are committed. */
  repo: Repo;
  /** The workspace whose settings and Current Plan are read. */
  workspaceRoot: string;
}

/** The `files` globs of one Goal in the Current Plan; none while no plan exists yet. */
async function goalFilesOf(
  root: string,
  key: string,
  record: ServerRecord,
  goalId: string,
  fileLayer: FileLayer | undefined,
): Promise<string[]> {
  let plan: Plan;
  try {
    plan = await readCurrentPlan(root, key, record, fileLayer);
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }
  return plan.goals.find(({ id }) => id === goalId)?.files ?? [];
}

/** The tree id of a stored or fresh Snapshot; a Snapshot without one cannot be attributed. */
export function treeOf(snapshot: { id?: string } | undefined, message: string): string {
  if (snapshot?.id === undefined) throw new ToolFailure('E_INVALID_TRANSITION', message);
  return snapshot.id;
}

/**
 * Creates the Persona-only commit tool. commit_prepare commits exactly the paths that differ between
 * the Run's start Snapshot and its end Snapshot, on the Feature Branch (FR-17, FR-41).
 */
export function createCommitTools(options: CommitToolsOptions) {
  const { repo, workspaceRoot: root, fileLayer } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const support = createToolSupport(options);
  const guard: RunGuard = { root, bootId: options.bootId };

  /**
   * Keeps the Run's end Snapshot and its commit fact, which a Run Report later takes as its commit.
   * A commit already recorded for the Run must be the same commit; a different one is refused.
   */
  async function recordFacts(
    key: string,
    record: ServerRecord,
    runId: string,
    facts: { end?: Snapshot; endTree: string; outcome: RunCommitOutcome },
  ): Promise<void> {
    const snapshots: ServerRecord['snapshots'] = { ...record.snapshots };
    let changed = false;
    if (facts.end !== undefined) {
      snapshots[endSnapshotKey(runId)] = facts.end;
      snapshots[LAST_END_SNAPSHOT] = facts.end;
      changed = true;
    }
    const { outcome } = facts;
    if (outcome.status !== 'no-changes') {
      const commitKey = commitSnapshotKey(runId);
      const recorded = record.snapshots[commitKey];
      if (recorded !== undefined && recorded.head !== outcome.sha) {
        throw new ToolFailure(
          'E_INVALID_TRANSITION',
          `Run ${runId} already has a different commit.`,
        );
      }
      if (recorded === undefined) {
        snapshots[commitKey] = {
          id: facts.endTree,
          head: outcome.sha,
          created_at: now(),
          paths: [],
        };
        changed = true;
      }
    }
    if (changed) await support.commitRecord(key, { ...record, snapshots });
  }

  /**
   * Commits the Run's diff. The end Snapshot is taken once per Run and kept, so a repeat call commits
   * nothing new and moves no pointer: the first successful call records the end and the last-end pointer.
   */
  async function prepare(
    input: CommitPrepareInput,
    authority: RunAuthority,
    record: ServerRecord,
  ): Promise<RunCommitOutcome> {
    requireCurrentGoal(record, input.goal_id);
    const runId = authority.runId;
    const startTree = treeOf(
      record.snapshots[startSnapshotKey(runId)],
      `Run ${runId} has no start Snapshot; call state_get to issue the Run first.`,
    );
    const endKey = endSnapshotKey(runId);
    const recordedEnd = record.snapshots[endKey];
    const freshEnd =
      recordedEnd === undefined ? unwrapGit(await takeSnapshot(repo, { now })) : undefined;
    const endTree = treeOf(recordedEnd ?? freshEnd, `Run ${runId} has no end Snapshot.`);
    const settings = await loadSettings(root);

    const outcome = unwrapGit(
      await commitRunDiff(repo, {
        key: input.key,
        goalId: input.goal_id,
        phase: input.phase,
        summary: input.summary,
        runId,
        goalFiles: await goalFilesOf(root, input.key, record, input.goal_id, fileLayer),
        startTree,
        endTree,
        protectedBranches: settings.git.protected,
      }),
    );
    await recordFacts(input.key, record, runId, {
      ...(freshEnd === undefined ? {} : { end: freshEnd }),
      endTree,
      outcome,
    });
    return outcome;
  }

  async function commitPrepare(input: unknown): Promise<ToolEnvelope<RunCommitOutcome>> {
    return runCall(support, guard, input, {
      tool: 'commit_prepare',
      schema: CommitPrepareInputSchema,
      body: async (parsed, authority, record) => ok(await prepare(parsed, authority, record)),
    });
  }

  return { commit_prepare: commitPrepare };
}
