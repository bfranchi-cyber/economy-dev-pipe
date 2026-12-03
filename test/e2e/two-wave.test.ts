import { afterEach, describe, expect, it } from 'vitest';
import type { ChecksResult, TestRunResult } from '../../src/run/test-runner.js';
import type { NormalizedCase, ReportFailure, TestReport } from '../../src/run/test-report.js';
import type { State } from '../../src/engine/schemas.js';
import {
  ACCEPTANCE_KEY,
  createAcceptanceWorkspace,
  type AcceptanceWorkspace,
} from '../support/acceptance-workspace.js';
import { approveSpecAndPlan, expectOk, runOf } from '../support/acceptance-flow.js';

/**
 * A two-Wave Plan: G1 and G2 are independent (Wave 1), G3 depends on G1 (Wave 2). The test runner and the
 * Checks are injected so the order is deterministic; the git repository, commits, reports and every State
 * transition are real. The order asserted is the B6 sequence: each Wave's Reds, one triage, then each Goal's
 * Green, Checks, Refactor and Checks, and only then the next Wave's Red, and Trace after the last Wave.
 */

const SPEC = {
  acs: ['AC-1', 'AC-2', 'AC-3'].map((id) => ({
    id,
    given: 'a condition',
    when: 'the action runs',
    then: 'the outcome holds',
    source: ['description'],
  })),
  out_of_scope: [],
};

function goal(id: string, ac: string, dependsOn: string[], file: string) {
  const number = id.slice(1);
  return {
    id,
    acs: [ac],
    depends_on: dependsOn,
    parallel_group: `group-${id.toLowerCase()}`,
    files: [file],
    items: [
      {
        id: '1',
        description: `${id} behaves`,
        scenarios: [
          {
            id: `S${number}.1.1`,
            given: 'a condition',
            when: 'the action runs',
            then: 'the outcome holds',
            tag: 'new',
            assertion: 'the outcome holds',
          },
        ],
      },
    ],
    status: 'pending',
  };
}

const PLAN = {
  goals: [
    goal('G1', 'AC-1', [], 'src/a.mjs'),
    goal('G2', 'AC-2', [], 'src/b.mjs'),
    goal('G3', 'AC-3', ['G1'], 'src/c.mjs'),
  ],
};

/** Scenarios whose assertions pass, as the Persona's Green made them: the injected runner reads this. */
const passing = new Set<string>();
const calls = { tests: 0, checks: 0 };

function caseOf(id: string): NormalizedCase {
  const failed = !passing.has(id);
  return {
    file: 'test/waves.test.mjs',
    fullName: `${id} holds`,
    title: `${id} holds`,
    scenarioIds: [id],
    status: failed ? 'failed' : 'passed',
    failure: failed
      ? { kind: 'assertion', message: `expected ${id} to hold`, truncated: false }
      : null,
  };
}

/** The injected test run: every planned Scenario's test, passing or failing by the Green made so far. */
async function injectedTests(): Promise<TestRunResult> {
  calls.tests += 1;
  const ids = ['S1.1.1', 'S2.1.1', 'S3.1.1'];
  const cases = ids.map(caseOf);
  const failures: ReportFailure[] = cases.flatMap((test) =>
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
  );
  const report: TestReport = {
    counters: {
      files: 1,
      total: cases.length,
      passed: cases.length - failures.length,
      failed: failures.length,
      skipped: 0,
      pending: 0,
      todo: 0,
      fileFailures: 0,
    },
    cases,
    droppedCases: 0,
    fileFailures: [],
    failures,
    droppedFailures: 0,
    blocksWave: false,
  };
  return {
    runner: { kind: 'vitest', version: '5.1.0' },
    outcome: failures.length === 0 ? 'passed' : 'failed',
    exitCode: failures.length === 0 ? 0 : 1,
    timedOut: false,
    report,
    runnerFailure: null,
  };
}

async function injectedChecks(): Promise<ChecksResult> {
  calls.checks += 1;
  return { outcome: 'passed', counters: { total: 1, passed: 1, failed: 0 }, checks: [] };
}

let workspace: AcceptanceWorkspace | undefined;

afterEach(async () => {
  await workspace?.cleanup();
  workspace = undefined;
  passing.clear();
  calls.tests = 0;
  calls.checks = 0;
});

/**
 * One Run to completion: its files are written, its commit is prepared, it reports status 0, and the
 * Conductor advances on the stored report. Returns the State the advance settled to.
 */
async function finish(
  ws: AcceptanceWorkspace,
  run: { id: string },
  phase: 'red' | 'green' | 'refactor',
  goalId: string,
  scenarioIds: string[],
  writes: Record<string, string> = {},
): Promise<State> {
  for (const [path, content] of Object.entries(writes)) await ws.repo.writeFile(path, content);
  expectOk(
    await ws.ticket.commit_prepare({
      key: ACCEPTANCE_KEY,
      run_id: run.id,
      goal_id: goalId,
      phase,
      summary: `${phase} ${goalId}`,
    }),
  );
  expectOk(
    await ws.run.run_report({
      key: ACCEPTANCE_KEY,
      run_id: run.id,
      status: 0,
      summary: `${phase} ${goalId} done`,
      result: {
        kind: phase,
        goal: goalId,
        scenario_ids: scenarioIds,
        changed_paths: Object.keys(writes),
      },
    }),
  );
  return expectOk(await ws.ticket.state_advance({ key: ACCEPTANCE_KEY, report_run_id: run.id }))
    .state;
}

/** The Run the Ticket's current directive issues. */
async function currentRun(
  ws: AcceptanceWorkspace,
): Promise<{ id: string; stage: string; persona: string }> {
  return runOf(expectOk(await ws.ticket.state_get({ key: ACCEPTANCE_KEY })));
}

describe('a two-Wave Plan', () => {
  it('runs Wave 1 Red, one triage, each Goal Green, Checks, Refactor, Checks, then Wave 2, then Trace', async () => {
    workspace = await createAcceptanceWorkspace({ tests: injectedTests, checks: injectedChecks });
    const ws = workspace;

    const firstRed = runOf(await approveSpecAndPlan(ws, SPEC, PLAN));
    expect(firstRed).toMatchObject({ stage: 'implement:red', persona: 'implementer' });

    // Wave 1 Red: G1 then G2. The second Red advance settles the one triage, and routes G1 to Green.
    let state = await finish(ws, firstRed, 'red', 'G1', ['S1.1.1']);
    expect(state).toMatchObject({
      stage: 'implement:red',
      cursor: { goal: 'G2', phase: 'red', wave: 1 },
    });
    state = await finish(ws, await currentRun(ws), 'red', 'G2', ['S2.1.1']);
    expect(state).toMatchObject({
      stage: 'implement:green',
      cursor: { goal: 'G1', phase: 'green', wave: 1 },
    });
    expect(calls.tests).toBe(1);

    // G1: Green, Checks, Refactor, Checks; then G2 Green.
    passing.add('S1.1.1');
    state = await finish(ws, await currentRun(ws), 'green', 'G1', ['S1.1.1'], {
      'src/a.mjs': 'export const a = 1;\n',
    });
    expect(state).toMatchObject({
      stage: 'implement:refactor',
      cursor: { goal: 'G1', phase: 'refactor', wave: 1 },
    });
    state = await finish(ws, await currentRun(ws), 'refactor', 'G1', []);
    expect(state).toMatchObject({
      stage: 'implement:green',
      cursor: { goal: 'G2', phase: 'green', wave: 1 },
    });

    // G2: Green, Checks, Refactor, Checks; the Wave's last Goal then sends Wave 2 to Red.
    passing.add('S2.1.1');
    state = await finish(ws, await currentRun(ws), 'green', 'G2', ['S2.1.1'], {
      'src/b.mjs': 'export const b = 2;\n',
    });
    expect(state).toMatchObject({
      stage: 'implement:refactor',
      cursor: { goal: 'G2', phase: 'refactor', wave: 1 },
    });
    state = await finish(ws, await currentRun(ws), 'refactor', 'G2', []);
    expect(state).toMatchObject({
      stage: 'implement:red',
      cursor: { goal: 'G3', phase: 'red', wave: 2 },
    });
    expect(calls.checks).toBe(4);

    // Wave 2: G3 Red, one triage for the Wave, G3 Green, Checks, Refactor, Checks, then Trace (validate next).
    state = await finish(ws, await currentRun(ws), 'red', 'G3', ['S3.1.1']);
    expect(state).toMatchObject({
      stage: 'implement:green',
      cursor: { goal: 'G3', phase: 'green', wave: 2 },
    });
    expect(calls.tests).toBe(2);
    passing.add('S3.1.1');
    await finish(ws, await currentRun(ws), 'green', 'G3', ['S3.1.1'], {
      'src/c.mjs': 'export const c = 3;\n',
    });
    state = await finish(ws, await currentRun(ws), 'refactor', 'G3', []);
    expect(state).toMatchObject({ stage: 'validate' });
    expect(calls.tests).toBe(3);
    expect(calls.checks).toBe(6);
  }, 120_000);
});
