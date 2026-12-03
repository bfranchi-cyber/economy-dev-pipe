import { decide } from '../../src/engine/decide.js';
import {
  GoalPhaseSchema,
  StateSchema,
  type Event,
  type GoalPhase,
  type GoalStatus,
  type Stage,
  type State,
} from '../../src/engine/schemas.js';
import { DEFAULT_GRAPH, type GraphRow } from '../../src/engine/stage-graph.js';

const now = '2026-11-17T12:00:00.000Z';
const ids = () => 'R-next';
export const bootId = 'boot-1';

const cursorEvents: readonly string[] = [
  'check_result',
  'triage_result',
  'trace_result',
  'validate_result',
  'escalation_result',
];

export function sourceStage(row: GraphRow): State['stage'] {
  if (Array.isArray(row.from)) return row.from[0] as State['stage'];
  if (row.from === 'non_terminal_stages' || row.from === 'no_intent_record') return 'start';
  return row.from as State['stage'];
}

function goalPhaseOf(row: GraphRow, stage: Stage): GoalPhase {
  // G-59 is the Red-phase escalation: its cursor serves the Red Goal Phase.
  if (row.id === 'G-59') return 'red';
  if (stage.startsWith('implement:'))
    return GoalPhaseSchema.parse(stage.slice('implement:'.length));
  return row.condition.startsWith('after_refactor') ? 'refactor' : 'green';
}

function goalsFor(row: GraphRow): Record<string, GoalStatus> {
  if (row.id === 'G-8') return { G1: 'in_progress', G2: 'pending' };
  if (row.id === 'G-17') return { G1: 'in_progress', G2: 'checked' };
  return { G1: 'in_progress' };
}

export function makeState(row: GraphRow): State {
  const stage = sourceStage(row);
  const persona = DEFAULT_GRAPH.stages[stage].persona ?? 'implementer';
  const needsCursor = stage.startsWith('implement:') || cursorEvents.includes(row.event);
  return StateSchema.parse({
    stage,
    ...(row.event === 'run_report'
      ? { runs: { 'R-active': { id: 'R-active', stage, persona, boot_id: bootId } } }
      : {}),
    ...(needsCursor
      ? {
          cursor: {
            wave: 1,
            // G-57 needs a schedule with a next Wave; every other row's Plan has a single Wave.
            ...(row.id === 'G-57' ? { waves: [['G1'], ['G2']] } : {}),
            goal: 'G1',
            phase: goalPhaseOf(row, stage),
            goals: goalsFor(row),
          },
        }
      : {}),
    ...(row.id === 'G-53' || row.id === 'G-54' || row.id === 'G-55'
      ? { pending_action: row.id === 'G-53' ? 'stop' : row.id === 'G-54' ? 'skip' : 'restart' }
      : {}),
    ...(row.id === 'G-56' ? { previous_stage: 'spec', pending_action: 'stop' } : {}),
    // G-58 is a triage anomaly's decision: the open Ask Human is that reason.
    ...(row.id === 'G-58' ? { ask_reason: 'triage_anomaly' } : {}),
    ...(row.id === 'G-45' ? { previous_stage: 'implement:green' } : {}),
    ...(row.id === 'G-42' ? { spec_or_plan: 'spec' } : {}),
    ...(row.id === 'G-49' ? { reopen_stage: 'spec', waits: ['ask_human'] } : {}),
    ...(row.id === 'G-36' ? { head: 'new-head', validated_head: 'old-head' } : {}),
    ...(row.id === 'G-52' ? { pending_action: 'restart', previous_stage: 'stopped' } : {}),
  });
}

export function makeEvent(row: GraphRow): Event {
  switch (row.event) {
    case 'start_ticket':
      return {
        type: 'start_ticket',
        ticket_key: 'T-1',
        ...(row.condition === 'restart' ? { restart: true } : {}),
      };
    case 'run_report':
      return { type: 'run_report', run_id: 'R-active', status: row.status ?? 0 };
    case 'gate_decision': {
      if (row.id === 'G-49')
        return { type: 'gate_decision', gate: { kind: 'ask_human', decision: 'reopen_gate' } };
      const stage = sourceStage(row);
      const kind = Object.entries(DEFAULT_GRAPH.gates).find(
        ([, gate]) => gate?.stage === stage,
      )?.[0];
      if (!kind || !row.decision) throw new Error(`Missing gate mapping for ${row.id}`);
      return { type: 'gate_decision', gate: { kind, decision: row.decision } } as Event;
    }
    case 'triage_result':
      return {
        type: 'triage_result',
        goal: 'G1',
        result:
          row.condition === 'no_anomaly'
            ? 'none'
            : row.condition === 'wrong_reason_failure'
              ? 'wrong_reason'
              : 'other_anomaly',
        ...(row.condition === 'wrong_reason_failure'
          ? {
              failure: {
                id: 'S1.1.1 rejects an empty Ticket',
                file_path: 'test/ticket.test.ts',
                message: 'Cannot find module ./ticket',
              },
            }
          : {}),
      };
    case 'check_result':
      return { type: 'check_result', result: row.condition.includes('fail') ? 'fail' : 'pass' };
    case 'escalation_result':
      return {
        type: 'escalation_result',
        result: row.condition === 'resolved_before_green' ? 'resolved' : row.condition,
      } as Event;
    case 'trace_result':
      return {
        type: 'trace_result',
        gap: row.condition === 'gap',
        goals: row.condition === 'gap' ? ['G1'] : [],
      };
    case 'validate_result':
      return {
        type: 'validate_result',
        result:
          row.condition === 'all_met'
            ? 'met'
            : row.condition === 'partial_or_missing'
              ? 'partial'
              : 'missing',
        goals: ['G1'],
      };
    case 'head_check':
      return { type: 'head_check', head: 'new-head', validated_head: 'old-head' } as Event;
    case 'ci_result':
      return {
        type: 'ci_result',
        result: row.condition === 'ci_incomplete' ? 'cancelled' : row.condition,
      } as Event;
    case 'planner_output':
      return {
        type: 'planner_output',
        result: row.condition === 'patch_plan_written' ? 'patch_plan' : 'correct_course',
      };
    case 'stop_ticket':
      return { type: 'stop_ticket' };
    case 'skip_ticket':
      return { type: 'skip_ticket' };
  }
}

export function decideInputs() {
  return { now, ids, boot_id: bootId };
}

export function decideRow(row: GraphRow) {
  return decide(makeState(row), makeEvent(row), DEFAULT_GRAPH, decideInputs());
}
