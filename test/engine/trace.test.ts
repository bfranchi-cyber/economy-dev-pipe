import { describe, expect, it } from 'vitest';
import { buildTraceChain } from '../../src/engine/trace.js';
import type { ChecklistItem, Goal, Spec } from '../../src/engine/schemas.js';
import type { TestObservation, TestOutcome, TestRunObservation } from '../../src/engine/triage.js';

type Scenario = ChecklistItem['scenarios'][number];
type Criterion = Spec['acs'][number];

const scenario = (id: string): Scenario => ({
  id,
  tag: 'new',
  given: 'a Ticket exists',
  when: 'the command runs',
  then: 'the result is shown',
  assertion: 'the result matches',
});
const item = (id: string, scenarioIds: string[]): ChecklistItem => ({
  id,
  description: `Item ${id}`,
  scenarios: scenarioIds.map(scenario),
});
const goal = (id: string, acs: string[], items: ChecklistItem[]): Goal => ({
  id,
  acs,
  depends_on: [],
  parallel_group: 'p1',
  files: [],
  items,
  status: 'pending',
});
const criterion = (id: string): Criterion => ({
  id,
  given: 'a Ticket exists',
  when: 'the command runs',
  then: 'the result is shown',
  source: ['description'],
});

const spec = { acs: [criterion('AC-1'), criterion('AC-2')], out_of_scope: [] };
const plan = {
  goals: [
    goal('G1', ['AC-1'], [item('1', ['S1.1.1', 'S1.1.2']), item('2', ['S1.2.1'])]),
    goal('G2', ['AC-2'], [item('1', ['S2.1.1'])]),
  ],
};

const passed = (title: string): TestObservation => ({ title, outcome: 'passed' });
const everyPassing = (): TestObservation[] => [
  passed('S1.1.1 creates a Ticket'),
  passed('S1.1.2 keeps the key'),
  passed('S1.2.1 lists Tickets'),
  passed('S2.1.1 closes a Ticket'),
];
const observed = (
  tests: TestObservation[],
  file_failures: TestRunObservation['file_failures'] = [],
): TestRunObservation => ({ tests, file_failures });

describe('blocking full-chain trace (AC -> Goal -> Item -> Scenario -> test -> result)', () => {
  it('covers every acceptance criterion and lists rows in spec, Goal, Item and Scenario order', () => {
    const chain = buildTraceChain({ spec, plan, observation: observed(everyPassing()) });

    expect(chain).toMatchObject({ blocking: false, gaps: [], goals: [] });
    expect(chain.rows).toEqual([
      {
        ac: 'AC-1',
        goal: 'G1',
        item: '1',
        scenario_id: 'S1.1.1',
        status: 'covered',
        titles: ['S1.1.1 creates a Ticket'],
      },
      {
        ac: 'AC-1',
        goal: 'G1',
        item: '1',
        scenario_id: 'S1.1.2',
        status: 'covered',
        titles: ['S1.1.2 keeps the key'],
      },
      {
        ac: 'AC-1',
        goal: 'G1',
        item: '2',
        scenario_id: 'S1.2.1',
        status: 'covered',
        titles: ['S1.2.1 lists Tickets'],
      },
      {
        ac: 'AC-2',
        goal: 'G2',
        item: '1',
        scenario_id: 'S2.1.1',
        status: 'covered',
        titles: ['S2.1.1 closes a Ticket'],
      },
    ]);
  });

  it('produces an identical chain for identical input', () => {
    const observation = observed(everyPassing());
    expect(buildTraceChain({ spec, plan, observation })).toEqual(
      buildTraceChain({ spec, plan, observation }),
    );
  });

  it('reports an acceptance criterion that no Goal covers as an uncovered gap', () => {
    const extended = { acs: [...spec.acs, criterion('AC-3')], out_of_scope: [] };
    const chain = buildTraceChain({ spec: extended, plan, observation: observed(everyPassing()) });

    expect(chain).toMatchObject({ blocking: true, goals: [] });
    expect(chain.gaps).toEqual([{ kind: 'ac_uncovered', ac: 'AC-3', goals: [] }]);
  });

  it('reports a Goal that names an acceptance criterion the spec does not declare', () => {
    const undeclared = {
      goals: [...plan.goals.slice(0, 1), goal('G2', ['AC-2', 'AC-9'], [item('1', ['S2.1.1'])])],
    };
    const chain = buildTraceChain({
      spec,
      plan: undeclared,
      observation: observed(everyPassing()),
    });

    expect(chain.gaps).toEqual([{ kind: 'unknown_ac', goal: 'G2', ac: 'AC-9', goals: ['G2'] }]);
    expect(chain.goals).toEqual(['G2']);
  });

  it('reports a Checklist Item with no Scenario, and a Goal with no Scenario at all', () => {
    const empty = { goals: [...plan.goals.slice(0, 1), goal('G2', ['AC-2'], [item('1', [])])] };
    const withoutG2Test = everyPassing().filter((test) => !test.title.startsWith('S2.1.1'));
    const chain = buildTraceChain({ spec, plan: empty, observation: observed(withoutG2Test) });

    expect(chain.gaps).toEqual([
      { kind: 'item_without_scenarios', goal: 'G2', item: '1', goals: ['G2'] },
      { kind: 'goal_without_scenarios', goal: 'G2', goals: ['G2'] },
    ]);
  });

  it('reports a Goal that has no Checklist Items as a Goal without Scenarios', () => {
    const noItems = { goals: [...plan.goals.slice(0, 1), goal('G2', ['AC-2'], [])] };
    const withoutG2Test = everyPassing().filter((test) => !test.title.startsWith('S2.1.1'));
    const chain = buildTraceChain({ spec, plan: noItems, observation: observed(withoutG2Test) });

    expect(chain.gaps).toEqual([{ kind: 'goal_without_scenarios', goal: 'G2', goals: ['G2'] }]);
  });

  it('reports a planned Scenario with no test as a missing gap for its Goal and Item', () => {
    const tests = everyPassing().filter((test) => !test.title.startsWith('S1.2.1'));
    const chain = buildTraceChain({ spec, plan, observation: observed(tests) });

    expect(chain.gaps).toEqual([
      {
        kind: 'scenario_missing_test',
        goal: 'G1',
        item: '2',
        scenario_id: 'S1.2.1',
        goals: ['G1'],
      },
    ]);
    expect(chain.rows.find((row) => row.scenario_id === 'S1.2.1')).toMatchObject({
      status: 'missing',
      titles: [],
    });
  });

  it.each<TestOutcome>(['failed', 'skipped', 'pending', 'todo'])(
    'reports a planned Scenario whose test is %s as a non-passing gap',
    (outcome) => {
      const tests = everyPassing().map((test) =>
        test.title.startsWith('S2.1.1') ? { title: test.title, outcome } : test,
      );
      const chain = buildTraceChain({ spec, plan, observation: observed(tests) });

      expect(chain.gaps).toEqual([
        {
          kind: 'scenario_non_passing',
          goal: 'G2',
          item: '1',
          scenario_id: 'S2.1.1',
          goals: ['G2'],
        },
      ]);
    },
  );

  it('reports a test whose Scenario ID the plan does not declare as an unknown gap for every Goal', () => {
    const chain = buildTraceChain({
      spec,
      plan,
      observation: observed([...everyPassing(), passed('S9.9.9 orphan Scenario')]),
    });

    expect(chain.gaps).toEqual([
      { kind: 'unknown_test', scenario_id: 'S9.9.9', goals: ['G1', 'G2'] },
    ]);
    expect(chain).toMatchObject({ blocking: true, goals: ['G1', 'G2'] });
  });

  it('blocks every Goal on a file-level failure, because no Scenario can be attributed', () => {
    const chain = buildTraceChain({
      spec,
      plan,
      observation: observed(everyPassing(), [
        { file: 'test/a.test.ts', kind: 'import_or_compile' },
      ]),
    });

    expect(chain).toMatchObject({ blocking: true, goals: ['G1', 'G2'] });
    expect(chain.gaps).toEqual([
      { kind: 'file_failure', file: 'test/a.test.ts', goals: ['G1', 'G2'] },
    ]);
  });

  it('ignores titles without a Scenario ID prefix and IDs not followed by whitespace', () => {
    const chain = buildTraceChain({
      spec,
      plan,
      observation: observed([
        passed('S1.1.1 creates a Ticket'),
        passed('S1.1.2 keeps the key'),
        passed('S1.2.1 lists Tickets'),
        passed('S2.1.1'),
        passed('Lists Tickets without an identifier'),
      ]),
    });

    expect(chain.gaps).toEqual([
      {
        kind: 'scenario_missing_test',
        goal: 'G2',
        item: '1',
        scenario_id: 'S2.1.1',
        goals: ['G2'],
      },
    ]);
  });

  it('refuses a plan that declares the same Scenario ID twice', () => {
    const duplicated = { goals: [...plan.goals, goal('G3', ['AC-2'], [item('1', ['S1.1.1'])])] };
    expect(() =>
      buildTraceChain({ spec, plan: duplicated, observation: observed(everyPassing()) }),
    ).toThrow(/S1\.1\.1/);
  });
});
