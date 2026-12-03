import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChecksResult, TestRunResult } from '../../src/run/test-runner.js';
import type { NormalizedCase, ReportFailure, TestReport } from '../../src/run/test-report.js';
import type { ServerRecord, State } from '../../src/engine/schemas.js';
import { loadRecord } from '../../src/store/record.js';
import {
  ACCEPTANCE_KEY,
  ACCEPTANCE_REPO_ID,
  createAcceptanceWorkspace,
  type AcceptanceWorkspace,
} from '../support/acceptance-workspace.js';
import { approveSpecAndPlan, expectOk, runOf } from '../support/acceptance-flow.js';

/**
 * Two Waves: G1 and G2 in Wave 1, G3 in Wave 2 (it depends on G1). The Trace after the last Wave finds G1's
 * Scenario regressed, so the Trace gap names G1 in the earlier Wave: G1 goes back to Green in Wave 1, and the
 * repair runs its own Checks and Refactor and then the Trace again. G2 and G3 keep their progress, so no Red
 * runs again. The test runner is injected; the Gate, commits, reports and every State transition are real.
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

/** Scenarios whose assertions pass, as Green made them, and the Trace regression that makes G1 fail. */
const passing = new Set<string>();
let regressG1 = false;
const calls = { tests: 0, checks: 0 };

function caseOf(id: string): NormalizedCase {
  const failed = !passing.has(id) || (id === 'S1.1.1' && regressG1);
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

async function injectedTests(): Promise<TestRunResult> {
  calls.tests += 1;
  const cases = ['S1.1.1', 'S2.1.1', 'S3.1.1'].map(caseOf);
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
  regressG1 = false;
  calls.tests = 0;
  calls.checks = 0;
});

/** One Run to completion: files written, commit prepared, status 0 reported, and the Conductor advances. */
async function finish(
  ws: AcceptanceWorkspace,
  runId: string,
  phase: 'red' | 'green' | 'refactor',
  goalId: string,
  scenarioIds: string[],
  writes: Record<string, string> = {},
): Promise<State> {
  for (const [path, content] of Object.entries(writes)) await ws.repo.writeFile(path, content);
  expectOk(
    await ws.ticket.commit_prepare({
      key: ACCEPTANCE_KEY,
      run_id: runId,
      goal_id: goalId,
      phase,
      summary: `${phase} ${goalId}`,
    }),
  );
  expectOk(
    await ws.run.run_report({
      key: ACCEPTANCE_KEY,
      run_id: runId,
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
  return expectOk(await ws.ticket.state_advance({ key: ACCEPTANCE_KEY, report_run_id: runId }))
    .state;
}

async function currentRun(ws: AcceptanceWorkspace): Promise<string> {
  return runOf(expectOk(await ws.ticket.state_get({ key: ACCEPTANCE_KEY }))).id;
}

async function recordOf(ws: AcceptanceWorkspace): Promise<ServerRecord> {
  const loaded = await loadRecord(ws.home, ACCEPTANCE_REPO_ID, ACCEPTANCE_KEY);
  if (!loaded.ok) throw new Error(loaded.error.message);
  return loaded.data;
}

describe('a Trace gap that names a Goal of an earlier Wave', () => {
  it('returns that Goal to Green in its own Wave, keeps later Waves done, and validates after the repair', async () => {
    workspace = await createAcceptanceWorkspace({ tests: injectedTests, checks: injectedChecks });
    const ws = workspace;

    const firstRed = runOf(await approveSpecAndPlan(ws, SPEC, PLAN));
    await finish(ws, firstRed.id, 'red', 'G1', ['S1.1.1']);
    let state = await finish(ws, await currentRun(ws), 'red', 'G2', ['S2.1.1']);
    expect(state).toMatchObject({ stage: 'implement:green', cursor: { goal: 'G1', wave: 1 } });

    passing.add('S1.1.1');
    await finish(ws, await currentRun(ws), 'green', 'G1', ['S1.1.1'], {
      'src/a.mjs': 'export const a = 1;\n',
    });
    await finish(ws, await currentRun(ws), 'refactor', 'G1', []);
    passing.add('S2.1.1');
    await finish(ws, await currentRun(ws), 'green', 'G2', ['S2.1.1'], {
      'src/b.mjs': 'export const b = 2;\n',
    });
    state = await finish(ws, await currentRun(ws), 'refactor', 'G2', []);
    expect(state).toMatchObject({ stage: 'implement:red', cursor: { goal: 'G3', wave: 2 } });

    await finish(ws, await currentRun(ws), 'red', 'G3', ['S3.1.1']);
    passing.add('S3.1.1');
    await finish(ws, await currentRun(ws), 'green', 'G3', ['S3.1.1'], {
      'src/c.mjs': 'export const c = 3;\n',
    });
    regressG1 = true;
    state = await finish(ws, await currentRun(ws), 'refactor', 'G3', []);

    // The Trace names G1, which sits in Wave 1: G1 goes back to Green there, G2 and G3 keep their progress.
    expect(state).toMatchObject({
      stage: 'implement:green',
      cursor: { goal: 'G1', phase: 'green', wave: 1 },
    });
    const gapRecord = await recordOf(ws);
    expect(gapRecord.state.cursor?.goals).toEqual({ G1: 'in_progress', G2: 'done', G3: 'done' });
    expect(gapRecord.state.counters?.goal.G1?.validation_rounds).toBe(1);
    const gapTrace = await readFile(
      join(ws.repo.root, '.agentflow', 'tickets', ACCEPTANCE_KEY, 'trace.yml'),
      'utf8',
    );
    expect(gapTrace).toContain('blocking: true');
    const testCallsAtGap = calls.tests;

    // The repair: G1's Scenario passes again, then Green, Checks, Refactor, Checks, and the Trace validates.
    regressG1 = false;
    state = await finish(ws, await currentRun(ws), 'green', 'G1', ['S1.1.1'], {
      'src/a.mjs': 'export const a = 2;\n',
    });
    expect(state).toMatchObject({
      stage: 'implement:refactor',
      cursor: { goal: 'G1', phase: 'refactor', wave: 1 },
    });
    state = await finish(ws, await currentRun(ws), 'refactor', 'G1', []);
    expect(state).toMatchObject({ stage: 'validate' });
    expect(calls.tests).toBe(testCallsAtGap + 1);
    expect(
      await readFile(
        join(ws.repo.root, '.agentflow', 'tickets', ACCEPTANCE_KEY, 'trace.yml'),
        'utf8',
      ),
    ).toContain('blocking: false');
  }, 120_000);
});
