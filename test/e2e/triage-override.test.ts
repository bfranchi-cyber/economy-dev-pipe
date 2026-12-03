import { afterEach, describe, expect, it } from 'vitest';
import type { ChecksResult, TestRunResult } from '../../src/run/test-runner.js';
import type { NormalizedCase, TestReport } from '../../src/run/test-report.js';
import type { ServerRecord } from '../../src/engine/schemas.js';
import { loadRecord } from '../../src/store/record.js';
import {
  ACCEPTANCE_KEY,
  ACCEPTANCE_REPO_ID,
  createAcceptanceWorkspace,
  type AcceptanceWorkspace,
} from '../support/acceptance-workspace.js';
import { approveSpecAndPlan, expectOk, runOf } from '../support/acceptance-flow.js';
import type { PendingGateView } from '../../src/tools/gate.js';

/**
 * A Red Scenario whose test already passes is an anomaly (passed_unexpectedly): the server asks the human.
 * A human `continue` at that Ask Human writes a durable override linked to its own GateRecord, and the
 * re-run triage then clears the Goal without asking again. The test runner is injected so the outcome is
 * deterministic; the Gate, the record and the reload are real.
 */

const SPEC = {
  acs: [
    {
      id: 'AC-1',
      given: 'two numbers',
      when: 'add is called',
      then: 'the sum is returned',
      source: ['description'],
    },
  ],
  out_of_scope: [],
};

const PLAN = {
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
              id: 'S1.1.1',
              given: 'two numbers',
              when: 'add is called',
              then: 'the sum is returned',
              tag: 'new',
              assertion: 'add(1, 2) is 3',
            },
          ],
        },
      ],
      status: 'pending',
    },
  ],
};

/** The Scenario's test already passes at Red: the anomaly the human is asked about. */
function passingRun(): TestRunResult {
  const cases: NormalizedCase[] = [
    {
      file: 'test/math.test.mjs',
      fullName: 'S1.1.1 adds two numbers',
      title: 'S1.1.1 adds two numbers',
      scenarioIds: ['S1.1.1'],
      status: 'passed',
      failure: null,
    },
  ];
  const report: TestReport = {
    counters: {
      files: 1,
      total: 1,
      passed: 1,
      failed: 0,
      skipped: 0,
      pending: 0,
      todo: 0,
      fileFailures: 0,
    },
    cases,
    droppedCases: 0,
    fileFailures: [],
    failures: [],
    droppedFailures: 0,
    blocksWave: false,
  };
  return {
    runner: { kind: 'vitest', version: '5.1.0' },
    outcome: 'passed',
    exitCode: 0,
    timedOut: false,
    report,
    runnerFailure: null,
  };
}

async function passingChecks(): Promise<ChecksResult> {
  return { outcome: 'passed', counters: { total: 1, passed: 1, failed: 0 }, checks: [] };
}

let workspace: AcceptanceWorkspace | undefined;

afterEach(async () => {
  await workspace?.cleanup();
  workspace = undefined;
});

async function recordOf(ws: AcceptanceWorkspace): Promise<ServerRecord> {
  const loaded = await loadRecord(ws.home, ACCEPTANCE_REPO_ID, ACCEPTANCE_KEY);
  if (!loaded.ok) throw new Error(loaded.error.message);
  return loaded.data;
}

describe('a Red anomaly the human continues past', () => {
  it('asks once with its reason, persists an override linked to the GateRecord, and turns green on reload', async () => {
    workspace = await createAcceptanceWorkspace({
      tests: async () => passingRun(),
      checks: passingChecks,
    });
    const ws = workspace;
    const key = ACCEPTANCE_KEY;

    const red = runOf(await approveSpecAndPlan(ws, SPEC, PLAN));
    expectOk(
      await ws.ticket.commit_prepare({
        key,
        run_id: red.id,
        goal_id: 'G1',
        phase: 'red',
        summary: 'Red G1',
      }),
    );
    expectOk(
      await ws.run.run_report({
        key,
        run_id: red.id,
        status: 0,
        summary: 'Red written.',
        result: { kind: 'red', goal: 'G1', scenario_ids: ['S1.1.1'], changed_paths: [] },
      }),
    );
    // Triage finds the Scenario's test passing: the server raises Ask Human, and its directive names the reason.
    expect(
      expectOk(await ws.ticket.state_advance({ key, report_run_id: red.id })).state,
    ).toMatchObject({
      stage: 'ask_human',
    });
    expect(expectOk(await ws.ticket.state_get({ key }))).toMatchObject({
      type: 'open_gate',
      kind: 'ask_human',
      reason: 'triage_anomaly',
    });

    // The human continues: the decision is the human's own, recorded as a GateRecord the override names.
    const gate = expectOk(
      await ws.ticket.gate_request({ key, reason: 'triage_anomaly' }),
    ) as PendingGateView;
    expectOk(await ws.ticket.gate_confirm({ key, gate_id: gate.id, decision: 'continue' }));
    const afterContinue = await recordOf(ws);
    expect(afterContinue.overrides).toEqual({
      'S1.1.1': {
        scenario_id: 'S1.1.1',
        gate_record_id: gate.id,
        effective_expectation: 'existing',
        problem: 'passed_unexpectedly',
      },
    });
    expect(afterContinue.gate_records.map((record) => record.id)).toContain(gate.id);

    // The triage re-runs with the override: no anomaly, so the Goal goes to Green without asking again.
    const green = runOf(expectOk(await ws.ticket.state_get({ key })));
    expect(green).toMatchObject({ stage: 'implement:green', persona: 'implementer' });
    expect(runOf(expectOk(await ws.ticket.state_get({ key }))).id).toBe(green.id);

    // Reload from the store: the override and the Gate link are still there, and no Ask Human is pending.
    const reloaded = await recordOf(ws);
    expect(reloaded.overrides['S1.1.1']).toMatchObject({ gate_record_id: gate.id });
    expect(reloaded.pending_triage).toBeUndefined();
    expect(reloaded.state).toMatchObject({
      stage: 'implement:green',
      cursor: { goal: 'G1', phase: 'green' },
    });
  }, 120_000);
});
