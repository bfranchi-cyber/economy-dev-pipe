import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeRecord } from '../store/record-fixtures.js';
import { recordingFileLayer, type FileOperation } from '../store/recording-file-layer.js';
import {
  checkFrozen,
  approveVersion,
  reopenStageFor,
  restoreApproved,
} from '../../src/tools/freeze.js';
import { calculateConfigDigest } from '../../src/workspace/config-digest.js';
import { writeDocument } from '../../src/workspace/documents.js';
import { getRepoPaths, ticketWorkspacePaths } from '../../src/workspace/paths.js';

const directories: string[] = [];
const REPO_ID = 'repo-id';
const KEY = 'ABC-123';

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentflow-freeze-test-'));
  directories.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function writeConfig(root: string, contents: string): Promise<void> {
  const path = join(root, '.agentflow', 'config.yml');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, 'utf8');
}

describe('approved versions and freeze checks', () => {
  it('stores document bytes as a blob before committing the Approved Version record', async () => {
    const workspace = await createRoot();
    const home = await createRoot();
    const fileOperations: FileOperation[] = [];
    const fileLayer = recordingFileLayer(fileOperations);
    const content = Buffer.from('# Approved Spec\r\n');
    await writeDocument(workspace, KEY, 'requirements.md', content);
    const record = makeRecord({
      state: { stage: 'spec', waits: [], runs: {} },
      config_digest: await calculateConfigDigest(workspace),
    });

    const result = await approveVersion(home, REPO_ID, KEY, workspace, 'spec', record, {
      fileLayer,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.message);
    const hash = createHash('sha256').update(content).digest('hex');
    expect(result.data.approved_versions.spec).toBe(hash);
    const blobRename = fileOperations.findIndex(
      (operation) =>
        operation.op === 'rename' &&
        operation.destination === getRepoPaths(home, REPO_ID, KEY).blob(hash),
    );
    const recordRename = fileOperations.findIndex(
      (operation) =>
        operation.op === 'rename' &&
        operation.destination === getRepoPaths(home, REPO_ID, KEY).record,
    );
    expect(blobRename).toBeGreaterThanOrEqual(0);
    expect(recordRename).toBeGreaterThan(blobRename);
  });

  it('reports no mismatch for an unchanged approved artifact and config', async () => {
    const workspace = await createRoot();
    const home = await createRoot();
    await writeConfig(workspace, 'name: unchanged\n');
    const written = await writeDocument(workspace, KEY, 'requirements.md', '# approved\n');
    const record = makeRecord({
      approved_versions: { spec: written.hash },
      config_digest: await calculateConfigDigest(workspace),
    });

    expect(await checkFrozen(home, REPO_ID, KEY, workspace, record)).toEqual({
      ok: true,
      changed_artifacts: [],
      config_changed: false,
    });
  });

  it('names changed and deleted approved artifacts and ignores unapproved documents', async () => {
    const workspace = await createRoot();
    const home = await createRoot();
    const spec = await writeDocument(workspace, KEY, 'requirements.md', '# approved spec\n');
    const plan = await writeDocument(workspace, KEY, 'plan.md', '# approved plan\n');
    const record = makeRecord({
      approved_versions: { spec: spec.hash, plan: plan.hash },
      config_digest: await calculateConfigDigest(workspace),
    });
    await writeDocument(workspace, KEY, 'requirements.md', '# edited spec\n');
    await rm(ticketWorkspacePaths(workspace, KEY).document('plan.md'));
    await writeDocument(workspace, KEY, 'ticket.json', '{"not":"approved"}');

    const result = await checkFrozen(home, REPO_ID, KEY, workspace, record);

    expect(result).toEqual({
      ok: false,
      reason: 'artifact_changed',
      changed_artifacts: ['plan', 'spec'],
      config_changed: false,
    });
  });

  it('skips freeze checks when the record has no Approved Versions', async () => {
    const workspace = await createRoot();
    const home = await createRoot();
    await writeConfig(workspace, 'name: current\n');
    const record = makeRecord({ config_digest: await calculateConfigDigest(workspace) });

    expect(await checkFrozen(home, REPO_ID, KEY, workspace, record)).toEqual({
      ok: true,
      changed_artifacts: [],
      config_changed: false,
    });
  });

  it('reports a changed config digest as config_changed', async () => {
    const workspace = await createRoot();
    const home = await createRoot();
    await writeConfig(workspace, 'name: before\n');
    const record = makeRecord({ config_digest: await calculateConfigDigest(workspace) });
    await writeConfig(workspace, 'name: after\n');

    expect(await checkFrozen(home, REPO_ID, KEY, workspace, record)).toEqual({
      ok: false,
      reason: 'config_changed',
      changed_artifacts: [],
      config_changed: true,
    });
  });

  it('restores approved blob bytes to the Ticket Workspace and restores the hash', async () => {
    const workspace = await createRoot();
    const home = await createRoot();
    const approved = Buffer.from('# Approved\r\n');
    const written = await writeDocument(workspace, KEY, 'requirements.md', approved);
    const record = makeRecord({
      approved_versions: { spec: written.hash },
      config_digest: await calculateConfigDigest(workspace),
    });
    const committed = await approveVersion(home, REPO_ID, KEY, workspace, 'spec', record);
    if (!committed.ok) throw new Error(committed.error.message);
    await writeDocument(workspace, KEY, 'requirements.md', '# edited\n');

    const restored = await restoreApproved(home, REPO_ID, KEY, workspace, 'spec', committed.data);

    expect(restored.hash).toBe(written.hash);
    expect(await readFile(restored.path)).toEqual(approved);
    expect(await checkFrozen(home, REPO_ID, KEY, workspace, committed.data)).toMatchObject({
      ok: true,
    });
  });

  it.each([
    ['spec', 'spec'],
    ['plan', 'plan'],
    ['patch-12', 'plan'],
    ['correct-course-3', 'correct_course'],
  ] as const)('maps approved artifact %s to reopen stage %s', (artifact, stage) => {
    expect(reopenStageFor(artifact)).toBe(stage);
  });

  it('refuses an artifact name that cannot be mapped to an approved document', () => {
    expect(() => reopenStageFor('patch-0')).toThrow();
    expect(() => reopenStageFor('correct-course-x')).toThrow();
    expect(() => reopenStageFor('other')).toThrow();
  });
});
