import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createScheduleTools } from '../../src/tools/schedule.js';
import { writeDocument } from '../../src/workspace/documents.js';
import { renderPlan, renderPatchPlan } from '../../src/engine/docs.js';
import { commitRecord } from '../../src/store/record.js';
import { putBlob } from '../../src/store/blobs.js';
import { makeRecord } from '../store/record-fixtures.js';
import type { PatchPlan, Plan } from '../../src/engine/schemas.js';

const KEY = 'ABC-123';
const REPO_ID = 'repo-a';
const roots: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentflow-schedule-tool-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const goal = (id: string, options: Partial<Plan['goals'][number]> = {}): Plan['goals'][number] => ({
  id,
  acs: ['AC-1'],
  depends_on: [],
  parallel_group: 'shared',
  files: [],
  items: [],
  status: 'pending',
  ...options,
});

const basePlan: Plan = {
  goals: [goal('G1', { files: ['src/auth/*.ts'] }), goal('G2', { files: ['src/profile/*.ts'] })],
};
const emptyPatch: PatchPlan = {
  add: { goals: [], items: [], scenarios: [] },
  change: { goals: [], items: [], scenarios: [] },
};

async function arrange(root: string, plan: Plan, patches: PatchPlan[] = []): Promise<void> {
  const planDocument = await writeDocument(root, KEY, 'plan.md', renderPlan(plan));
  const planHash = await putBlob(
    join(root, 'home'),
    REPO_ID,
    KEY,
    await readFile(planDocument.path),
  );
  const approved: Record<string, string> = { plan: planHash };
  for (const [index, patch] of patches.entries()) {
    const artifact = `patch-${index + 1}`;
    const patchDocument = await writeDocument(root, KEY, `${artifact}.md`, renderPatchPlan(patch));
    approved[artifact] = await putBlob(
      join(root, 'home'),
      REPO_ID,
      KEY,
      await readFile(patchDocument.path),
    );
  }
  await commitRecord(join(root, 'home'), REPO_ID, KEY, makeRecord({ approved_versions: approved }));
}

describe('plan schedule tool', () => {
  it('returns deterministic Waves and warnings for the Current Plan', async () => {
    const root = await makeRoot();
    await arrange(root, basePlan);
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'auth.ts'), 'export {};', 'utf8');
    const tools = createScheduleTools({
      home: join(root, 'home'),
      repoId: REPO_ID,
      workspaceRoot: root,
    });

    const result = await tools.plan_schedule(KEY);

    expect(result).toMatchObject({ ok: true, data: { waves: [['G1', 'G2']], warnings: [] } });
  });

  it('schedules the approved Current Plan including Patch Plans', async () => {
    const root = await makeRoot();
    const patch: PatchPlan = {
      ...emptyPatch,
      add: { ...emptyPatch.add, goals: [goal('G3', { depends_on: ['G1'] })] },
    };
    await arrange(root, basePlan, [patch]);
    const tools = createScheduleTools({
      home: join(root, 'home'),
      repoId: REPO_ID,
      workspaceRoot: root,
      listTree: async () => [],
    });

    const result = await tools.plan_schedule(KEY);

    expect(result).toMatchObject({ ok: true, data: { waves: [['G1', 'G2'], ['G3']] } });
  });

  it('returns E_DOC_INVALID naming the Goals in a Current Plan dependency cycle', async () => {
    const root = await makeRoot();
    const cyclic: Plan = {
      goals: [goal('G1', { depends_on: ['G2'] }), goal('G2', { depends_on: ['G1'] })],
    };
    await arrange(root, cyclic);
    const tools = createScheduleTools({
      home: join(root, 'home'),
      repoId: REPO_ID,
      workspaceRoot: root,
      listTree: async () => [],
    });

    const result = await tools.plan_schedule(KEY);

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'E_DOC_INVALID',
        message: expect.stringContaining('G1'),
        details: expect.arrayContaining([
          expect.objectContaining({ message: expect.stringContaining('G2') }),
        ]),
      },
    });
    const log = await readFile(join(root, 'home', REPO_ID, KEY, 'tool-calls.yml'), 'utf8');
    expect(log).toContain('tool: plan_schedule');
    expect(log).toContain('error_code: E_DOC_INVALID');
  });
});
