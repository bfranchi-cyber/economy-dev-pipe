import { z } from 'zod';
import {
  TicketKeySchema,
  type Plan,
  type ServerRecord,
  type ToolEnvelope,
} from '../engine/schemas.js';
import { commitRunDiff, type RunCommitOutcome } from '../git/commit.js';
import type { Repo } from '../git/repo.js';
import { takeSnapshot } from '../git/snapshot.js';
import { isStaleRun } from '../store/boot.js';
import type { FileLayer } from '../store/file-layer.js';
import { isMissingFile } from '../store/fs-error.js';
import { readCurrentPlan } from './doc.js';
import { ok } from './envelope.js';
import {
  LAST_END_SNAPSHOT,
  ToolFailure,
  createToolSupport,
  endSnapshotKey,
  inputKey,
  loadSettings,
  personaCall,
  startSnapshotKey,
  unwrapGit,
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
function treeOf(snapshot: { id?: string } | undefined, message: string): string {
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

  /**
   * Commits the Run's diff. The end Snapshot is taken once per Run and kept, so a repeat call commits
   * nothing new and moves no pointer: the first successful call records the end and the last-end pointer.
   */
  async function prepare(
    input: CommitPrepareInput,
    record: ServerRecord,
  ): Promise<RunCommitOutcome> {
    if (isStaleRun(record, { boot_id: options.bootId })) {
      throw new ToolFailure(
        'E_STALE_RUN',
        `The Ticket record of ${input.key} belongs to another server boot.`,
      );
    }
    if (record.state.run?.id !== input.run_id) {
      throw new ToolFailure('E_STALE_RUN', `Run ${input.run_id} is not active for ${input.key}.`);
    }
    const startTree = treeOf(
      record.snapshots[startSnapshotKey(input.run_id)],
      `Run ${input.run_id} has no start Snapshot; call state_get to issue the Run first.`,
    );
    const endKey = endSnapshotKey(input.run_id);
    const recordedEnd = record.snapshots[endKey];
    const end = recordedEnd ?? unwrapGit(await takeSnapshot(repo, { now }));
    const endTree = treeOf(end, `Run ${input.run_id} has no end Snapshot.`);
    const settings = await loadSettings(root);

    const outcome = unwrapGit(
      await commitRunDiff(repo, {
        key: input.key,
        goalId: input.goal_id,
        phase: input.phase,
        summary: input.summary,
        runId: input.run_id,
        goalFiles: await goalFilesOf(root, input.key, record, input.goal_id, fileLayer),
        startTree,
        endTree,
        protectedBranches: settings.git.protected,
      }),
    );
    if (recordedEnd !== undefined) return outcome;
    await support.commitRecord(input.key, {
      ...record,
      snapshots: { ...record.snapshots, [endKey]: end, [LAST_END_SNAPSHOT]: end },
    });
    return outcome;
  }

  async function commitPrepare(input: unknown): Promise<ToolEnvelope<RunCommitOutcome>> {
    const envelope = await personaCall(
      'commit_prepare',
      input,
      CommitPrepareInputSchema,
      async (parsed) =>
        ok(await support.withExistingRecord(parsed.key, (record) => prepare(parsed, record))),
    );
    await support.logRecordedCall(inputKey(input), 'commit_prepare', envelope);
    return envelope;
  }

  return { commit_prepare: commitPrepare };
}
