import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  GoalPhase,
  Handoff,
  HandoffReason,
  Plan,
  Run,
  ServerRecord,
  Stage,
} from '../../src/engine/schemas.js';
import { readMemlog } from '../../src/store/append-log.js';
import type { Snapshot } from '../../src/git/snapshot.js';
import { createCommitTools } from '../../src/tools/commit.js';
import {
  escalationChoices,
  escalationChoicesOf,
  escalationGateFacts,
} from '../../src/tools/escalation.js';
import { createGateTools } from '../../src/tools/gate.js';
import { createHandoffTools } from '../../src/tools/handoff.js';
import { createRunTools } from '../../src/tools/run.js';
import { createStateTools } from '../../src/tools/state.js';
import { loadSettings } from '../../src/tools/tool-support.js';
import {
  authorizeToolCall,
  loadPersonas,
  type ResolvedTiers,
} from '../../src/workspace/personas.js';
import { getRepoPaths } from '../../src/workspace/paths.js';
import {
  GOAL_CURSOR,
  RUN_BOOT_ID,
  RUN_KEY,
  RUN_NOW,
  RUN_REPO_ID,
  createRunHarness,
  disposeRunHarnesses,
  persist,
  recordOf,
  runOf,
  runToolOptions,
  seedRecord,
  startSnapshotFor,
  writePlan,
  type RunHarness,
} from '../support/run-fixtures.js';

afterEach(disposeRunHarnesses);

const STUCK_RUN_ID = 'R-1';
const ESCALATION_RUN_ID = 'R-2';
const ISSUED_RUN_ID = 'R-3';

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

const HUMAN_FIELDS = {
  reason: 'stuck',
  attempts: ['tried the parser fix', 'tried a retry wrapper'],
  ask: 'Which module owns the retry policy?',
  constraints: ['no new dependencies'],
} as const;

/** The stuck Run's stored Handoff, as handoff_create files it (FR-24). */
function stuckHandoff(reason: HandoffReason): Handoff {
  return {
    id: 'H-1',
    run_id: STUCK_RUN_ID,
    reason,
    attempts: ['tried the parser fix', 'tried a retry wrapper'],
    ask: 'Which module owns the retry policy?',
    constraints: ['no new dependencies'],
    persona: 'implementer',
    model: 'haiku-5.5',
    goal: 'G1',
    phase: 'green',
    scenario_ids: ['S1.1.1'],
    files: ['src/feature.ts'],
    counters: { attempts: 2, same_failure_runs: 1 },
    discard_refs: [],
    role_prompt_path: 'prompts/implementer.md',
  };
}

function escalationRun(model?: string): Run {
  return {
    ...runOf({ id: ESCALATION_RUN_ID, stage: 'escalation_run', persona: 'escalation' }),
    ...(model === undefined ? {} : { model }),
  };
}

interface StuckSeed {
  stage: Stage;
  phase?: GoalPhase;
  runs?: Run[];
  snapshots?: Record<string, Snapshot>;
  /** False means the stuck Run stored no Handoff (its last report is not a stuck one). */
  stuck?: boolean;
  reason?: HandoffReason;
}

/** A Ticket record at `stage` with the stuck Run's report and, unless told otherwise, its stored Handoff. */
async function seedStuck(harness: RunHarness, seed: StuckSeed): Promise<ServerRecord> {
  const stored = await seedRecord(harness, RUN_KEY, {
    stage: seed.stage,
    runs: seed.runs ?? [],
    cursor: { ...GOAL_CURSOR, phase: seed.phase ?? 'green' },
    ...(seed.snapshots === undefined ? {} : { snapshots: seed.snapshots }),
  });
  const stuck = seed.stuck !== false;
  return persist(harness, RUN_KEY, {
    ...stored,
    state: {
      ...stored.state,
      last_report: stuck
        ? { run_id: STUCK_RUN_ID, status: 2, row_id: 'G-21', effects: [] }
        : { run_id: STUCK_RUN_ID, status: 0, row_id: 'G-13', effects: [] },
    },
    handoffs: stuck ? { 'H-1': stuckHandoff(seed.reason ?? 'stuck') } : {},
    next_ids: stuck ? { handoff: 1 } : {},
  });
}

function gateTools(harness: RunHarness) {
  return createGateTools({
    home: harness.home,
    repoId: RUN_REPO_ID,
    bootId: RUN_BOOT_ID,
    workspaceRoot: harness.root,
    now: () => RUN_NOW,
    ids: () => ISSUED_RUN_ID,
  });
}

function stateTools(harness: RunHarness) {
  return createStateTools({
    home: harness.home,
    repoId: RUN_REPO_ID,
    bootId: RUN_BOOT_ID,
    workspaceRoot: harness.root,
    repo: harness.gitRepo,
    now: () => RUN_NOW,
    ids: () => ISSUED_RUN_ID,
  });
}

async function memlogOf(harness: RunHarness): Promise<string> {
  return readMemlog(getRepoPaths(harness.home, RUN_REPO_ID, RUN_KEY).memlog);
}

/** A Run of the escalation Persona that has changed `src/feature.ts` and committed it under `phase`. */
async function committedEscalationRun(harness: RunHarness, phase: GoalPhase): Promise<void> {
  await writePlan(harness, RUN_KEY, PLAN);
  await seedStuck(harness, {
    stage: 'escalation_run',
    phase,
    runs: [escalationRun('high-model')],
    snapshots: await startSnapshotFor(harness, ESCALATION_RUN_ID),
  });
  await mkdir(join(harness.root, 'src'), { recursive: true });
  await writeFile(join(harness.root, 'src', 'feature.ts'), 'export const answer = 42;\n', 'utf8');
  const committed = await createCommitTools(runToolOptions(harness)).commit_prepare({
    key: RUN_KEY,
    run_id: ESCALATION_RUN_ID,
    goal_id: 'G1',
    phase,
    summary: 'Resolve the stuck Goal',
  });
  expect(committed).toMatchObject({ ok: true, data: { status: 'committed' } });
}

function escalationReport(entry: Record<string, unknown>) {
  return {
    key: RUN_KEY,
    run_id: ESCALATION_RUN_ID,
    status: 0,
    summary: 'escalation finished',
    result: { kind: 'escalation', entry: { files_changed: ['src/feature.ts'], ...entry } },
  } as const;
}

describe('escalation Gate facts', () => {
  it('names the stuck Run Handoff, lists the models with the high Tier first, and offers no Correct-Course for a stuck Run', async () => {
    const harness = await createRunHarness();
    await writePlan(harness, RUN_KEY, PLAN);
    const record = await seedStuck(harness, { stage: 'escalation' });

    const facts = await escalationGateFacts(harness.root, record);

    expect(facts.handoff).toContain('stuck');
    expect(facts.handoff).toContain('tried the parser fix');
    expect(facts.handoff).toContain('Which module owns the retry policy?');
    expect(facts.models).toEqual(['high-model', 'haiku-5.5', 'luna-6', 'medium-model']);
    expect(facts.correctCourse).toBe(false);
  });

  it('offers Correct-Course only when the stored Handoff reason is spec_conflict', async () => {
    const harness = await createRunHarness();
    const record = await seedStuck(harness, { stage: 'escalation', reason: 'spec_conflict' });

    expect(await escalationGateFacts(harness.root, record)).toMatchObject({ correctCourse: true });
  });

  it('says plainly that no Handoff is stored when the stuck Run has none', async () => {
    const harness = await createRunHarness();
    const record = await seedStuck(harness, { stage: 'escalation', stuck: false });

    const facts = await escalationGateFacts(harness.root, record);

    expect(facts.handoff).toMatch(/no Handoff/i);
    expect(facts.correctCourse).toBe(false);
  });
});

describe('escalation model choice', () => {
  const RESOLVED: ResolvedTiers = {
    tiers: { cheap: ['haiku-5.5'], medium: ['medium-model'], high: ['high-model', 'high-second'] },
    personas: new Map([['escalation', { tier: 'high', models: ['high-model', 'high-second'] }]]),
  };

  it('pre-selects the first model of the high Tier and lists every other Tier after it', () => {
    const choices = escalationChoicesOf(RESOLVED);

    expect(choices).toEqual({
      ok: true,
      data: {
        preselected: 'high-model',
        models: ['high-model', 'high-second', 'haiku-5.5', 'medium-model'],
      },
    });
  });

  it('falls back to the escalation Persona resolved model, and says so, when no high Tier is configured', () => {
    const withoutHigh: ResolvedTiers = {
      tiers: { cheap: ['haiku-5.5'], medium: ['medium-model'] },
      personas: new Map([['escalation', { tier: 'medium', models: ['medium-model'] }]]),
    };

    expect(escalationChoicesOf(withoutHigh)).toEqual({
      ok: true,
      data: { preselected: 'medium-model', models: ['medium-model', 'haiku-5.5'] },
    });
  });

  it('reads the choices from the workspace personas and settings', async () => {
    const harness = await createRunHarness();

    expect(await escalationChoices(harness.root)).toEqual({
      preselected: 'high-model',
      models: ['high-model', 'haiku-5.5', 'luna-6', 'medium-model'],
    });
  });
});

describe('escalation Gate approval', () => {
  it('approving with a chosen model issues the escalation Persona Run on that model, and logs its reason, Persona and model', async () => {
    const harness = await createRunHarness();
    await writePlan(harness, RUN_KEY, PLAN);
    await seedStuck(harness, { stage: 'escalation' });
    const gate = gateTools(harness);

    const requested = await gate.gate_request({ key: RUN_KEY });
    expect(requested).toMatchObject({ ok: true, data: { id: 'GR-1', kind: 'escalation' } });
    const confirmed = await gate.gate_confirm({
      key: RUN_KEY,
      gate_id: 'GR-1',
      decision: 'approve',
      model: 'medium-model',
    });

    expect(confirmed).toMatchObject({
      ok: true,
      data: {
        state: {
          stage: 'escalation_run',
          runs: {
            [ISSUED_RUN_ID]: {
              stage: 'escalation_run',
              persona: 'escalation',
              model: 'medium-model',
            },
          },
        },
      },
    });
    const log = await memlogOf(harness);
    expect(log).toContain('G-22');
    expect(log).toContain('stuck');
    expect(log).toContain('escalation');
    expect(log).toContain('medium-model');
  });

  it('then serves that Run to the Conductor with the chosen model', async () => {
    const harness = await createRunHarness();
    await writePlan(harness, RUN_KEY, PLAN);
    await seedStuck(harness, { stage: 'escalation' });
    await gateTools(harness).gate_request({ key: RUN_KEY });
    await gateTools(harness).gate_confirm({
      key: RUN_KEY,
      gate_id: 'GR-1',
      decision: 'approve',
      model: 'medium-model',
    });

    const directive = await stateTools(harness).state_get({ key: RUN_KEY });

    expect(directive).toMatchObject({
      ok: true,
      data: {
        type: 'run_persona',
        run: {
          id: ISSUED_RUN_ID,
          stage: 'escalation_run',
          persona: 'escalation',
          model: 'medium-model',
        },
      },
    });
  });

  it('uses the pre-selected high Tier model when the approval names none', async () => {
    const harness = await createRunHarness();
    await writePlan(harness, RUN_KEY, PLAN);
    await seedStuck(harness, { stage: 'escalation' });
    await gateTools(harness).gate_request({ key: RUN_KEY });

    const confirmed = await gateTools(harness).gate_confirm({
      key: RUN_KEY,
      gate_id: 'GR-1',
      decision: 'approve',
    });

    expect(confirmed).toMatchObject({
      ok: true,
      data: { state: { runs: { [ISSUED_RUN_ID]: { model: 'high-model' } } } },
    });
  });

  it('refuses a model the Gate did not offer, with E_BAD_INPUT, and leaves the Gate open', async () => {
    const harness = await createRunHarness();
    await writePlan(harness, RUN_KEY, PLAN);
    await seedStuck(harness, { stage: 'escalation' });
    await gateTools(harness).gate_request({ key: RUN_KEY });

    const refused = await gateTools(harness).gate_confirm({
      key: RUN_KEY,
      gate_id: 'GR-1',
      decision: 'approve',
      model: 'not-offered-model',
    });

    expect(refused).toMatchObject({
      ok: false,
      error: { code: 'E_BAD_INPUT', message: expect.stringContaining('not-offered-model') },
    });
    expect((await recordOf(harness, RUN_KEY)).state.stage).toBe('escalation');
  });

  it('refuses a model on any decision other than approval, with E_BAD_INPUT', async () => {
    const harness = await createRunHarness();
    await writePlan(harness, RUN_KEY, PLAN);
    await seedStuck(harness, { stage: 'escalation' });
    await gateTools(harness).gate_request({ key: RUN_KEY });

    const refused = await gateTools(harness).gate_confirm({
      key: RUN_KEY,
      gate_id: 'GR-1',
      decision: 'edit',
      model: 'medium-model',
    });

    expect(refused).toMatchObject({ ok: false, error: { code: 'E_BAD_INPUT' } });
    expect((await recordOf(harness, RUN_KEY)).state.stage).toBe('escalation');
  });

  it('refuses approval when the stuck Run stored no Handoff, and issues no Run', async () => {
    const harness = await createRunHarness();
    await writePlan(harness, RUN_KEY, PLAN);
    await seedStuck(harness, { stage: 'escalation', stuck: false });
    await gateTools(harness).gate_request({ key: RUN_KEY });

    const refused = await gateTools(harness).gate_confirm({
      key: RUN_KEY,
      gate_id: 'GR-1',
      decision: 'approve',
    });

    expect(refused).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
    expect((await recordOf(harness, RUN_KEY)).state.runs).toEqual({});
  });

  it('records the Gate-chosen model on the Handoff the escalation Run later stores', async () => {
    const harness = await createRunHarness();
    await writePlan(harness, RUN_KEY, PLAN);
    await seedStuck(harness, { stage: 'escalation' });
    await gateTools(harness).gate_request({ key: RUN_KEY });
    await gateTools(harness).gate_confirm({
      key: RUN_KEY,
      gate_id: 'GR-1',
      decision: 'approve',
      model: 'medium-model',
    });
    await stateTools(harness).state_get({ key: RUN_KEY });

    const handoff = await createHandoffTools(runToolOptions(harness)).handoff_create({
      key: RUN_KEY,
      run_id: ISSUED_RUN_ID,
      ...HUMAN_FIELDS,
    });

    expect(handoff).toMatchObject({ ok: true, data: { handoff: { model: 'medium-model' } } });
  });
});

describe('escalation Run bundle', () => {
  it('builds the Input Bundle from the stored Handoff and the prompt paths it lists', async () => {
    const harness = await createRunHarness();
    await committedEscalationRun(harness, 'green');

    const bundle = await createRunTools(runToolOptions(harness)).bundle_get({
      key: RUN_KEY,
      run_id: ESCALATION_RUN_ID,
    });

    expect(bundle).toMatchObject({ ok: true, data: { text: expect.any(String) } });
    if (!bundle.ok) return;
    expect(bundle.data.text).toContain('## Handoff');
    expect(bundle.data.text).toContain('Reason: stuck');
    expect(bundle.data.text).toContain('Which module owns the retry policy?');
    expect(bundle.data.text).toContain('prompts/_senior-base.md');
    expect(bundle.data.text).toContain('prompts/implementer.md');
    expect(bundle.data.text).toContain('prompts/escalation.md');
  });
});

describe('escalation Persona tool set', () => {
  it('gives the escalation Persona exactly the implementer tool set, and nothing more', async () => {
    const harness = await createRunHarness();
    const loaded = await loadPersonas(harness.root);
    if (!loaded.ok) throw new Error(loaded.error.message);
    const toolsOf = (persona: string) =>
      [...(loaded.data.personas.get(persona)?.tools ?? [])].sort();

    expect(toolsOf('escalation')).toEqual(toolsOf('implementer'));
    expect(toolsOf('escalation')).toEqual(
      expect.arrayContaining([
        'bundle_get',
        'commit_prepare',
        'handoff_create',
        'run_checks',
        'run_report',
        'run_tests',
        'ask_human',
      ]),
    );
    expect(
      authorizeToolCall(loaded.data, { persona: 'escalation' }, 'state_advance'),
    ).toMatchObject({ ok: false, error: { code: 'E_NOT_AUTHORIZED' } });
  });
});

describe('escalation result routing', () => {
  it.each([
    ['green', 'checks', 'G-25'],
    ['refactor', 'checks', 'G-25'],
    ['red', 'implement:triage', 'G-59'],
    ['triage', 'implement:triage', 'G-59'],
  ] as const)(
    'a resolved escalation from a %s Goal Phase reaches %s (%s)',
    async (phase, next, rowId) => {
      const harness = await createRunHarness();
      await committedEscalationRun(harness, phase);

      const result = await createRunTools(runToolOptions(harness)).run_report(
        escalationReport({ status: 'resolved', summary: 'fixed the parser' }),
      );

      expect(result).toMatchObject({
        ok: true,
        data: {
          report: { run_id: ESCALATION_RUN_ID, status: 0, commit: { sha: expect.any(String) } },
        },
      });
      const record = await recordOf(harness, RUN_KEY);
      expect(record.state.stage).toBe(next);
      expect(record.state.runs).toEqual({});
      const log = await memlogOf(harness);
      expect(log).toContain(rowId);
      expect(log).toContain('high-model');
      expect(log).toContain('stuck');
    },
  );

  it.each([
    ['partial', 'G-26'],
    ['cannot', 'G-27'],
  ] as const)(
    'a %s escalation reaches Ask Human with its summary in the Memlog and a reason to answer it',
    async (status, rowId) => {
      const harness = await createRunHarness();
      await committedEscalationRun(harness, 'green');

      const result = await createRunTools(runToolOptions(harness)).run_report(
        escalationReport({ status, summary: 'the retry policy is still open' }),
      );

      expect(result).toMatchObject({ ok: true });
      const record = await recordOf(harness, RUN_KEY);
      expect(record.state.stage).toBe('ask_human');
      expect(record.state.waits).toContain('ask_human');
      expect(record.state.ask_reason).toBe('escalation_cannot');
      const log = await memlogOf(harness);
      expect(log).toContain(rowId);
      expect(log).toContain('the retry policy is still open');
    },
  );

  it('refuses a successful report whose result is not an escalation result, and stores nothing', async () => {
    const harness = await createRunHarness();
    await committedEscalationRun(harness, 'green');

    const result = await createRunTools(runToolOptions(harness)).run_report({
      key: RUN_KEY,
      run_id: ESCALATION_RUN_ID,
      status: 0,
      summary: 'wrong kind',
      result: { kind: 'green', goal: 'G1', scenario_ids: [], changed_paths: [] },
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'E_BAD_INPUT' } });
    expect((await recordOf(harness, RUN_KEY)).run_reports).toEqual({});
  });
});

/** A failed attempt: the Run's own uncommitted edit, reported as status 1 with no commit. */
async function failedAttempt(harness: RunHarness, reportStatus: 1 | 2 = 1) {
  await writeFile(join(harness.root, 'src', 'feature.ts'), 'export const answer = 0;\n', 'utf8');
  return createRunTools(runToolOptions(harness)).run_report({
    key: RUN_KEY,
    run_id: ESCALATION_RUN_ID,
    status: reportStatus,
    summary: 'the tests still fail',
  });
}

describe('escalation Run retries (status 1)', () => {
  it('relaunches a failed escalation Run below the checkpoint limit on the same model, and the old Run leaves State', async () => {
    const harness = await createRunHarness();
    await committedEscalationRun(harness, 'green');

    const result = await failedAttempt(harness);

    expect(result).toMatchObject({
      ok: true,
      data: { report: { run_id: ESCALATION_RUN_ID, status: 1 } },
    });
    const record = await recordOf(harness, RUN_KEY);
    const runs = Object.values(record.state.runs);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      stage: 'escalation_run',
      persona: 'escalation',
      model: 'high-model',
    });
    expect(runs[0]?.id).not.toBe(ESCALATION_RUN_ID);
    expect(record.state.stage).toBe('escalation_run');
    expect(record.escalation_attempts).toBe(1);
    expect(record.run_reports[ESCALATION_RUN_ID]).toMatchObject({ status: 1 });
  });

  it('serves the relaunched Run without an unattributed-change stop for the failed attempt edits', async () => {
    const harness = await createRunHarness();
    await committedEscalationRun(harness, 'green');
    await failedAttempt(harness);

    const directive = await stateTools(harness).state_get({ key: RUN_KEY });

    expect(directive).toMatchObject({
      ok: true,
      data: { type: 'run_persona', run: { persona: 'escalation' } },
    });
  });

  it('raises Ask Human loop_checkpoint when the failure reaches the checkpoint limit, and resets the count', async () => {
    const harness = await createRunHarness();
    await committedEscalationRun(harness, 'green');
    const limit = (await loadSettings(harness.root)).checkpoint.n;
    const record = await recordOf(harness, RUN_KEY);
    await persist(harness, RUN_KEY, { ...record, escalation_attempts: limit - 1 });

    const result = await failedAttempt(harness);

    expect(result).toMatchObject({ ok: true });
    const raised = await recordOf(harness, RUN_KEY);
    expect(raised.state.stage).toBe('ask_human');
    expect(raised.state.waits).toContain('ask_human');
    expect(raised.state.ask_reason).toBe('loop_checkpoint');
    expect(raised.state.runs).toEqual({});
    expect(raised.escalation_attempts).toBe(0);
    expect(await memlogOf(harness)).toContain('loop_checkpoint');
  });

  it('refuses a stale state_advance and a repeat run_report against a concluded failed Run', async () => {
    const harness = await createRunHarness();
    await committedEscalationRun(harness, 'green');
    await failedAttempt(harness);

    const advanced = await stateTools(harness).state_advance({
      key: RUN_KEY,
      report_run_id: ESCALATION_RUN_ID,
    });
    const repeated = await createRunTools(runToolOptions(harness)).run_report({
      key: RUN_KEY,
      run_id: ESCALATION_RUN_ID,
      status: 1,
      summary: 'again',
    });

    expect(advanced).toMatchObject({ ok: false, error: { code: 'E_STALE_RUN' } });
    // A replayable report with different content is a conflicting repeat, refused rather than applied.
    expect(repeated).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
  });
});

describe('a still-stuck escalation Run reopens the Gate with its own Handoff (G-60)', () => {
  it('shows the second Handoff on the reopened Gate, and approving it issues a fresh escalation Run', async () => {
    const harness = await createRunHarness();
    await writePlan(harness, RUN_KEY, PLAN);
    await seedStuck(harness, { stage: 'escalation' });
    let counter = 100;
    const ids = () => `R-${(counter += 1)}`;
    const gate = createGateTools({
      home: harness.home,
      repoId: RUN_REPO_ID,
      bootId: RUN_BOOT_ID,
      workspaceRoot: harness.root,
      now: () => RUN_NOW,
      ids,
    });
    await gate.gate_request({ key: RUN_KEY });
    const approved = await gate.gate_confirm({
      key: RUN_KEY,
      gate_id: 'GR-1',
      decision: 'approve',
      model: 'medium-model',
    });
    if (!approved.ok) throw new Error(approved.error.message);
    const [firstRunId] = Object.keys(approved.data.state.runs);
    if (firstRunId === undefined) throw new Error('no escalation Run issued');
    const state = stateTools(harness);
    await state.state_get({ key: RUN_KEY });
    const second = await createHandoffTools(runToolOptions(harness)).handoff_create({
      key: RUN_KEY,
      run_id: firstRunId,
      ...HUMAN_FIELDS,
      ask: 'Still stuck: which cache owns the key?',
    });
    expect(second).toMatchObject({ ok: true });
    await createRunTools(runToolOptions(harness)).run_report({
      key: RUN_KEY,
      run_id: firstRunId,
      status: 2,
      reason: 'stuck',
      summary: 'still stuck after the change',
    });

    const reopened = await state.state_advance({ key: RUN_KEY, report_run_id: firstRunId });

    expect(reopened).toMatchObject({ ok: true, data: { state: { stage: 'escalation' } } });
    const regate = await gate.gate_request({ key: RUN_KEY });
    expect(regate).toMatchObject({
      ok: true,
      data: {
        kind: 'escalation',
        content: expect.stringContaining('Still stuck: which cache owns the key?'),
      },
    });
    if (!regate.ok || !('content' in regate.data)) throw new Error('no reopened Gate content');
    expect(regate.data.content).not.toContain('Which module owns the retry policy?');
    const reapproved = await gate.gate_confirm({
      key: RUN_KEY,
      gate_id: 'GR-2',
      decision: 'approve',
      model: 'medium-model',
    });
    expect(reapproved).toMatchObject({ ok: true, data: { state: { stage: 'escalation_run' } } });
    if (!reapproved.ok) return;
    const [freshRunId] = Object.keys(reapproved.data.state.runs);
    expect(freshRunId).not.toBe(firstRunId);
    expect(reapproved.data.state.runs[freshRunId ?? '']).toMatchObject({ model: 'medium-model' });
  });
});
