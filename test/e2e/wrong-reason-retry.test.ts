import { afterEach, describe, expect, it } from 'vitest';
import type { TestRunResult } from '../../src/run/test-runner.js';
import type { NormalizedCase, TestReport } from '../../src/run/test-report.js';
import { loadRecord } from '../../src/store/record.js';
import {
  ACCEPTANCE_KEY,
  ACCEPTANCE_REPO_ID,
  createAcceptanceWorkspace,
  type AcceptanceWorkspace,
} from '../support/acceptance-workspace.js';
import { approveSpecAndPlan, expectOk, runOf } from '../support/acceptance-flow.js';
import type { ServerRecord } from '../../src/engine/schemas.js';

/**
 * A Red Scenario that fails to import is a wrong-reason failure, not an expected assertion: the Goal goes
 * back to Red with the failure as its payload. The same failure again, from the same Phase, is counted, and at
 * the checkpoint the human is asked. A different failure resets the count. The runner is injected.
 */

const SPEC = {
  acs: [
    {
      id: 'AC-1',
      given: 'a value',
      when: 'add runs',
      then: 'it is returned',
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
              given: 'a value',
              when: 'add runs',
              then: 'it is returned',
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

/** The message of the import failure the injected runner reports for the Scenario's test file. */
let failureMessage = 'Cannot find module ../src/math.mjs';

async function importFailure(): Promise<TestRunResult> {
  const cases: NormalizedCase[] = [
    {
      file: 'test/math.test.mjs',
      fullName: 'S1.1.1 adds two numbers',
      title: 'S1.1.1 adds two numbers',
      scenarioIds: ['S1.1.1'],
      status: 'failed',
      failure: { kind: 'import_or_compile', message: failureMessage, truncated: false },
    },
  ];
  const report: TestReport = {
    counters: {
      files: 1,
      total: 1,
      passed: 0,
      failed: 1,
      skipped: 0,
      pending: 0,
      todo: 0,
      fileFailures: 0,
    },
    cases,
    droppedCases: 0,
    fileFailures: [],
    failures: [
      {
        origin: 'case',
        file: 'test/math.test.mjs',
        fullName: 'S1.1.1 adds two numbers',
        scenarioIds: ['S1.1.1'],
        kind: 'import_or_compile',
        message: failureMessage,
        truncated: false,
      },
    ],
    droppedFailures: 0,
    blocksWave: false,
  };
  return {
    runner: { kind: 'vitest', version: '5.1.0' },
    outcome: 'failed',
    exitCode: 1,
    timedOut: false,
    report,
    runnerFailure: null,
  };
}

let workspace: AcceptanceWorkspace | undefined;

afterEach(async () => {
  await workspace?.cleanup();
  workspace = undefined;
  failureMessage = 'Cannot find module ../src/math.mjs';
});

async function recordOf(ws: AcceptanceWorkspace): Promise<ServerRecord> {
  const loaded = await loadRecord(ws.home, ACCEPTANCE_REPO_ID, ACCEPTANCE_KEY);
  if (!loaded.ok) throw new Error(loaded.error.message);
  return loaded.data;
}

/** One Red round: the Persona commits nothing new and reports status 0, and the Conductor advances. */
async function redRound(ws: AcceptanceWorkspace, runId: string) {
  expectOk(
    await ws.ticket.commit_prepare({
      key: ACCEPTANCE_KEY,
      run_id: runId,
      goal_id: 'G1',
      phase: 'red',
      summary: 'Red',
    }),
  );
  expectOk(
    await ws.run.run_report({
      key: ACCEPTANCE_KEY,
      run_id: runId,
      status: 0,
      summary: 'Red written.',
      result: { kind: 'red', goal: 'G1', scenario_ids: ['S1.1.1'], changed_paths: [] },
    }),
  );
  return expectOk(await ws.ticket.state_advance({ key: ACCEPTANCE_KEY, report_run_id: runId }));
}

describe('a wrong-reason Red failure', () => {
  it('goes back to Red with its payload, counts the repeat, asks at the checkpoint, and resets on a new failure', async () => {
    workspace = await createAcceptanceWorkspace({
      tests: importFailure,
      checks: async () => ({
        outcome: 'passed',
        counters: { total: 0, passed: 0, failed: 0 },
        checks: [],
      }),
    });
    const ws = workspace;

    let red = runOf(await approveSpecAndPlan(ws, SPEC, PLAN));
    // First wrong reason: back to Red for G1, and the next bundle carries the failure as its payload.
    let advanced = await redRound(ws, red.id);
    expect(advanced.state).toMatchObject({
      stage: 'implement:red',
      cursor: { goal: 'G1', phase: 'red' },
    });
    red = runOf(expectOk(await ws.ticket.state_get({ key: ACCEPTANCE_KEY })));
    const bundle = JSON.stringify(
      expectOk(await ws.run.bundle_get({ key: ACCEPTANCE_KEY, run_id: red.id })),
    );
    expect(bundle).toContain('Cannot find module');

    // A different failure resets the count: round 2 has a new message, so nothing is repeated yet.
    failureMessage = 'Unexpected token in src/math.mjs';
    advanced = await redRound(ws, red.id);
    expect(advanced.state).toMatchObject({ stage: 'implement:red' });
    let after = await recordOf(ws);
    expect(after.state.counters?.phase.G1?.red?.same_failure_runs).toBe(0);

    // The same failure three more times: each repeat is counted, and the fifth run reaches the checkpoint.
    red = runOf(expectOk(await ws.ticket.state_get({ key: ACCEPTANCE_KEY })));
    for (const expectedRepeats of [1, 2]) {
      advanced = await redRound(ws, red.id);
      expect(advanced.state).toMatchObject({ stage: 'implement:red' });
      after = await recordOf(ws);
      expect(after.state.counters?.phase.G1?.red?.same_failure_runs).toBe(expectedRepeats);
      red = runOf(expectOk(await ws.ticket.state_get({ key: ACCEPTANCE_KEY })));
    }
    advanced = await redRound(ws, red.id);
    expect(advanced.state).toMatchObject({ stage: 'ask_human' });
    expect(expectOk(await ws.ticket.state_get({ key: ACCEPTANCE_KEY }))).toMatchObject({
      type: 'open_gate',
      kind: 'ask_human',
      reason: 'loop_checkpoint',
    });
    after = await recordOf(ws);
    expect(after.state.counters?.phase.G1?.red?.same_failure_runs).toBe(3);
  }, 120_000);
});
