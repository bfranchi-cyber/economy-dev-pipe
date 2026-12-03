import { failureSignature } from './signature.js';
import { updateCounters } from './counters.js';
import { continueAfterAskHuman, checkpointReason, raiseAskHuman } from './ask-human.js';
import { runById, withIssuedRuns, withoutRuns, withoutStageRuns } from './runs.js';
import { currentWaveGoals, nextOpenWaveIndex, waveOfGoal } from './waves.js';
import {
  EffectSchema,
  type Effect,
  type ErrorCode,
  type Event,
  type GateDecision,
  type GateKind,
  type GoalPhase,
  type GoalStatus,
  type Run,
  type Stage,
  type State,
} from './schemas.js';
import type { GraphEvent, GraphRow, StageGraph, StageRef } from './stage-graph.js';

export interface DecideInputs {
  now: string;
  ids: () => string;
  /** The server boot that issues any Run this decision creates. */
  boot_id: string;
}

export interface Decision {
  state: State;
  effects: Effect[];
  row_id?: string;
  error?: { code: ErrorCode; message: string };
}

type Cursor = NonNullable<State['cursor']>;
type Goals = Cursor['goals'];

function invalidTransition(state: State, message: string): Decision {
  return { state, effects: [], error: { code: 'E_INVALID_TRANSITION', message } };
}

type GateEvent = { type: 'gate_decision'; gate: { kind: GateKind; decision: GateDecision } };

function gateEvent(event: Event): GateEvent | undefined {
  if (event.type !== 'gate_decision') return undefined;
  const gate = event.gate;
  if (!gate || typeof gate !== 'object') return undefined;
  const candidate = gate as { kind?: unknown; decision?: unknown };
  if (typeof candidate.kind !== 'string' || typeof candidate.decision !== 'string')
    return undefined;
  return {
    type: 'gate_decision',
    gate: { kind: candidate.kind as GateKind, decision: candidate.decision as GateDecision },
  };
}

function eventDecision(event: Event): GateDecision | undefined {
  return gateEvent(event)?.gate.decision;
}

function matchesSource(row: GraphRow, state: State, graph: StageGraph): boolean {
  if (row.from === 'non_terminal_stages')
    return !['done', 'skipped', 'stopped'].includes(state.stage);
  if (row.from === 'no_intent_record') return state.stage === graph.initial;
  return Array.isArray(row.from) ? row.from.includes(state.stage) : row.from === state.stage;
}

/** Goals other than the one the cursor serves. */
function otherGoals(cursor: Cursor | undefined): [string, GoalStatus][] {
  if (!cursor) return [];
  const members = new Set(currentWaveGoals(cursor));
  return Object.entries(cursor.goals).filter(([goal]) => members.has(goal) && goal !== cursor.goal);
}

/** The Wave after the current one, if the schedule has one (waves are 1-based in the cursor). */
function hasNextWave(state: State): boolean {
  return state.cursor !== undefined && nextOpenWaveIndex(state.cursor) !== undefined;
}

/** Red has not yet run for another Goal of the Wave. */
function hasPendingOtherGoal(state: State): boolean {
  return otherGoals(state.cursor).some(([, status]) => status === 'pending');
}

/** Another Goal of the Wave still needs Green and Refactor. */
function hasOpenOtherGoal(state: State): boolean {
  return otherGoals(state.cursor).some(([, status]) => status !== 'done');
}

function hasGoal(goals: Goals, goal: string): boolean {
  return Object.keys(goals).includes(goal);
}

/** The first Goal of the cursor's current Wave whose status matches, in schedule order. */
function firstWaveGoal(
  cursor: Cursor,
  goals: Goals,
  matches: (status: GoalStatus) => boolean,
): string | undefined {
  return currentWaveGoals(cursor).find((goal) => {
    const status = goals[goal];
    return status !== undefined && matches(status);
  });
}

function matchesRunReport(condition: string, state: State, event: Event): boolean {
  if (event.type !== 'run_report') return false;
  if (condition === 'status_0_more_red_goals')
    return event.status === 0 && hasPendingOtherGoal(state);
  if (condition === 'status_0_all_red_goals_finished')
    return event.status === 0 && !hasPendingOtherGoal(state);
  if (condition === 'status_0') return event.status === 0;
  if (condition === 'status_1_or_missing_next_cheap_model') return event.status === 1;
  return condition === 'status_2' && event.status === 2;
}

/** Checks read the Goal Phase that just finished, which the cursor keeps through Checks. */
function matchesCheck(condition: string, state: State, event: Event): boolean {
  if (event.type !== 'check_result') return false;
  const phase = state.cursor?.phase;
  const afterGreen = phase === 'green';
  const afterRefactor = phase === 'refactor';
  if (condition === 'after_green_pass') return event.result === 'pass' && afterGreen;
  if (condition === 'after_green_fail') return event.result === 'fail' && afterGreen;
  if (condition === 'after_refactor_fail') return event.result === 'fail' && afterRefactor;
  if (condition === 'after_refactor_pass_more_goals')
    return event.result === 'pass' && afterRefactor && hasOpenOtherGoal(state);
  if (condition === 'after_refactor_pass_next_wave')
    return (
      event.result === 'pass' && afterRefactor && !hasOpenOtherGoal(state) && hasNextWave(state)
    );
  return (
    condition === 'after_refactor_pass_last_goal' &&
    event.result === 'pass' &&
    afterRefactor &&
    !hasOpenOtherGoal(state) &&
    !hasNextWave(state)
  );
}

function matchesGateCondition(condition: string, state: State, event: GateEvent): boolean {
  const decision = event.gate.decision;
  if (condition.startsWith('approve_'))
    return decision === 'approve' && state.pending_action === condition.slice(8);
  // Only a triage anomaly's Ask Human can be answered by strengthening the test (G-58).
  if (condition === 'strengthen_test' && state.ask_reason !== 'triage_anomaly') return false;
  return decision === condition;
}

function isResolvedEscalation(event: Event): boolean {
  return event.type === 'escalation_result' && event.result === 'resolved';
}

/** A Goal Phase before Green: its Goal has not yet passed Green, so triage re-runs before Green. */
function isBeforeGreen(state: State): boolean {
  return state.cursor?.phase === 'red' || state.cursor?.phase === 'triage';
}

function conditionMatches(row: GraphRow, state: State, event: Event): boolean {
  const { condition } = row;
  if (condition.startsWith('status_')) return matchesRunReport(condition, state, event);
  if (condition.startsWith('after_')) return matchesCheck(condition, state, event);
  if (
    [
      'approve',
      'edit',
      'reject',
      'edit_walkthrough',
      'edit_rework',
      'continue',
      'escalate',
      'edit_plan',
      'stop',
      'reopen_gate',
      'strengthen_test',
    ].includes(condition) ||
    condition.startsWith('approve_')
  ) {
    const gate = gateEvent(event);
    return gate !== undefined && matchesGateCondition(condition, state, gate);
  }

  switch (condition) {
    case 'new_ticket':
      return event.type === 'start_ticket' && !event.restart;
    case 'restart':
      return event.type === 'start_ticket' && event.restart === true && state.stage === 'stopped';
    case 'ticket_key':
      return row.from === 'no_intent_record'
        ? event.type === 'skip_ticket'
        : event.type === 'stop_ticket';
    case 'no_anomaly':
      return event.type === 'triage_result' && event.result === 'none';
    case 'wrong_reason_failure':
      return event.type === 'triage_result' && event.result === 'wrong_reason';
    case 'other_anomaly':
      return event.type === 'triage_result' && event.result === 'other_anomaly';
      // A resolved escalation from a Goal Phase past Green is G-25's: it goes to the Checks.
    case 'resolved':
      return isResolvedEscalation(event) && !isBeforeGreen(state);
    // A resolved escalation from Red or Triage re-enters triage (G-59): the Goal never reached Green.
    case 'resolved_before_green':
      return isResolvedEscalation(event) && isBeforeGreen(state);
    case 'partial':
    case 'cannot':
      return event.type === 'escalation_result' && event.result === condition;
    case 'no_gap':
      return event.type === 'trace_result' && !event.gap;
    case 'gap':
      return event.type === 'trace_result' && event.gap;
    case 'all_met':
      return event.type === 'validate_result' && event.result === 'met';
    case 'partial_or_missing':
      return (
        event.type === 'validate_result' &&
        (event.result === 'partial' || event.result === 'missing')
      );
    case 'validated_head_differs':
      return event.type === 'head_check' && event.head !== event.validated_head;
    case 'success':
    case 'failure':
      return event.type === 'ci_result' && event.result === condition;
    case 'ci_incomplete':
      return (
        event.type === 'ci_result' &&
        ['cancelled', 'timed_out', 'no_run', 'max_wait'].includes(event.result)
      );
    case 'patch_plan_written':
    case 'correct_course_proposal':
      return (
        event.type === 'planner_output' &&
        event.result === (condition === 'patch_plan_written' ? 'patch_plan' : 'correct_course')
      );
    default:
      return false;
  }
}

function rowFor(state: State, event: Event, graph: StageGraph): GraphRow | undefined {
  const eventName = event.type as GraphEvent;
  const decision = eventDecision(event);
  return graph.rows.find((row) => {
    if (row.event !== eventName || !matchesSource(row, state, graph)) return false;
    if (row.decision !== undefined && row.decision !== decision) return false;
    if (row.status !== undefined && (event.type !== 'run_report' || row.status !== event.status))
      return false;
    const gate = gateEvent(event);
    if (gate && matchingGate(state, graph) !== gate.gate.kind) return false;
    return conditionMatches(row, state, event);
  });
}

/** A triage, trace or validation result may name only Goals of the current Wave. */
function namesUnknownGoal(state: State, event: Event): boolean {
  const named =
    event.type === 'triage_result'
      ? [event.goal]
      : event.type === 'trace_result' || event.type === 'validate_result'
        ? event.goals
        : [];
  const goals = state.cursor?.goals ?? {};
  return named.some((goal) => !hasGoal(goals, goal));
}

function targetStage(target: StageRef, state: State): Stage | undefined {
  if (target === 'same_phase') return state.stage;
  if (target === 'resume_stage') return state.previous_stage ?? state.stage;
  if (target === 'previous_stage') return state.previous_stage;
  if (target === 'revision_run') return state.spec_or_plan ?? 'spec';
  if (target === 'reopen_gate') return state.reopen_stage;
  return target;
}

function gateKindFor(stage: Stage, graph: StageGraph): GateKind | undefined {
  return (Object.entries(graph.gates) as [GateKind, { stage: Stage }][]).find(
    ([, gate]) => gate.stage === stage,
  )?.[0];
}

function matchingGate(state: State, graph: StageGraph): GateKind | undefined {
  return gateKindFor(state.stage, graph);
}

/** The one Run-builder the engine uses: its id comes from `ids()`, its time and boot from the inputs. */
function makeRun(stage: Stage, persona: string, inputs: DecideInputs): Run {
  return { id: inputs.ids(), stage, persona, started_at: inputs.now, boot_id: inputs.boot_id };
}

function runPersonaEffect(stage: Stage, persona: string, inputs: DecideInputs): Effect {
  return EffectSchema.parse({ type: 'run_persona', run: makeRun(stage, persona, inputs) });
}

/** `count` parallel Runs of one Persona: a single Run is the ordinary effect, two or more the plural one. */
function runPersonasEffect(
  stage: Stage,
  persona: string,
  count: number,
  inputs: DecideInputs,
): Effect {
  if (count === 1) return runPersonaEffect(stage, persona, inputs);
  const runs = Array.from({ length: count }, () => makeRun(stage, persona, inputs));
  return EffectSchema.parse({ type: 'run_personas', runs });
}

function runEffect(stage: Stage, graph: StageGraph, inputs: DecideInputs): Effect | undefined {
  const definition = graph.stages[stage];
  if (definition?.owner !== 'persona' || !definition.persona) return undefined;
  return runPersonaEffect(stage, definition.persona, inputs);
}

type DispatchEvent = Extract<
  Event,
  {
    type:
      | 'validate_dispatch'
      | 'synthesize_dispatch'
      | 'reviewer_report'
      | 'synthesizer_report';
  }
>;

const REVIEWER_PERSONA = 'reviewer';
const SYNTHESIZER_PERSONA = 'synthesizer';

function hasActiveRun(state: State, persona: string): boolean {
  return Object.values(state.runs).some((run) => run.persona === persona);
}

function issuing(state: State, effect: Effect): Decision {
  return { state: { ...state, runs: withIssuedRuns(state.runs, [effect]) }, effects: [effect] };
}

/**
 * A validate Persona's report has ended its Run: only that Run leaves State, and its siblings stay active. A
 * failed report is not counted here, because the Loop Checkpoint counts Goal Phase failures and `validate` has
 * no Goal Phase; the tool layer counts and decides re-dispatch. The persona must match the event's own Persona.
 */
function runReported(state: State, runId: string, persona: string): Decision {
  const run = runById(state.runs, runId);
  if (!run || run.persona !== persona || run.stage !== 'validate')
    return invalidTransition(state, `The report does not match an active ${persona} Run.`);
  return {
    state: { ...state, runs: withoutRuns(state.runs, (candidate) => candidate.id === run.id) },
    effects: [],
  };
}

/**
 * The parallel Reviewer dispatch and the Synthesizer dispatch at `validate` (FR-22, FR-23). They are not
 * Stage Graph rows: they add Runs while the cursor stays at `validate`. Each is refused while a Run of
 * its own Persona is still in State, so a dispatch never doubles up an active Reviewer or Synthesizer.
 */
function dispatchDecision(state: State, event: DispatchEvent, inputs: DecideInputs): Decision {
  if (state.stage !== 'validate')
    return invalidTransition(state, `${event.type} needs the validate Stage.`);
  if (event.type === 'reviewer_report') return runReported(state, event.run_id, REVIEWER_PERSONA);
  if (event.type === 'synthesizer_report') {
    return runReported(state, event.run_id, SYNTHESIZER_PERSONA);
  }
  if (event.type === 'validate_dispatch') {
    if (hasActiveRun(state, REVIEWER_PERSONA))
      return invalidTransition(state, 'Reviewer Runs of an earlier dispatch are still active.');
    return issuing(
      state,
      runPersonasEffect('validate', REVIEWER_PERSONA, event.bundle_count, inputs),
    );
  }
  if (hasActiveRun(state, REVIEWER_PERSONA))
    return invalidTransition(state, 'The Synthesizer waits until every Reviewer Run has reported.');
  if (hasActiveRun(state, SYNTHESIZER_PERSONA))
    return invalidTransition(state, 'A Synthesizer Run is already active.');
  return issuing(state, runPersonaEffect('validate', SYNTHESIZER_PERSONA, inputs));
}

function effectsFor(target: Stage, graph: StageGraph, inputs: DecideInputs): Effect[] {
  const owner = graph.stages[target]?.owner;
  if (owner === 'persona') {
    const run = runEffect(target, graph, inputs);
    return run ? [run] : [];
  }
  if (owner === 'gate') {
    const kind = gateKindFor(target, graph);
    return kind ? [{ type: 'open_gate', kind }] : [];
  }
  if (graph.stages[target]?.terminal || target === 'stopped' || target === 'skipped') {
    return [{ type: 'end', stage: target }];
  }
  return [{ type: 'run_tool', tool: target }];
}

function phaseForStage(stage: Stage, graph: StageGraph): GoalPhase | undefined {
  return (Object.entries(graph.goal_phases) as [GoalPhase, Stage][]).find(
    ([, phaseStage]) => phaseStage === stage,
  )?.[0];
}

/** The stored outcome of a Run report, replayed by `decide` when the same report repeats. */
function reportFor(
  event: Event,
  row: GraphRow,
  effects: Effect[],
): State['last_report'] | undefined {
  if (event.type !== 'run_report') return undefined;
  return {
    run_id: event.run_id,
    status: event.status,
    ...(event.summary === undefined ? {} : { summary: event.summary }),
    ...(event.reason === undefined ? {} : { reason: event.reason }),
    ...(event.failure === undefined ? {} : { failure: event.failure }),
    row_id: row.id,
    effects,
  };
}

/** The Goals a Trace or validation result names as returned to Green. */
function returnedGoals(event: Event): string[] {
  return event.type === 'trace_result' || event.type === 'validate_result' ? event.goals : [];
}

/** The Goal a row routes to: the next pending Red, the next Green, or the named Goal. */
function goalFor(row: GraphRow, event: Event, cursor: Cursor, goals: Goals): string {
  if (row.id === 'G-8')
    return firstWaveGoal(cursor, goals, (status) => status === 'pending') ?? cursor.goal;
  if (row.id === 'G-10' || row.id === 'G-11')
    return event.type === 'triage_result' ? event.goal : cursor.goal;
  if (row.id === 'G-17')
    return firstWaveGoal(cursor, goals, (status) => status !== 'done') ?? cursor.goal;
  if (row.id === 'G-29' || row.id === 'G-31')
    return returnedGoals(event).find((goal) => hasGoal(goals, goal)) ?? cursor.goal;
  return cursor.goal;
}

/** The row that starts the next Wave's first Red (FR14). */
const NEXT_WAVE_ROW = 'G-57';

/** The next Wave's Goals become the cursor's membership; its first Goal starts Red, in progress. */
function enterNextWave(state: State, cursor: Cursor): State {
  const index = nextOpenWaveIndex(cursor);
  if (index === undefined) return state;
  const members = cursor.waves?.[index] ?? [];
  const first = members.find((goal) => cursor.goals[goal] !== 'done');
  if (first === undefined) return state;
  // The finished Wave-last Goal is done before the next Wave starts (G-17/G-18 do the same in one Wave).
  const goals: Goals = { ...cursor.goals, [cursor.goal]: 'done', [first]: 'in_progress' };
  return { ...state, cursor: { ...cursor, wave: index + 1, goal: first, phase: 'red', goals } };
}

function updateCursor(
  state: State,
  target: Stage,
  row: GraphRow,
  event: Event,
  graph: StageGraph,
): State {
  const cursor = state.cursor;
  if (!cursor) return state;
  if (row.id === NEXT_WAVE_ROW) return enterNextWave(state, cursor);
  const goals: Goals = { ...cursor.goals };
  if (row.id === 'G-17' || row.id === 'G-18') goals[cursor.goal] = 'done';
  // The Red Run finished by escalation is checked, as G-9 checks a Red Goal, before triage runs.
  if (row.id === 'G-59') goals[cursor.goal] = 'checked';
  if (cursor.phase === 'red' && event.type === 'run_report' && event.status === 0)
    goals[cursor.goal] = 'checked';
  for (const goal of returnedGoals(event)) if (hasGoal(goals, goal)) goals[goal] = 'checked';

  const phase = phaseForStage(target, graph);
  if (!phase) return { ...state, cursor: { ...cursor, goals } };
  const goal = goalFor(row, event, cursor, goals);
  if (phase !== 'triage') goals[goal] = 'in_progress';
  // A returned Goal of an earlier Wave moves the cursor back to that Wave; later Waves keep their statuses.
  const wave = waveOfGoal(cursor, goal) ?? cursor.wave;
  return { ...state, cursor: { ...cursor, wave, goal, phase, goals } };
}

function requestedAction(event: Event): 'stop' | 'skip' | 'restart' | undefined {
  if (event.type === 'stop_ticket') return 'stop';
  if (event.type === 'skip_ticket') return 'skip';
  if (event.type === 'start_ticket' && event.restart) return 'restart';
  return undefined;
}

/** `requestedFrom` is the Stage the request came from, read before the move to confirm_action. */
function withPendingAction(state: State, target: Stage, event: Event, requestedFrom: Stage): State {
  const pending_action = requestedAction(event);
  if (target !== 'confirm_action' || pending_action === undefined) return state;
  return { ...state, previous_stage: requestedFrom, pending_action };
}

function updateGateCounter(state: State, event: GateEvent): State {
  // A strengthen_test asks for a revision of the test, so it counts as an edit; it is never an approval (which resets).
  const edited = ['edit', 'edit_walkthrough', 'edit_rework', 'strengthen_test'].includes(
    event.gate.decision,
  );
  return updateCounters(
    state,
    edited
      ? { type: 'gate_edited', gate: event.gate.kind }
      : { type: 'gate_approved', gate: event.gate.kind },
  );
}

/**
 * The Failure Signature of an event the loop checkpoint counts: a failed Run Report, or a
 * wrong-reason triage. Both hash the same structured failure: name, file and first message.
 */
function countedSignature(event: Event): string | undefined {
  if (event.type === 'run_report' && event.status === 1) {
    return failureSignature({
      id: event.failure?.id,
      file_path: event.failure?.file_path,
      message: event.failure?.message,
      run_report: event.failure ?? event.reason,
    });
  }
  if (event.type === 'triage_result' && event.result === 'wrong_reason' && event.failure) {
    return failureSignature({
      id: event.failure.id,
      file_path: event.failure.file_path,
      message: event.failure.message,
      run_report: event.failure,
    });
  }
  return undefined;
}

/** Counts a failure against the Goal Phase the cursor now serves, which is the phase that retries. */
function updateFailureCounter(state: State, event: Event): State {
  const signature = countedSignature(event);
  if (signature === undefined || !state.cursor) return state;
  const counted = updateCounters(state, {
    type: 'failure_observed',
    goal: state.cursor.goal,
    phase: state.cursor.phase,
    signature,
    previous_signature: state.last_failure_signature,
  });
  return { ...counted, last_failure_signature: signature };
}

function updatePhaseCounter(state: State, event: Event): State {
  if (event.type !== 'run_report' || event.status !== 0 || !state.cursor) return state;
  return updateCounters(state, {
    type: 'phase_completed',
    goal: state.cursor.goal,
    phase: state.cursor.phase,
  });
}

function updateReturnedGoals(state: State, row: GraphRow, event: Event): State {
  if (row.condition !== 'gap' && row.condition !== 'partial_or_missing') return state;
  return returnedGoals(event).reduce(
    (next, goal) => updateCounters(next, { type: 'goal_sent_back', goal }),
    state,
  );
}

/** The optional State fields a Stage transition or Gate decision may clear. */
type ClearableStateField = 'previous_stage' | 'pending_action' | 'reopen_stage' | 'ask_reason';

/** Returns a copy of the State with the named optional fields removed, not set to undefined. */
export function withoutStateFields(state: State, ...keys: ClearableStateField[]): State {
  const copy: State = { ...state };
  for (const key of keys) Reflect.deleteProperty(copy, key);
  return copy;
}

function stateForTarget(
  state: State,
  target: Stage,
  row: GraphRow,
  event: Event,
  graph: StageGraph,
): State {
  let next: State = {
    ...state,
    stage: target,
    runs: withoutStageRuns(state.runs, state.stage),
    last_report: reportFor(event, row, []) ?? state.last_report,
  };
  next = updateCursor(next, target, row, event, graph);
  next = withPendingAction(next, target, event, state.stage);
  if (row.to === 'resume_stage') next = { ...next, previous_stage: undefined };
  if (row.to === 'reopen_gate') {
    const waits = next.waits.filter((reason) => reason !== 'ask_human');
    next = { ...withoutStateFields(next, 'reopen_stage'), waits };
  }
  if (row.event === 'planner_output') next = updateCounters(next, { type: 'patch_plan_drafted' });
  if (row.to === 'escalation') next = updateCounters(next, { type: 'escalation_gate_opened' });
  const gate = gateEvent(event);
  if (gate) next = updateGateCounter(next, gate);
  // An escalation Run's partial or cannot result asks the human with its own reason, which its Gate names (FR-25).
  if (row.to === 'ask_human' && event.type === 'escalation_result') {
    next = { ...next, ask_reason: 'escalation_cannot' };
  }
  if (row.to === 'ask_human') {
    const waits: State['waits'] = next.waits.includes('ask_human')
      ? next.waits
      : [...next.waits, 'ask_human'];
    return updateCounters({ ...next, waits }, { type: 'ask_human_gate_opened' });
  }
  next = updatePhaseCounter(updateFailureCounter(next, event), event);
  return updateReturnedGoals(next, row, event);
}

function completedDecision(
  state: State,
  row: GraphRow,
  event: Event,
  graph: StageGraph,
  inputs: DecideInputs,
): Decision {
  // An anomaly the triage leaves for the human (G-12) asks with its reason, so its Gate can name it (FR18).
  if (row.id === 'G-12' && event.type === 'triage_result') {
    const raised = raiseAskHuman(state, 'triage_anomaly', graph);
    const cursor = raised.state.cursor;
    const next = cursor
      ? { ...raised.state, cursor: { ...cursor, goal: event.goal } }
      : raised.state;
    return { state: next, effects: raised.effects, row_id: row.id };
  }
  const target = targetStage(row.to, state);
  if (!target)
    return invalidTransition(state, `Graph row ${row.id} requires missing transition context.`);
  let next = stateForTarget(state, target, row, event, graph);
  const checkpoint = checkpointReason(next);
  const resumesGoalPhase = Object.values(graph.goal_phases).includes(target);
  if (checkpoint && resumesGoalPhase && target !== 'ask_human') {
    const asked = raiseAskHuman(next, checkpoint, graph);
    return { state: asked.state, effects: asked.effects, row_id: row.id };
  }
  const effects = effectsFor(target, graph, inputs);
  next = { ...next, runs: withIssuedRuns(next.runs, effects) };
  const report = reportFor(event, row, effects);
  if (report) next = { ...next, last_report: report };
  return { state: next, effects, row_id: row.id };
}

export function decide(
  state: State,
  event: Event,
  graph: StageGraph,
  inputs: DecideInputs,
): Decision {
  if (
    event.type === 'validate_dispatch' ||
    event.type === 'synthesize_dispatch' ||
    event.type === 'reviewer_report' ||
    event.type === 'synthesizer_report'
  )
    return dispatchDecision(state, event, inputs);

  if (event.type === 'run_report' && state.last_report?.run_id === event.run_id) {
    if (state.last_report.status === event.status) {
      return {
        state,
        effects: state.last_report.effects as Effect[],
        row_id: state.last_report.row_id,
      };
    }
    return invalidTransition(state, 'A repeated Run report changed its content.');
  }

  if (event.type === 'ask_human') {
    const raised = raiseAskHuman(state, event.reason, graph);
    return { state: raised.state, effects: raised.effects };
  }

  const gate = gateEvent(event);
  if (gate && gate.gate.kind !== matchingGate(state, graph)) {
    return invalidTransition(state, 'The Gate decision does not match the current Stage.');
  }
  if (
    gate?.gate.kind === 'ask_human' &&
    gate.gate.decision === 'reopen_gate' &&
    state.waits.includes('ask_human') === false
  ) {
    return invalidTransition(state, 'Re-opening a Gate requires an artifact_changed Ask Human.');
  }
  if (namesUnknownGoal(state, event)) {
    return invalidTransition(state, 'The event names a Goal outside the current Wave.');
  }
  if (event.type === 'triage_result' && event.result === 'wrong_reason' && !event.failure) {
    return invalidTransition(
      state,
      'A wrong-reason triage result must carry its Failure so it can be counted.',
    );
  }
  const row = rowFor(state, event, graph);
  if (!row) return invalidTransition(state, 'No Stage Graph row matches the current event.');

  if (event.type === 'run_report') {
    const run = runById(state.runs, event.run_id);
    if (!run || run.stage !== state.stage)
      return invalidTransition(state, 'The report does not match the active Run.');
  }
  if (gate && gate.gate.kind === 'ask_human' && gate.gate.decision === 'continue') {
    const nextState = continueAfterAskHuman(state, graph);
    const effects = effectsFor(nextState.stage, graph, inputs);
    return {
      state: { ...nextState, runs: withIssuedRuns(nextState.runs, effects) },
      effects,
      row_id: row.id,
    };
  }
  return completedDecision(state, row, event, graph, inputs);
}
