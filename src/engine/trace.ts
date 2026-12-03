/**
 * The blocking full-chain trace (FR-21): every acceptance criterion must reach a Goal, every Goal
 * Checklist Item must hold Scenarios, every Scenario must have only passing mapped tests, and every
 * test must map to a planned Scenario. A file-level failure cannot be attributed, so it blocks every
 * Goal. Any gap blocks and names the Goals it sends back to Green. Pure: the caller supplies the
 * spec, the plan and the normalized test observation.
 */
import type { Plan, Spec } from './schemas.js';
import { scenarioIdOf, type TestObservation, type TestRunObservation } from './triage.js';

type Goal = Plan['goals'][number];

export type ChainStatus = 'covered' | 'missing' | 'non_passing';

/** One AC -> Goal -> Checklist Item -> Scenario path, with the tests that map to its Scenario. */
export interface ChainRow {
  ac: string;
  goal: string;
  item: string;
  scenario_id: string;
  status: ChainStatus;
  titles: string[];
}

export type TraceGap =
  | { kind: 'ac_uncovered'; ac: string; goals: string[] }
  | { kind: 'unknown_ac'; goal: string; ac: string; goals: string[] }
  | { kind: 'goal_without_scenarios'; goal: string; goals: string[] }
  | { kind: 'item_without_scenarios'; goal: string; item: string; goals: string[] }
  | {
      kind: 'scenario_missing_test' | 'scenario_non_passing';
      goal: string;
      item: string;
      scenario_id: string;
      goals: string[];
    }
  | { kind: 'unknown_test'; scenario_id: string; goals: string[] }
  | { kind: 'file_failure'; file: string; goals: string[] };

export interface TraceChain {
  rows: ChainRow[];
  gaps: TraceGap[];
  blocking: boolean;
  goals: string[];
}

export interface TraceChainInput {
  spec: Pick<Spec, 'acs'>;
  plan: Pick<Plan, 'goals'>;
  observation: TestRunObservation;
}

function scenarioIdsOf(goals: readonly Goal[]): string[] {
  return goals.flatMap((goal) => goal.items.flatMap((item) => item.scenarios.map((s) => s.id)));
}

function assertUniqueScenarioIds(goals: readonly Goal[]): void {
  const seen = new Set<string>();
  for (const id of scenarioIdsOf(goals)) {
    if (seen.has(id)) throw new Error(`Trace plan declares Scenario ${id} twice.`);
    seen.add(id);
  }
}

function testsFor(scenarioId: string, tests: readonly TestObservation[]): TestObservation[] {
  return tests.filter((test) => scenarioIdOf(test.title) === scenarioId);
}

function statusOf(scenarioId: string, tests: readonly TestObservation[]): ChainStatus {
  const mapped = testsFor(scenarioId, tests);
  if (mapped.length === 0) return 'missing';
  return mapped.every((test) => test.outcome === 'passed') ? 'covered' : 'non_passing';
}

function goalStructureGaps(goal: Goal, declared: ReadonlySet<string>): TraceGap[] {
  const unknown = goal.acs
    .filter((ac) => !declared.has(ac))
    .map((ac): TraceGap => ({ kind: 'unknown_ac', goal: goal.id, ac, goals: [goal.id] }));
  const emptyItems = goal.items
    .filter((item) => item.scenarios.length === 0)
    .map((item): TraceGap => ({
      kind: 'item_without_scenarios',
      goal: goal.id,
      item: item.id,
      goals: [goal.id],
    }));
  const noScenarios: TraceGap[] =
    scenarioIdsOf([goal]).length === 0
      ? [{ kind: 'goal_without_scenarios', goal: goal.id, goals: [goal.id] }]
      : [];
  return [...unknown, ...emptyItems, ...noScenarios];
}

function scenarioGaps(goal: Goal, tests: readonly TestObservation[]): TraceGap[] {
  return goal.items.flatMap((item) =>
    item.scenarios.flatMap((scenario): TraceGap[] => {
      const status = statusOf(scenario.id, tests);
      if (status === 'covered') return [];
      const kind = status === 'missing' ? 'scenario_missing_test' : 'scenario_non_passing';
      return [{ kind, goal: goal.id, item: item.id, scenario_id: scenario.id, goals: [goal.id] }];
    }),
  );
}

function unknownTestGaps(
  goals: readonly Goal[],
  observation: TestRunObservation,
  allGoals: readonly string[],
): TraceGap[] {
  const planned = new Set(scenarioIdsOf(goals));
  const undeclared = new Set<string>();
  for (const test of observation.tests) {
    const id = scenarioIdOf(test.title);
    if (id !== undefined && !planned.has(id)) undeclared.add(id);
  }
  return [...undeclared].map((id): TraceGap => ({
    kind: 'unknown_test',
    scenario_id: id,
    goals: [...allGoals],
  }));
}

function chainRows(
  acIds: readonly string[],
  goals: readonly Goal[],
  tests: readonly TestObservation[],
): ChainRow[] {
  return acIds.flatMap((ac) =>
    goals
      .filter((goal) => goal.acs.includes(ac))
      .flatMap((goal) =>
        goal.items.flatMap((item) =>
          item.scenarios.map((scenario): ChainRow => ({
            ac,
            goal: goal.id,
            item: item.id,
            scenario_id: scenario.id,
            status: statusOf(scenario.id, tests),
            titles: testsFor(scenario.id, tests).map((test) => test.title),
          })),
        ),
      ),
  );
}

export function buildTraceChain({ spec, plan, observation }: TraceChainInput): TraceChain {
  assertUniqueScenarioIds(plan.goals);
  const acIds = spec.acs.map((ac) => ac.id);
  const declared = new Set(acIds);
  const allGoals = plan.goals.map((goal) => goal.id);
  const gaps: TraceGap[] = [
    ...observation.file_failures.map((failure): TraceGap => ({
      kind: 'file_failure',
      file: failure.file,
      goals: [...allGoals],
    })),
    ...acIds
      .filter((ac) => !plan.goals.some((goal) => goal.acs.includes(ac)))
      .map((ac): TraceGap => ({ kind: 'ac_uncovered', ac, goals: [] })),
    ...plan.goals.flatMap((goal) => [
      ...goalStructureGaps(goal, declared),
      ...scenarioGaps(goal, observation.tests),
    ]),
    ...unknownTestGaps(plan.goals, observation, allGoals),
  ];
  return {
    rows: chainRows(acIds, plan.goals, observation.tests),
    gaps,
    blocking: gaps.length > 0,
    goals: allGoals.filter((goal) => gaps.some((gap) => gap.goals.includes(goal))),
  };
}
