import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDocTools } from '../../src/tools/doc.js';
import { FAKE_TICKET_KEY } from '../../src/tools/fake-ticket.js';
import { commitRecord, loadRecord } from '../../src/store/record.js';
import { putBlob } from '../../src/store/blobs.js';
import { makeRecord } from '../store/record-fixtures.js';
import { writeDocument } from '../../src/workspace/documents.js';
import { renderSpec, renderPlan, renderPatchPlan } from '../../src/engine/docs.js';
import type { CorrectCourse, PatchPlan, Plan, Spec } from '../../src/engine/schemas.js';
import { installPersonas } from '../support/run-fixtures.js';

const REPO_ID = 'repo-a';
const KEY = FAKE_TICKET_KEY;
const roots: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentflow-doc-tools-'));
  roots.push(root);
  await installPersonas(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const spec: Spec = {
  acs: [
    {
      id: 'AC-1',
      given: 'a user',
      when: 'opening the page',
      then: 'sees a dashboard',
      source: ['description'],
    },
  ],
  out_of_scope: [],
};

const plan: Plan = {
  goals: [
    {
      id: 'G1',
      acs: ['AC-1'],
      depends_on: [],
      parallel_group: 'main',
      files: ['src/main.ts'],
      items: [
        {
          id: '1',
          description: 'Render dashboard',
          scenarios: [
            {
              id: 'S1.1.1',
              tag: 'new',
              given: 'a user',
              when: 'opening the page',
              then: 'sees a dashboard',
              assertion: 'the dashboard heading is visible',
            },
          ],
        },
      ],
      status: 'pending',
    },
  ],
};

const patch: PatchPlan = {
  add: { goals: [], items: [], scenarios: [] },
  change: { goals: [], items: [], scenarios: [] },
};
const correctCourse: CorrectCourse = {
  affected: ['AC-1'],
  evidence: 'The dashboard contract was incorrect.',
  change: 'Revise the criterion.',
};

async function makeTools(root: string) {
  return createDocTools({
    home: join(root, 'home'),
    repoId: REPO_ID,
    bootId: 'boot-a',
    workspaceRoot: root,
  });
}

async function persistRun(
  root: string,
  stage: 'spec' | 'plan' | 'patch_plan',
  persona: string,
  id = 'R-active',
) {
  const home = join(root, 'home');
  await commitRecord(
    home,
    REPO_ID,
    KEY,
    makeRecord({
      boot_id: 'boot-a',
      state: { stage, runs: { [id]: { id, stage, persona, boot_id: 'boot-a' } }, waits: [] },
    }),
  );
  return { key: KEY, run_id: id };
}

async function readDoc(root: string, name: string): Promise<string> {
  return readFile(join(root, '.agentflow', 'tickets', KEY, name), 'utf8');
}

describe('document tools', () => {
  it('writes a validated Spec through the server and returns its path and exact-byte hash', async () => {
    const root = await makeRoot();
    const tools = await makeTools(root);
    const run = await persistRun(root, 'spec', 'intake');

    const result = await tools.doc_scaffold({ ...run, kind: 'spec', value: spec });

    expect(result).toMatchObject({
      ok: true,
      data: {
        path: expect.stringContaining('requirements.md'),
        hash: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    if (!result.ok) throw new Error(result.error.message);
    expect(await readDoc(root, 'requirements.md')).toContain('AC-1');
    expect(result.data.hash).toBe(
      createHash('sha256')
        .update(await readDoc(root, 'requirements.md'))
        .digest('hex'),
    );
  });

  it('returns every Spec validation problem and writes nothing for invalid input', async () => {
    const root = await makeRoot();
    const tools = await makeTools(root);
    const run = await persistRun(root, 'spec', 'intake');

    const result = await tools.doc_scaffold({
      ...run,
      kind: 'spec',
      value: { acs: [{ id: 'bad', source: ['invalid'] }], out_of_scope: [] },
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'E_DOC_INVALID',
        details: expect.arrayContaining([
          expect.objectContaining({ path: expect.any(String), message: expect.any(String) }),
        ]),
      },
    });
    await expect(
      stat(join(root, '.agentflow', 'tickets', KEY, 'requirements.md')),
    ).rejects.toThrow();
    const log = await readFile(join(root, 'home', REPO_ID, KEY, 'tool-calls.yml'), 'utf8');
    expect(log).toContain('tool: doc_scaffold');
    expect(log).toContain('error_code: E_DOC_INVALID');
  });

  it('rejects a Plan that leaves a Spec acceptance criterion uncovered', async () => {
    const root = await makeRoot();
    const tools = await makeTools(root);
    await persistRun(root, 'plan', 'planner');
    await writeDocument(root, KEY, 'requirements.md', renderSpec(spec));

    const result = await tools.doc_scaffold({
      key: KEY,
      run_id: 'R-active',
      kind: 'plan',
      value: { goals: [] },
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'E_DOC_INVALID',
        details: expect.arrayContaining([
          expect.objectContaining({ message: expect.stringContaining('AC-1') }),
        ]),
      },
    });
  });

  it('writes Patch Plans with the next id and increments patch_loops via engine counters', async () => {
    const root = await makeRoot();
    const home = join(root, 'home');
    const tools = await makeTools(root);
    await writeDocument(root, KEY, 'requirements.md', renderSpec(spec));
    await writeDocument(root, KEY, 'plan.md', renderPlan(plan));
    await commitRecord(
      home,
      REPO_ID,
      KEY,
      makeRecord({
        boot_id: 'boot-a',
        next_ids: { patch_plan: 4 },
        state: {
          stage: 'patch_plan',
          runs: {
            'R-active': {
              id: 'R-active',
              stage: 'patch_plan',
              persona: 'planner',
              boot_id: 'boot-a',
            },
          },
          waits: [],
        },
      }),
    );

    const result = await tools.doc_scaffold({
      key: KEY,
      run_id: 'R-active',
      kind: 'patch_plan',
      value: patch,
    });
    const record = await loadRecord(home, REPO_ID, KEY);

    expect(result).toMatchObject({
      ok: true,
      data: { path: expect.stringContaining('patch-5.md') },
    });
    expect(await readDoc(root, 'patch-5.md')).toContain('Patch Plan');
    expect(record).toMatchObject({
      ok: true,
      data: { next_ids: { patch_plan: 5 }, counters: { ticket: { patch_loops: 1 } } },
    });
  });

  it('writes Correct-Course proposals as numbered server-owned documents', async () => {
    const root = await makeRoot();
    const home = join(root, 'home');
    const tools = await makeTools(root);
    await writeDocument(root, KEY, 'requirements.md', renderSpec(spec));
    await writeDocument(root, KEY, 'plan.md', renderPlan(plan));
    await commitRecord(
      home,
      REPO_ID,
      KEY,
      makeRecord({
        boot_id: 'boot-a',
        next_ids: { correct_course: 2 },
        state: {
          stage: 'patch_plan',
          runs: {
            'R-active': {
              id: 'R-active',
              stage: 'patch_plan',
              persona: 'planner',
              boot_id: 'boot-a',
            },
          },
          waits: [],
        },
      }),
    );

    const result = await tools.doc_scaffold({
      key: KEY,
      run_id: 'R-active',
      kind: 'correct_course',
      value: correctCourse,
    });

    expect(result).toMatchObject({
      ok: true,
      data: { path: expect.stringContaining('correct-course-3.md') },
    });
    expect(await readDoc(root, 'correct-course-3.md')).toContain('AC-1');
  });

  it('requires the current Stage Persona and refuses absent, wrong, and stale Runs', async () => {
    const root = await makeRoot();
    const tools = await makeTools(root);
    await persistRun(root, 'spec', 'planner');
    const wrongPersona = await tools.doc_scaffold({
      key: KEY,
      run_id: 'R-active',
      kind: 'spec',
      value: spec,
    });
    const staleRun = await tools.doc_scaffold({
      key: KEY,
      run_id: 'R-old',
      kind: 'spec',
      value: spec,
    });
    await commitRecord(
      join(root, 'home'),
      REPO_ID,
      KEY,
      makeRecord({ boot_id: 'boot-a', state: { stage: 'spec', runs: {}, waits: [] } }),
    );
    const noRun = await tools.doc_scaffold({
      key: KEY,
      run_id: 'R-active',
      kind: 'spec',
      value: spec,
    });

    expect(wrongPersona).toMatchObject({ ok: false, error: { code: 'E_NOT_AUTHORIZED' } });
    expect(staleRun).toMatchObject({ ok: false, error: { code: 'E_STALE_RUN' } });
    expect(noRun).toMatchObject({ ok: false, error: { code: 'E_NOT_AUTHORIZED' } });
  });

  it('reads the Current Plan including approved patches and returns a typed error when absent', async () => {
    const root = await makeRoot();
    const home = join(root, 'home');
    const tools = await makeTools(root);
    const planWritten = await writeDocument(root, KEY, 'plan.md', renderPlan(plan));
    const planBlob = await putBlob(home, REPO_ID, KEY, await readFile(planWritten.path));
    const approvedPatch = await writeDocument(root, KEY, 'patch-1.md', renderPatchPlan(patch));
    const patchBytes = await readFile(approvedPatch.path);
    const patchBlob = await putBlob(home, REPO_ID, KEY, patchBytes);
    expect(approvedPatch.path).toContain('patch-1.md');
    await commitRecord(
      home,
      REPO_ID,
      KEY,
      makeRecord({
        approved_versions: { plan: planBlob, 'patch-1': patchBlob },
        boot_id: 'boot-a',
        state: { stage: 'plan', waits: [], runs: {} },
      }),
    );

    const section = await tools.doc_section(KEY, 'plan', 'G1');
    const missing = await tools.doc_section(KEY, 'plan', 'G9');

    expect(section).toMatchObject({ ok: true, data: { id: 'G1' } });
    expect(missing).toMatchObject({ ok: false, error: { code: 'E_DOC_INVALID' } });
  });
});
