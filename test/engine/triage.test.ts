import { describe, expect, it } from 'vitest';
import {
  classifyTriage,
  scenarioIdOf,
  type FailureKind,
  type PlannedScenario,
  type TestObservation,
  type TestOutcome,
  type TestRunObservation,
} from '../../src/engine/triage.js';

const plan: PlannedScenario[] = [
  { id: 'S1.1.1', goal: 'G1', expectation: 'new' },
  { id: 'S1.1.2', goal: 'G1', expectation: 'change' },
  { id: 'S2.1.1', goal: 'G2', expectation: 'existing' },
];

const assertionFailure = (title: string): TestObservation => ({
  title,
  outcome: 'failed',
  failure_kind: 'assertion',
});
const passing = (title: string): TestObservation => ({ title, outcome: 'passed' });
const runOf = (
  tests: TestObservation[],
  file_failures: TestRunObservation['file_failures'] = [],
) => ({
  tests,
  file_failures,
});

describe('Red Wave triage', () => {
  it('clears a Wave whose new and changed Scenario tests fail on assertions', () => {
    const result = classifyTriage(
      plan,
      runOf([
        assertionFailure('S1.1.1 rejects an empty Ticket'),
        assertionFailure('S1.1.2 keeps the old Ticket key'),
        passing('S2.1.1 still lists Tickets'),
      ]),
    );

    expect(result).toMatchObject({ result: 'none', goal: 'G1', findings: [] });
    expect(result.goals).toEqual([
      { goal: 'G1', verdict: 'none' },
      { goal: 'G2', verdict: 'none' },
    ]);
  });

  it.each<FailureKind>(['import_or_compile', 'setup', 'timeout', 'runtime_error'])(
    'classifies a %s failure of a Scenario test as wrong reason and routes its Goal to Red',
    (kind) => {
      const result = classifyTriage(
        plan,
        runOf([
          { title: 'S1.1.1 rejects an empty Ticket', outcome: 'failed', failure_kind: kind },
          assertionFailure('S1.1.2 keeps the old Ticket key'),
          passing('S2.1.1 still lists Tickets'),
        ]),
      );

      expect(result).toMatchObject({ result: 'wrong_reason', goal: 'G1' });
      expect(result.findings).toEqual([
        { scenario_id: 'S1.1.1', goal: 'G1', problem: 'wrong_reason' },
      ]);
    },
  );

  it.each<TestOutcome>(['skipped', 'pending', 'todo'])(
    'reports a new or changed Scenario test that is %s as an anomaly, not as a clean failure',
    (outcome) => {
      const result = classifyTriage(
        plan,
        runOf([
          { title: 'S1.1.1 rejects an empty Ticket', outcome },
          assertionFailure('S1.1.2 keeps the old Ticket key'),
          passing('S2.1.1 lists Tickets'),
        ]),
      );

      expect(result).toMatchObject({ result: 'other_anomaly', goal: 'G1' });
      expect(result.findings).toEqual([{ scenario_id: 'S1.1.1', goal: 'G1', problem: 'not_run' }]);
    },
  );

  it('reports a missing new or changed Scenario test as an anomaly', () => {
    const result = classifyTriage(
      plan,
      runOf([assertionFailure('S1.1.1 rejects an empty Ticket'), passing('S2.1.1 lists Tickets')]),
    );

    expect(result).toMatchObject({ result: 'other_anomaly', goal: 'G1' });
    expect(result.findings).toEqual([
      { scenario_id: 'S1.1.2', goal: 'G1', problem: 'missing_test' },
    ]);
  });

  it('reports a new or changed Scenario test that passes unexpectedly as an anomaly', () => {
    const result = classifyTriage(
      plan,
      runOf([
        passing('S1.1.1 rejects an empty Ticket'),
        assertionFailure('S1.1.2 keeps the old Ticket key'),
        passing('S2.1.1 lists Tickets'),
      ]),
    );

    expect(result).toMatchObject({ result: 'other_anomaly', goal: 'G1' });
    expect(result.findings).toEqual([
      { scenario_id: 'S1.1.1', goal: 'G1', problem: 'passed_unexpectedly' },
    ]);
  });

  it.each<FailureKind>(['assertion', 'import_or_compile'])(
    'reports an existing Scenario test that fails on %s as an anomaly for its Goal',
    (kind) => {
      const result = classifyTriage(
        plan,
        runOf([
          assertionFailure('S1.1.1 rejects an empty Ticket'),
          assertionFailure('S1.1.2 keeps the old Ticket key'),
          { title: 'S2.1.1 lists Tickets', outcome: 'failed', failure_kind: kind },
        ]),
      );

      expect(result).toMatchObject({ result: 'other_anomaly', goal: 'G2' });
      expect(result.goals).toEqual([
        { goal: 'G1', verdict: 'none' },
        { goal: 'G2', verdict: 'other_anomaly' },
      ]);
      expect(result.findings).toEqual([
        { scenario_id: 'S2.1.1', goal: 'G2', problem: 'existing_failed' },
      ]);
    },
  );

  it('fails closed on a file-level timeout by treating every Goal as wrong reason', () => {
    const result = classifyTriage(plan, runOf([], [{ file: 'test/a.test.ts', kind: 'timeout' }]));

    expect(result).toMatchObject({ result: 'wrong_reason', goal: 'G1' });
    expect(result.goals).toEqual([
      { goal: 'G1', verdict: 'wrong_reason' },
      { goal: 'G2', verdict: 'wrong_reason' },
    ]);
    expect(result.findings).toEqual([
      { goal: 'G1', problem: 'file_wrong_reason' },
      { goal: 'G2', problem: 'file_wrong_reason' },
    ]);
  });

  it('fails closed on a file-level assertion failure as an anomaly for every Goal', () => {
    const result = classifyTriage(plan, runOf([], [{ file: 'test/a.test.ts', kind: 'assertion' }]));

    expect(result).toMatchObject({ result: 'other_anomaly', goal: 'G1' });
    expect(result.goals.map((goal) => goal.verdict)).toEqual(['other_anomaly', 'other_anomaly']);
  });

  it('lets an anomaly outrank a wrong-reason failure and routes to the anomalous Goal', () => {
    const result = classifyTriage(
      plan,
      runOf([
        { title: 'S1.1.1 rejects an empty Ticket', outcome: 'failed', failure_kind: 'setup' },
        assertionFailure('S1.1.2 keeps the old Ticket key'),
        assertionFailure('S2.1.1 lists Tickets'),
      ]),
    );

    expect(result).toMatchObject({ result: 'other_anomaly', goal: 'G2' });
    expect(result.goals).toEqual([
      { goal: 'G1', verdict: 'wrong_reason' },
      { goal: 'G2', verdict: 'other_anomaly' },
    ]);
  });

  it('matches a Scenario ID only at the start of a title and only before whitespace', () => {
    expect(scenarioIdOf('S1.1.1 rejects an empty Ticket')).toBe('S1.1.1');
    expect(scenarioIdOf('S1.1.10 keeps the order')).toBe('S1.1.10');
    expect(scenarioIdOf('S1.1.1')).toBeUndefined();
    expect(scenarioIdOf('S1.1.1rejects an empty Ticket')).toBeUndefined();
    expect(scenarioIdOf('Note S1.1.1 rejects an empty Ticket')).toBeUndefined();

    const result = classifyTriage(
      plan,
      runOf([
        passing('Note S1.1.1 rejects an empty Ticket'),
        assertionFailure('S1.1.2 keeps the old Ticket key'),
        passing('S2.1.1 lists Tickets'),
      ]),
    );
    expect(result.findings).toEqual([
      { scenario_id: 'S1.1.1', goal: 'G1', problem: 'missing_test' },
    ]);
  });

  it('carries the routed wrong-reason Failure: the test name, its file and its normalized message', () => {
    const result = classifyTriage(
      plan,
      runOf([
        {
          title: 'S1.1.1 rejects an empty Ticket',
          outcome: 'failed',
          failure_kind: 'import_or_compile',
          file: 'test/ticket.test.ts',
          message: 'Cannot find module ./ticket',
        },
        assertionFailure('S1.1.2 keeps the old Ticket key'),
        passing('S2.1.1 lists Tickets'),
      ]),
    );

    expect(result.failure).toEqual({
      id: 'S1.1.1 rejects an empty Ticket',
      file_path: 'test/ticket.test.ts',
      message: 'Cannot find module ./ticket',
    });
  });

  it('carries the file-level wrong-reason Failure for the routed Goal', () => {
    const result = classifyTriage(
      plan,
      runOf([], [{ file: 'test/a.test.ts', kind: 'setup', message: 'hook failed' }]),
    );

    expect(result.failure).toEqual({ file_path: 'test/a.test.ts', message: 'hook failed' });
  });

  it('carries no Failure when the Wave is clear', () => {
    const result = classifyTriage(
      plan,
      runOf([
        assertionFailure('S1.1.1 rejects an empty Ticket'),
        assertionFailure('S1.1.2 keeps the old Ticket key'),
        passing('S2.1.1 lists Tickets'),
      ]),
    );

    expect(result.failure).toBeUndefined();
  });

  it('refuses an empty plan of Scenarios', () => {
    expect(() => classifyTriage([], runOf([]))).toThrow(/Scenario/);
  });

  it('bounds the payload to 2000 characters and carries no failure messages', () => {
    const large: PlannedScenario[] = Array.from({ length: 200 }, (_, index) => ({
      id: `S1.1.${index + 1}`,
      goal: 'G1',
      expectation: 'new' as const,
    }));
    const result = classifyTriage(large, runOf([]));

    expect(result.result).toBe('other_anomaly');
    expect(result.payload.length).toBeLessThanOrEqual(2000);
    expect(result.payload).toContain('missing_test');
    expect(result.payload).not.toMatch(/rejects|Error|stack/i);
  });
});
