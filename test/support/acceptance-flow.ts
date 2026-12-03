import type { Effect, Run, State, ToolEnvelope } from '../../src/engine/schemas.js';
import type { PendingGateView } from '../../src/tools/gate.js';
import { ACCEPTANCE_KEY, type AcceptanceWorkspace } from './acceptance-workspace.js';

/**
 * The Spec and Plan steps of a Ticket, driven through the real tool contracts. The Persona's own work
 * (writing documents and code) is explicit fixture action; every status, commit and transition is the
 * server's. The acceptance tests share these steps so each one starts from an approved Plan.
 */

export const SPEC = {
  acs: [
    {
      id: 'AC-1',
      given: 'two numbers',
      when: 'add is called with them',
      then: 'their sum is returned',
      source: ['description'],
    },
  ],
  out_of_scope: [],
};

export const PLAN = {
  goals: [
    {
      id: 'G1',
      acs: ['AC-1'],
      depends_on: [],
      parallel_group: 'g1',
      files: ['src/math.mjs', 'test/math.test.mjs'],
      items: [
        {
          id: '1',
          description: 'add returns the sum of its arguments',
          scenarios: [
            {
              id: 'S1.1.1',
              given: 'two numbers',
              when: 'add is called with 1 and 2',
              then: 'the result is 3',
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

/** Red: the stub exists so the Scenario fails on its assertion, the expected Red failure. */
export const RED_STUB = 'export function add(a, b) {\n  return 0;\n}\n';
export const RED_TEST = [
  "import { add } from '../src/math.mjs';",
  "it('S1.1.1 adds two numbers', () => {",
  '  expect(add(1, 2)).toBe(3);',
  '});',
  '',
].join('\n');
export const GREEN_STUB = 'export function add(a, b) {\n  return a + b;\n}\n';

/** The data of a successful envelope; a failed one fails the calling test with its code and message. */
export function expectOk<T>(envelope: ToolEnvelope<T>): T {
  if (!envelope.ok) throw new Error(`${envelope.error.code}: ${envelope.error.message}`);
  return envelope.data;
}

/** The Run a run_persona directive issues. */
export function runOf(effect: Effect): Run {
  if (effect.type !== 'run_persona')
    throw new Error(`Expected a run_persona directive, got ${effect.type}.`);
  return effect.run;
}

/** The Run the Ticket's current directive issues. */
export async function currentRun(ws: AcceptanceWorkspace): Promise<Run> {
  return runOf(expectOk(await ws.ticket.state_get({ key: ACCEPTANCE_KEY })));
}

/** Applies the stored report of one Run to State, by the Run id it reports; returns the State it settled to. */
export async function advanceOn(ws: AcceptanceWorkspace, runId: string): Promise<State> {
  return expectOk(await ws.ticket.state_advance({ key: ACCEPTANCE_KEY, report_run_id: runId }))
    .state;
}

/**
 * A Goal Phase Run's files, commit and status 0 report. Its files are written first, then committed as the Run's
 * own commit; the Conductor advances on the stored report afterwards.
 */
export async function reportGoalPhase(
  ws: AcceptanceWorkspace,
  runId: string,
  phase: 'red' | 'green' | 'refactor',
  goalId: string,
  scenarioIds: string[],
  writes: Readonly<Record<string, string>> = {},
): Promise<void> {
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
}

/** One Goal Phase Run to completion: its report, then the advance it settles to. */
export async function finishGoalPhase(
  ws: AcceptanceWorkspace,
  runId: string,
  phase: 'red' | 'green' | 'refactor',
  goalId: string,
  scenarioIds: string[],
  writes: Readonly<Record<string, string>> = {},
): Promise<State> {
  await reportGoalPhase(ws, runId, phase, goalId, scenarioIds, writes);
  return advanceOn(ws, runId);
}

/**
 * Takes a Ticket from start through the Spec and Plan Gates, both approved by the human, and returns the
 * first directive of the Plan's Red Stage. The Spec and Plan are written as the given values.
 */
export async function approveSpecAndPlan(
  ws: AcceptanceWorkspace,
  spec: unknown,
  plan: unknown,
): Promise<Effect> {
  const key = ACCEPTANCE_KEY;
  const intake = runOf(expectOk(await ws.ticket.start_ticket({ key })) as Effect);
  expectOk(await ws.doc.doc_scaffold({ key, run_id: intake.id, kind: 'spec', value: spec }));
  expectOk(
    await ws.run.run_report({
      key,
      run_id: intake.id,
      status: 0,
      summary: 'Spec written.',
      result: { kind: 'spec', scenario_ids: [], changed_paths: [] },
    }),
  );
  expectOk(await ws.ticket.state_advance({ key, report_run_id: intake.id }));
  const specGate = expectOk(await ws.ticket.gate_request({ key })) as PendingGateView;
  expectOk(await ws.ticket.gate_confirm({ key, gate_id: specGate.id, decision: 'approve' }));

  const planner = runOf(expectOk(await ws.ticket.state_get({ key })));
  expectOk(await ws.doc.doc_scaffold({ key, run_id: planner.id, kind: 'plan', value: plan }));
  expectOk(
    await ws.run.run_report({
      key,
      run_id: planner.id,
      status: 0,
      summary: 'Plan written.',
      result: { kind: 'plan', scenario_ids: [], changed_paths: [] },
    }),
  );
  expectOk(await ws.ticket.state_advance({ key, report_run_id: planner.id }));
  const planGate = expectOk(await ws.ticket.gate_request({ key })) as PendingGateView;
  expectOk(await ws.ticket.gate_confirm({ key, gate_id: planGate.id, decision: 'approve' }));
  return expectOk(await ws.ticket.state_get({ key }));
}

/**
 * Takes the one-Goal Ticket from start to a Red Run that has committed its failing Scenario test and
 * reported status 0. Returns the Red Run id.
 */
export async function reachRedReport(ws: AcceptanceWorkspace): Promise<string> {
  const key = ACCEPTANCE_KEY;
  const red = runOf(await approveSpecAndPlan(ws, SPEC, PLAN));
  expectOk(await ws.run.bundle_get({ key, run_id: red.id }));
  await ws.repo.writeFile('src/math.mjs', RED_STUB);
  await ws.repo.writeFile('test/math.test.mjs', RED_TEST);
  expectOk(
    await ws.ticket.commit_prepare({
      key,
      run_id: red.id,
      goal_id: 'G1',
      phase: 'red',
      summary: 'Red: S1.1.1 fails on its assertion',
    }),
  );
  expectOk(
    await ws.run.run_report({
      key,
      run_id: red.id,
      status: 0,
      summary: 'Red written.',
      result: {
        kind: 'red',
        goal: 'G1',
        scenario_ids: ['S1.1.1'],
        changed_paths: ['src/math.mjs', 'test/math.test.mjs'],
      },
    }),
  );
  return red.id;
}
