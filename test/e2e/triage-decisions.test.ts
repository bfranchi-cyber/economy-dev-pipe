import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDecisionForm } from '../../src/gates/elicitation.js';
import type { ChecksResult, TestRunResult } from '../../src/run/test-runner.js';
import type { NormalizedCase, TestReport } from '../../src/run/test-report.js';
import type { ServerRecord } from '../../src/engine/schemas.js';
import type { PendingGateView } from '../../src/tools/gate.js';
import { loadRecord } from '../../src/store/record.js';
import {
  ACCEPTANCE_KEY,
  ACCEPTANCE_REPO_ID,
  createAcceptanceWorkspace,
  type AcceptanceWorkspace,
} from '../support/acceptance-workspace.js';
import { approveSpecAndPlan, expectOk, runOf } from '../support/acceptance-flow.js';

/**
 * Human decisions on a triage anomaly: continue (with its waivable findings only), strengthen_test (back to
 * Red for the current Goal), and edit_plan (the planner's patch path). The test runner is injected so each
 * anomaly is deterministic; the Gate, the records and the reload are real.
 */

type Outcome = 'pass' | 'fail' | 'missing';
let outcome: Outcome = 'pass';

const SCENARIO = 'S1.1.1';

function scenarioReport(): TestRunResult {
  const cases: NormalizedCase[] =
    outcome === 'missing'
      ? []
      : [
          {
            file: 'test/math.test.mjs',
            fullName: `${SCENARIO} adds two numbers`,
            title: `${SCENARIO} adds two numbers`,
            scenarioIds: [SCENARIO],
            status: outcome === 'pass' ? 'passed' : 'failed',
            failure:
              outcome === 'pass'
                ? null
                : { kind: 'assertion', message: 'expected 3', truncated: false },
          },
        ];
  const failed = cases.filter((test) => test.status === 'failed').length;
  const report: TestReport = {
    counters: {
      files: 1,
      total: cases.length,
      passed: cases.length - failed,
      failed,
      skipped: 0,
      pending: 0,
      todo: 0,
      fileFailures: 0,
    },
    cases,
    droppedCases: 0,
    fileFailures: [],
    failures: cases.flatMap((test) =>
      test.failure === null
        ? []
        : [
            {
              origin: 'case',
              file: test.file,
              fullName: test.fullName,
              scenarioIds: test.scenarioIds,
              kind: test.failure.kind,
              message: test.failure.message,
              truncated: false,
            },
          ],
    ),
    droppedFailures: 0,
    blocksWave: false,
  };
  return {
    runner: { kind: 'vitest', version: '5.1.0' },
    outcome: failed === 0 && cases.length > 0 ? 'passed' : 'failed',
    exitCode: failed === 0 && cases.length > 0 ? 0 : 1,
    timedOut: false,
    report,
    runnerFailure: null,
  };
}

const passingChecks: ChecksResult = {
  outcome: 'passed',
  counters: { total: 1, passed: 1, failed: 0 },
  checks: [],
};

const SPEC = {
  acs: [{ id: 'AC-1', given: 'a', when: 'b', then: 'c', source: ['description'] }],
  out_of_scope: [],
};

function planWith(tag: 'new' | 'existing') {
  return {
    goals: [
      {
        id: 'G1',
        acs: ['AC-1'],
        depends_on: [],
        parallel_group: 'g1',
        files: ['src/math.mjs'],
        items: [
          {
            id: '1',
            description: 'add returns the sum',
            scenarios: [
              {
                id: SCENARIO,
                given: 'a',
                when: 'b',
                then: 'c',
                tag,
                assertion: 'add(1, 2) is 3',
              },
            ],
          },
        ],
        status: 'pending',
      },
    ],
  };
}

let workspace: AcceptanceWorkspace | undefined;

afterEach(async () => {
  await workspace?.cleanup();
  workspace = undefined;
  outcome = 'pass';
});

async function recordOf(ws: AcceptanceWorkspace): Promise<ServerRecord> {
  const loaded = await loadRecord(ws.home, ACCEPTANCE_REPO_ID, ACCEPTANCE_KEY);
  if (!loaded.ok) throw new Error(loaded.error.message);
  return loaded.data;
}

/** Red G1 committed and reported, and triage raised Ask Human for the anomaly. */
async function reachTriageAsk(ws: AcceptanceWorkspace, tag: 'new' | 'existing') {
  const key = ACCEPTANCE_KEY;
  const red = runOf(await approveSpecAndPlan(ws, SPEC, planWith(tag)));
  expectOk(
    await ws.ticket.commit_prepare({
      key,
      run_id: red.id,
      goal_id: 'G1',
      phase: 'red',
      summary: 'Red',
    }),
  );
  expectOk(
    await ws.run.run_report({
      key,
      run_id: red.id,
      status: 0,
      summary: 'Red',
      result: { kind: 'red', goal: 'G1', scenario_ids: [SCENARIO], changed_paths: [] },
    }),
  );
  expect(
    expectOk(await ws.ticket.state_advance({ key, report_run_id: red.id })).state,
  ).toMatchObject({
    stage: 'ask_human',
  });
}

async function openTriageGate(ws: AcceptanceWorkspace): Promise<PendingGateView> {
  return expectOk(
    await ws.ticket.gate_request({ key: ACCEPTANCE_KEY, reason: 'triage_anomaly' }),
  ) as PendingGateView;
}

describe('a continue at a triage anomaly', () => {
  it('overrides a failing existing Scenario to new, persists it linked to its GateRecord, and proceeds to Green', async () => {
    outcome = 'fail';
    workspace = await createAcceptanceWorkspace({
      tests: async () => scenarioReport(),
      checks: async () => passingChecks,
    });
    const ws = workspace;
    await reachTriageAsk(ws, 'existing');
    const gate = await openTriageGate(ws);

    const planBefore = await readFile(
      join(ws.repo.root, '.agentflow', 'tickets', ACCEPTANCE_KEY, 'plan.md'),
      'utf8',
    );
    expectOk(
      await ws.ticket.gate_confirm({ key: ACCEPTANCE_KEY, gate_id: gate.id, decision: 'continue' }),
    );
    const after = await recordOf(ws);
    expect(after.overrides[SCENARIO]).toMatchObject({
      gate_record_id: gate.id,
      effective_expectation: 'new',
      problem: 'existing_failed',
    });
    expect(after.pending_triage).toBeUndefined();
    expect(runOf(expectOk(await ws.ticket.state_get({ key: ACCEPTANCE_KEY })))).toMatchObject({
      stage: 'implement:green',
    });
    // The Goal's bundle shows the effective expectation and the override note; the frozen Plan bytes are unchanged.
    const greenRun = runOf(expectOk(await ws.ticket.state_get({ key: ACCEPTANCE_KEY })));
    const bundle = JSON.stringify(
      expectOk(await ws.run.bundle_get({ key: ACCEPTANCE_KEY, run_id: greenRun.id })),
    );
    expect(bundle).toContain('[new] given');
    expect(bundle).toContain('override: effective new (planned existing) by ' + gate.id);
    expect(
      await readFile(
        join(ws.repo.root, '.agentflow', 'tickets', ACCEPTANCE_KEY, 'plan.md'),
        'utf8',
      ),
    ).toBe(planBefore);
    // Reload: the same override and the same Green Run.
    expect((await recordOf(ws)).overrides[SCENARIO]).toMatchObject({
      effective_expectation: 'new',
    });
  }, 120_000);

  it('refuses to waive a missing test: no GateRecord, no override, and the Gate stays open', async () => {
    outcome = 'missing';
    workspace = await createAcceptanceWorkspace({
      tests: async () => scenarioReport(),
      checks: async () => passingChecks,
    });
    const ws = workspace;
    await reachTriageAsk(ws, 'new');
    const gate = await openTriageGate(ws);
    const gatesBefore = (await recordOf(ws)).gate_records.length;

    const refused = await ws.ticket.gate_confirm({
      key: ACCEPTANCE_KEY,
      gate_id: gate.id,
      decision: 'continue',
    });
    expect(refused).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
    const after = await recordOf(ws);
    expect(after.overrides).toEqual({});
    expect(after.gate_records).toHaveLength(gatesBefore);
    expect(after.pending_triage).toBeDefined();
  }, 120_000);

  it('strengthen_test sends the current Goal back to Red, keeps overrides and other Goals unchanged', async () => {
    outcome = 'pass';
    workspace = await createAcceptanceWorkspace({
      tests: async () => scenarioReport(),
      checks: async () => passingChecks,
    });
    const ws = workspace;
    await reachTriageAsk(ws, 'new');
    const gate = await openTriageGate(ws);

    expectOk(
      await ws.ticket.gate_confirm({
        key: ACCEPTANCE_KEY,
        gate_id: gate.id,
        decision: 'strengthen_test',
      }),
    );
    const after = await recordOf(ws);
    expect(after.state).toMatchObject({
      stage: 'implement:red',
      cursor: { goal: 'G1', phase: 'red' },
    });
    expect(after.overrides).toEqual({});
    expect(after.pending_triage).toBeUndefined();
    // A request for a stronger test is an edit of the gate, never an approval: the edit count rises, nothing resets.
    expect(after.counters?.gate.ask_human).toEqual({ edit_rounds: 1 });
    expect(runOf(expectOk(await ws.ticket.state_get({ key: ACCEPTANCE_KEY })))).toMatchObject({
      stage: 'implement:red',
      persona: 'implementer',
    });
  }, 120_000);

  it('edit_plan routes to the planner patch path', async () => {
    outcome = 'pass';
    workspace = await createAcceptanceWorkspace({
      tests: async () => scenarioReport(),
      checks: async () => passingChecks,
    });
    const ws = workspace;
    await reachTriageAsk(ws, 'new');
    const gate = await openTriageGate(ws);

    expectOk(
      await ws.ticket.gate_confirm({
        key: ACCEPTANCE_KEY,
        gate_id: gate.id,
        decision: 'edit_plan',
      }),
    );
    expect(runOf(expectOk(await ws.ticket.state_get({ key: ACCEPTANCE_KEY })))).toMatchObject({
      stage: 'patch_plan',
      persona: 'planner',
    });
  }, 120_000);

  it('refuses a decision argument on gate_request, which only the human channel may supply', async () => {
    outcome = 'pass';
    workspace = await createAcceptanceWorkspace({
      tests: async () => scenarioReport(),
      checks: async () => passingChecks,
    });
    const ws = workspace;
    await reachTriageAsk(ws, 'new');
    const refused = await ws.ticket.gate_request({
      key: ACCEPTANCE_KEY,
      reason: 'triage_anomaly',
      decision: 'continue',
    });
    expect(refused).toMatchObject({ ok: false });
    expect((await recordOf(ws)).overrides).toEqual({});
  }, 120_000);
});

describe('the Gate decision form', () => {
  it('offers strengthen_test only at a triage anomaly, and describes it', () => {
    const triage = buildDecisionForm('ask_human', 'Ask.', 'triage_anomaly');
    const triageChoice = triage.requestedSchema.properties.decision;
    expect(triageChoice && 'enum' in triageChoice ? triageChoice.enum : undefined).toContain(
      'strengthen_test',
    );
    expect(triage.message).toContain('strengthen_test: the test does not check the behaviour');
    const loop = buildDecisionForm('ask_human', 'Ask.', 'loop_checkpoint');
    const loopChoice = loop.requestedSchema.properties.decision;
    expect(loopChoice && 'enum' in loopChoice ? loopChoice.enum : undefined).not.toContain(
      'strengthen_test',
    );
    expect(loop.message).toBe('Ask.');
  });
});
