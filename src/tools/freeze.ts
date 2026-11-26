import { createHash } from 'node:crypto';
import { getBlob, putBlob } from '../store/blobs.js';
import { nodeFileLayer, type FileLayer } from '../store/file-layer.js';
import { commitRecord, type StoreResult } from '../store/record.js';
import type { ServerRecord } from '../engine/schemas.js';
import { calculateConfigDigest } from '../workspace/config-digest.js';
import { readDocument, writeDocument, type WrittenDocument } from '../workspace/documents.js';

export type ApprovedArtifact = 'spec' | 'plan' | `patch-${number}` | `correct-course-${number}`;
export type ReopenStage = 'spec' | 'plan' | 'correct_course';

export interface FreezeOptions {
  fileLayer?: FileLayer;
}

export type FrozenCheck =
  | { ok: true; changed_artifacts: []; config_changed: false }
  | {
      ok: false;
      reason: 'artifact_changed' | 'config_changed';
      changed_artifacts: string[];
      config_changed: boolean;
    };

function documentNameFor(artifact: string): string {
  if (artifact === 'spec') return 'requirements.md';
  if (artifact === 'plan') return 'plan.md';
  if (/^patch-[1-9]\d*$/.test(artifact)) return `${artifact}.md`;
  if (/^correct-course-[1-9]\d*$/.test(artifact)) return `${artifact}.md`;
  throw new Error(`Unknown approved artifact: ${artifact}.`);
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

/** Maps an approved artifact kind to the stage whose Gate must be reopened. */
export function reopenStageFor(artifact: string): ReopenStage {
  if (artifact === 'spec') return 'spec';
  if (artifact === 'plan' || /^patch-[1-9]\d*$/.test(artifact)) return 'plan';
  if (/^correct-course-[1-9]\d*$/.test(artifact)) return 'correct_course';
  throw new Error(`Unknown approved artifact: ${artifact}.`);
}

const REOPEN_PRIORITY: readonly ReopenStage[] = ['spec', 'plan', 'correct_course'];

/** The earliest Stage to re-open for the changed artifacts: a changed Spec re-opens the Spec Gate. */
export function reopenStageForChanges(changed: readonly string[]): ReopenStage | undefined {
  const stages = new Set(changed.map(reopenStageFor));
  return REOPEN_PRIORITY.find((stage) => stages.has(stage));
}

/** Stores exact artifact bytes before atomically committing their hash as an Approved Version. */
export async function approveVersion(
  home: string,
  repoId: string,
  ticketKey: string,
  workspaceRoot: string,
  artifact: ApprovedArtifact,
  record: ServerRecord,
  options: FreezeOptions = {},
): Promise<StoreResult<ServerRecord>> {
  const fileLayer = options.fileLayer ?? nodeFileLayer;
  const bytes = await readDocument(workspaceRoot, ticketKey, documentNameFor(artifact));
  const hash = await putBlob(home, repoId, ticketKey, bytes, { fileLayer });
  return commitRecord(
    home,
    repoId,
    ticketKey,
    { ...record, approved_versions: { ...record.approved_versions, [artifact]: hash } },
    { fileLayer },
  );
}

/** Re-hashes every approved artifact and the config set; missing approved files count as changed. */
export async function checkFrozen(
  home: string,
  repoId: string,
  ticketKey: string,
  workspaceRoot: string,
  record: ServerRecord,
  options: FreezeOptions = {},
): Promise<FrozenCheck> {
  const fileLayer = options.fileLayer ?? nodeFileLayer;
  const changedArtifacts: string[] = [];
  for (const [artifact, approvedHash] of Object.entries(record.approved_versions).sort(byKey)) {
    let actualHash: string | undefined;
    try {
      actualHash = digest(
        await readDocument(workspaceRoot, ticketKey, documentNameFor(artifact), { fileLayer }),
      );
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
    if (actualHash !== approvedHash) changedArtifacts.push(artifact);
  }
  const configChanged = (await calculateConfigDigest(workspaceRoot)) !== record.config_digest;
  if (changedArtifacts.length > 0) {
    return {
      ok: false,
      reason: 'artifact_changed',
      changed_artifacts: changedArtifacts,
      config_changed: configChanged,
    };
  }
  if (configChanged) {
    return { ok: false, reason: 'config_changed', changed_artifacts: [], config_changed: true };
  }
  return { ok: true, changed_artifacts: [], config_changed: false };
}

function byKey(left: [string, string], right: [string, string]): number {
  if (left[0] === right[0]) return 0;
  return left[0] < right[0] ? -1 : 1;
}

/** Restores approved bytes through the atomic Ticket Workspace writer. */
export async function restoreApproved(
  home: string,
  repoId: string,
  ticketKey: string,
  workspaceRoot: string,
  artifact: ApprovedArtifact,
  record: ServerRecord,
  options: FreezeOptions = {},
): Promise<WrittenDocument> {
  const hash = record.approved_versions[artifact];
  if (!hash) throw new Error(`Artifact ${artifact} has no Approved Version.`);
  const fileLayer = options.fileLayer ?? nodeFileLayer;
  const bytes = await getBlob(home, repoId, ticketKey, hash, { fileLayer });
  return writeDocument(workspaceRoot, ticketKey, documentNameFor(artifact), bytes, {
    fileLayer,
  });
}
