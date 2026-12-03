import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Plan } from '../../src/engine/schemas.js';
import { createHandoffTools, readHandoff } from '../../src/tools/handoff.js';
import { loadPersonas } from '../../src/workspace/personas.js';
import {
  RUN_KEY,
  createRunHarness,
  disposeRunHarnesses,
  persist,
  recordOf,
  runOf,
  runToolOptions,
  seedGreenRun,
  seedRecord,
  startSnapshotFor,
  writePlan,
  type RunHarness,
} from '../support/run-fixtures.js';

afterEach(disposeRunHarnesses);

const PLAN: Plan = {
  goals: [
    {
      id: 'G1',
      acs: ['AC-1'],
      depends_on: [],
      parallel_group: 'main',
      files: ['src/feature.ts'],
      items: [
        {
          id: '1',
          description: 'Answer the question',
          scenarios: [
            {
              id: 'S1.1.1',
              tag: 'new',
              given: 'a reader',
              when: 'the feature runs',
              then: 'it answers',
              assertion: 'the answer is 42',
            },
          ],
        },
      ],
      status: 'in_progress',
    },
  ],
};

const COUNTERS = {
  phase: { G1: { green: { attempts: 2, same_failure_runs: 1 } } },
  goal: {},
  ticket: { patch_loops: 0, ask_human: 0 },
  gate: {},
};

/** The human-filled fields a Persona gives; everything else is the server's to fill. */
const HUMAN_FIELDS = {
  reason: 'stuck',
  attempts: ['tried the parser fix', 'tried a retry wrapper'],
  ask: 'Which module owns the retry policy?',
  constraints: ['no new dependencies'],
} as const;

const handoffPath = (root: string, id: string) =>
  join(root, '.agentflow', 'tickets', RUN_KEY, 'handoffs', `${id}.yml`);

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** A Green Run of G1 with its plan, its start Snapshot, one changed file and the Ticket's counters. */
async function greenRunWithChange(harness: RunHarness): Promise<void> {
  await writePlan(harness, RUN_KEY, PLAN);
  await seedGreenRun(harness);
  const record = await recordOf(harness, RUN_KEY);
  await persist(harness, RUN_KEY, { ...record, state: { ...record.state, counters: COUNTERS } });
  await mkdir(join(harness.root, 'src'), { recursive: true });
  await writeFile(join(harness.root, 'src', 'feature.ts'), 'export const answer = 42;\n', 'utf8');
}

async function promptPathOf(harness: RunHarness, persona: string): Promise<string> {
  const loaded = await loadPersonas(harness.root);
  if (!loaded.ok) throw new Error(loaded.error.message);
  const entry = loaded.data.personas.get(persona);
  if (entry === undefined) throw new Error(`no persona ${persona}`);
  return entry.prompt.path;
}

describe('handoff_create authorization', () => {
  it.each([
    ['implementer', 'implement:green'],
    ['refactorer', 'implement:refactor'],
    ['escalation', 'escalation_run'],
  ] as const)('accepts a Handoff from the %s Persona at %s', async (persona, stage) => {
    const harness = await createRunHarness();
    await writePlan(harness, RUN_KEY, PLAN);
    await seedRecord(harness, RUN_KEY, {
      stage,
      runs: [runOf({ id: 'R-1', stage, persona })],
      cursor: { wave: 1, goal: 'G1', phase: 'green', goals: { G1: 'in_progress' } },
      snapshots: await startSnapshotFor(harness, 'R-1'),
    });

    const result = await createHandoffTools(runToolOptions(harness)).handoff_create({
      key: RUN_KEY,
      run_id: 'R-1',
      ...HUMAN_FIELDS,
    });

    expect(result).toMatchObject({ ok: true, data: { handoff: { persona } } });
  });

  it.each([
    ['intake', 'spec'],
    ['planner', 'plan'],
    ['reviewer', 'validate'],
    ['synthesizer', 'validate'],
  ] as const)('refuses the %s Persona at %s with E_NOT_AUTHORIZED', async (persona, stage) => {
    const harness = await createRunHarness();
    await writePlan(harness, RUN_KEY, PLAN);
    await seedRecord(harness, RUN_KEY, {
      stage,
      runs: [runOf({ id: 'R-1', stage, persona })],
      cursor: { wave: 1, goal: 'G1', phase: 'green', goals: { G1: 'in_progress' } },
    });

    const result = await createHandoffTools(runToolOptions(harness)).handoff_create({
      key: RUN_KEY,
      run_id: 'R-1',
      ...HUMAN_FIELDS,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'E_NOT_AUTHORIZED', message: expect.stringContaining('handoff_create') },
    });
    expect((await recordOf(harness, RUN_KEY)).handoffs).toEqual({});
  });
});

describe('handoff_create server-filled fields', () => {
  it('writes a Handoff whose server fields come from the Run, the Plan, the Snapshot diff and the counters', async () => {
    const harness = await createRunHarness();
    await greenRunWithChange(harness);
    await harness.repo.git(['update-ref', 'refs/agentflow/PROJ-1/R-1', 'HEAD']);
    const tools = createHandoffTools(runToolOptions(harness));

    const result = await tools.handoff_create({
      key: RUN_KEY,
      run_id: 'R-1',
      ...HUMAN_FIELDS,
      // A caller cannot choose any server-filled field: these are ignored.
      persona: 'reviewer',
      model: 'some-other-model',
      goal: 'G9',
      phase: 'red',
      files: ['src/elsewhere.ts'],
    });

    expect(result).toEqual({
      ok: true,
      data: {
        handoff: {
          id: 'H-1',
          run_id: 'R-1',
          ...HUMAN_FIELDS,
          persona: 'implementer',
          model: 'haiku-5.5',
          goal: 'G1',
          phase: 'green',
          scenario_ids: ['S1.1.1'],
          files: ['src/feature.ts'],
          counters: { attempts: 2, same_failure_runs: 1 },
          discard_refs: ['refs/agentflow/PROJ-1/R-1'],
          role_prompt_path: await promptPathOf(harness, 'implementer'),
        },
      },
    });
  });

  it('gives a Run with no counters yet zero counters', async () => {
    const harness = await createRunHarness();
    await writePlan(harness, RUN_KEY, PLAN);
    await seedGreenRun(harness);

    const result = await createHandoffTools(runToolOptions(harness)).handoff_create({
      key: RUN_KEY,
      run_id: 'R-1',
      ...HUMAN_FIELDS,
    });

    expect(result).toMatchObject({
      ok: true,
      data: { handoff: { counters: { attempts: 0, same_failure_runs: 0 }, discard_refs: [] } },
    });
  });
});

describe('handoff_create storage', () => {
  it('writes handoffs/H-1.yml, stores it under its id, and reads back the same Handoff', async () => {
    const harness = await createRunHarness();
    await greenRunWithChange(harness);

    const result = await createHandoffTools(runToolOptions(harness)).handoff_create({
      key: RUN_KEY,
      run_id: 'R-1',
      ...HUMAN_FIELDS,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(await readHandoff(harness.root, RUN_KEY, 'H-1')).toEqual(result.data.handoff);
    expect((await recordOf(harness, RUN_KEY)).handoffs).toEqual({ 'H-1': result.data.handoff });
    expect((await recordOf(harness, RUN_KEY)).next_ids.handoff).toBe(1);
  });

  it('allocates the next H-n from the record counter', async () => {
    const harness = await createRunHarness();
    await greenRunWithChange(harness);
    const record = await recordOf(harness, RUN_KEY);
    await persist(harness, RUN_KEY, { ...record, next_ids: { ...record.next_ids, handoff: 4 } });

    const result = await createHandoffTools(runToolOptions(harness)).handoff_create({
      key: RUN_KEY,
      run_id: 'R-1',
      ...HUMAN_FIELDS,
    });

    expect(result).toMatchObject({ ok: true, data: { handoff: { id: 'H-5' } } });
  });

  it('refuses a second Handoff for the same Run and writes nothing', async () => {
    const harness = await createRunHarness();
    await greenRunWithChange(harness);
    const tools = createHandoffTools(runToolOptions(harness));
    await tools.handoff_create({ key: RUN_KEY, run_id: 'R-1', ...HUMAN_FIELDS });

    const second = await tools.handoff_create({ key: RUN_KEY, run_id: 'R-1', ...HUMAN_FIELDS });

    expect(second).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
    expect(await fileExists(handoffPath(harness.root, 'H-2'))).toBe(false);
  });

  it('re-validates a stored Handoff on read and refuses a file that no longer matches the schema', async () => {
    const harness = await createRunHarness();
    await greenRunWithChange(harness);
    await createHandoffTools(runToolOptions(harness)).handoff_create({
      key: RUN_KEY,
      run_id: 'R-1',
      ...HUMAN_FIELDS,
    });
    await writeFile(handoffPath(harness.root, 'H-1'), 'id: H-1\nreason: stuck\n', 'utf8');

    await expect(readHandoff(harness.root, RUN_KEY, 'H-1')).rejects.toThrow(/H-1/);
  });
});

describe('handoff_create human-filled fields', () => {
  it.each([
    ['reason', { reason: 'bored' }],
    ['reason', { reason: undefined }],
    ['ask', { ask: '' }],
    ['ask', { ask: undefined }],
    ['constraints', { constraints: 'none' }],
    ['attempts', { attempts: [''] }],
  ])('refuses a bad %s with E_BAD_INPUT naming it, and writes nothing', async (field, override) => {
    const harness = await createRunHarness();
    await greenRunWithChange(harness);

    const result = await createHandoffTools(runToolOptions(harness)).handoff_create({
      key: RUN_KEY,
      run_id: 'R-1',
      ...HUMAN_FIELDS,
      ...override,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'E_BAD_INPUT', message: expect.stringContaining(field) },
    });
    expect((await recordOf(harness, RUN_KEY)).handoffs).toEqual({});
    expect(await fileExists(handoffPath(harness.root, 'H-1'))).toBe(false);
  });
});
