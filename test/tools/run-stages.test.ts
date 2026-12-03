import { afterEach, describe, expect, it } from 'vitest';
import type { Plan } from '../../src/engine/schemas.js';
import { buildTraceChain } from '../../src/engine/trace.js';
import { classifyTriage } from '../../src/engine/triage.js';
import type { TestRunResult } from '../../src/run/test-runner.js';
import { loadRecord } from '../../src/store/record.js';
import { observationOf, traceDocument, waveScenarios } from '../../src/tools/chain.js';
import {
  ACCEPTANCE_KEY,
  ACCEPTANCE_REPO_ID,
  createAcceptanceWorkspace,
  type AcceptanceWorkspace,
} from '../support/acceptance-workspace.js';
import { expectOk, reachRedReport } from '../support/acceptance-flow.js';

let workspace: AcceptanceWorkspace | undefined;

afterEach(async () => {
  await workspace?.cleanup();
  workspace = undefined;
});

function runnerError(kind: 'timeout' | 'missing_report', message: string): TestRunResult {
  return {
    runner: { kind: 'vitest', version: '5.1.0' },
    outcome: 'runner_error',
    exitCode: null,
    timedOut: kind === 'timeout',
    report: null,
    runnerFailure: { kind, message, truncated: false },
  };
}

describe('a tool Stage the server runs itself', () => {
  it('applies no stored report over a changed configuration and asks the human instead', async () => {
    workspace = await createAcceptanceWorkspace();
    const ws = workspace;
    const key = ACCEPTANCE_KEY;
    const redRunId = await reachRedReport(ws);

    // Configuration is frozen with the Ticket: a changed config.yml raises Ask Human before any Stage runs.
    await ws.repo.writeFile(
      '.agentflow/config.yml',
      JSON.stringify({
        checks: [{ id: 'lint', kind: 'lint', argv: [process.execPath, '-e', 'process.exit(0)'] }],
      }),
    );
    expect(await ws.ticket.state_advance({ key, report_run_id: redRunId })).toMatchObject({
      ok: false,
      error: { code: 'E_INVALID_TRANSITION' },
    });
    expect(expectOk(await ws.ticket.state_get({ key }))).toMatchObject({
      type: 'open_gate',
      kind: 'ask_human',
      reason: 'config_changed',
    });
    // The Ticket waits in Ask Human with its Red Stage saved, and the stored Red report was not applied.
    const record = await readRecordFrom(ws);
    expect(record.state).toMatchObject({ stage: 'ask_human', previous_stage: 'implement:red' });
    expect(record.state.last_report?.run_id).not.toBe(redRunId);
  }, 120_000);
});

async function readRecordFrom(ws: AcceptanceWorkspace) {
  const loaded = await loadRecord(ws.home, ACCEPTANCE_REPO_ID, ACCEPTANCE_KEY);
  if (!loaded.ok) throw new Error(loaded.error.message);
  return loaded.data;
}

/** Counts the server's own test and Check invocations, so a replay can be shown not to run them again. */
const invocations = { tests: 0, checks: 0 };

function expectedRedRun(): TestRunResult {
  const test = {
    file: 'test/math.test.mjs',
    fullName: 'S1.1.1 adds two numbers',
    title: 'S1.1.1 adds two numbers',
    scenarioIds: ['S1.1.1'],
    status: 'failed' as const,
    failure: { kind: 'assertion' as const, message: 'expected 3', truncated: false },
  };
  return {
    runner: { kind: 'vitest', version: '5.1.0' },
    outcome: 'failed',
    exitCode: 1,
    timedOut: false,
    report: {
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
      cases: [test],
      droppedCases: 0,
      fileFailures: [],
      failures: [
        {
          origin: 'case',
          file: test.file,
          fullName: test.fullName,
          scenarioIds: test.scenarioIds,
          kind: 'assertion',
          message: 'expected 3',
          truncated: false,
        },
      ],
      droppedFailures: 0,
      blocksWave: false,
    },
    runnerFailure: null,
  };
}

describe('a replayed advance', () => {
  it('returns the settled State the first call returned, runs no tool Stage again, with no tool Stage left pending', async () => {
    workspace = await createAcceptanceWorkspace({
      tests: async () => {
        invocations.tests += 1;
        return expectedRedRun();
      },
      checks: async () => {
        invocations.checks += 1;
        return { outcome: 'passed', counters: { total: 1, passed: 1, failed: 0 }, checks: [] };
      },
    });
    const ws = workspace;
    const key = ACCEPTANCE_KEY;
    const redRunId = await reachRedReport(ws);

    const first = expectOk(await ws.ticket.state_advance({ key, report_run_id: redRunId }));
    expect(first.state).toMatchObject({ stage: 'implement:green' });
    const testsAfterFirst = invocations.tests;
    expect(testsAfterFirst).toBe(1);
    const replay = expectOk(await ws.ticket.state_advance({ key, report_run_id: redRunId }));
    expect(replay).toEqual(first);
    expect(invocations.tests).toBe(testsAfterFirst);
    expect(invocations.checks).toBe(0);
  }, 120_000);
});

describe('the observation a server stage classifies', () => {
  it('maps a timeout to a wrong-reason file failure, which sends the Goal back to Red', () => {
    const observation = observationOf(runnerError('timeout', 'Test process exceeded 1000ms'));
    expect(observation).toEqual({
      tests: [],
      file_failures: [
        { file: 'test runner', kind: 'timeout', message: 'Test process exceeded 1000ms' },
      ],
    });
    const triage = classifyTriage([{ id: 'S1.1.1', goal: 'G1', expectation: 'new' }], observation);
    expect(triage).toMatchObject({ result: 'wrong_reason', goal: 'G1' });
  });

  it('maps a missing report to a setup failure, which is a wrong reason and not an expected assertion', () => {
    const observation = observationOf(runnerError('missing_report', 'Runner exited with code 1'));
    expect(observation.file_failures).toEqual([
      { file: 'test runner', kind: 'setup', message: 'Runner exited with code 1' },
    ]);
  });
});

describe('the Wave a server stage works on', () => {
  const plan: Plan = {
    goals: [
      {
        id: 'G1',
        acs: ['AC-1'],
        depends_on: [],
        parallel_group: 'a',
        files: ['src/a.mjs'],
        items: [
          {
            id: '1',
            description: 'first',
            scenarios: [
              { id: 'S1.1.1', given: 'g', when: 'w', then: 't', tag: 'new', assertion: 'a' },
            ],
          },
        ],
        status: 'pending',
      },
      {
        id: 'G2',
        acs: ['AC-2'],
        depends_on: [],
        parallel_group: 'b',
        files: ['src/b.mjs'],
        items: [
          {
            id: '1',
            description: 'second',
            scenarios: [
              { id: 'S2.1.1', given: 'g', when: 'w', then: 't', tag: 'change', assertion: 'b' },
            ],
          },
        ],
        status: 'pending',
      },
    ],
  };

  it('plans only the Scenarios of the Goals named in the Wave, with their Plan expectation', () => {
    expect(waveScenarios(plan, ['G2'])).toEqual([
      { id: 'S2.1.1', goal: 'G2', expectation: 'change' },
    ]);
  });

  it('writes a Trace document that is the same for the same chain, and clean when every Scenario passes', () => {
    const criterion = (id: string) => ({
      id,
      given: 'g',
      when: 'w',
      then: 't',
      source: ['description'],
    });
    const chain = buildTraceChain({
      spec: { acs: [criterion('AC-1'), criterion('AC-2')] },
      plan,
      observation: {
        tests: [
          { title: 'S1.1.1 first', outcome: 'passed' },
          { title: 'S2.1.1 second', outcome: 'passed' },
        ],
        file_failures: [],
      },
    });
    expect(traceDocument(chain)).toBe(traceDocument(chain));
    expect(traceDocument(chain)).toContain('blocking: false');
  });
});
