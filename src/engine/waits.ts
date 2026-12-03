import { DEFAULT_GRAPH } from './stage-graph.js';
import { withoutRuns } from './runs.js';
import type { GateKind, GoalPhase, Run, Stage, State, WaitReason } from './schemas.js';

export interface ResumeInputs {
  boot_id: string;
  fresh_run_id: string;
}

export type ResumeAction =
  | { type: 'open_gate'; kind: GateKind }
  | { type: 'check_ci' }
  | {
      type: 'run_persona';
      run_id: string;
      stage: Stage;
      persona: string;
      goal?: string;
      phase?: GoalPhase;
    }
  | { type: 'run_tool'; tool: string }
  | { type: 'continue' };

export interface ResumeResult {
  state: State;
  action: ResumeAction;
  /** Present only when this resume discarded Runs issued by an older boot. */
  discarded_run_ids?: string[];
}

const gateKinds: Partial<Record<WaitReason, GateKind>> = {
  gate_spec: 'spec',
  gate_plan: 'plan',
  gate_correct_course: 'correct_course',
  gate_escalation: 'escalation',
  gate_push: 'push',
  gate_confirm_action: 'confirm_action',
  ask_human: 'ask_human',
};

function resumeWait(state: State): ResumeResult | undefined {
  const first = state.waits[0];
  if (!first) return undefined;
  if (first === 'ci_running') return { state, action: { type: 'check_ci' } };
  const kind = gateKinds[first];
  if (!kind) throw new Error(`No resume action is defined for Wait Reason ${first}.`);
  return { state, action: { type: 'open_gate', kind } };
}

function runAction(run: Run, state: State): ResumeAction {
  const cursor = state.cursor;
  return {
    type: 'run_persona',
    run_id: run.id,
    stage: run.stage,
    persona: run.persona,
    ...(cursor ? { goal: cursor.goal, phase: cursor.phase } : {}),
  };
}

function withDiscarded(result: ResumeResult, discarded: readonly string[]): ResumeResult {
  return discarded.length === 0 ? result : { ...result, discarded_run_ids: [...discarded] };
}

/** A Goal Phase whose Run was lost: the stored cursor names the Stage that must run again. */
function cursorNeedsRun(state: State): boolean {
  const cursor = state.cursor;
  return cursor !== undefined && state.stage === `implement:${cursor.phase}`;
}

/**
 * Pure resume decision. Runs whose own `boot_id` differs from this boot lose their authority first,
 * even while the Ticket waits, and their ids are returned. The caller must durably journal the
 * discard and restore effects for those ids BEFORE it applies the returned State. Otherwise: a wait
 * short-circuits with its action; else a live Run of this boot is reused; else one fresh Run is
 * issued for the saved Stage when the Stage has a Persona and was interrupted by a discarded Run or
 * sits at its Goal Phase. This function performs no I/O and discards nothing itself.
 */
export function resumeTicket(state: State, inputs: ResumeInputs): ResumeResult {
  const discarded = Object.values(state.runs)
    .filter((run) => run.boot_id !== inputs.boot_id)
    .map((run) => run.id);
  const runs = withoutRuns(state.runs, (run) => run.boot_id !== inputs.boot_id);
  const kept: State = { ...state, runs };

  const wait = resumeWait(kept);
  if (wait) return withDiscarded(wait, discarded);

  const live = Object.values(runs).find((run) => run.stage === state.stage);
  if (live) return withDiscarded({ state: kept, action: runAction(live, state) }, discarded);

  const persona = DEFAULT_GRAPH.stages[state.stage]?.persona;
  if ((discarded.length > 0 || cursorNeedsRun(state)) && persona) {
    const fresh: Run = {
      id: inputs.fresh_run_id,
      stage: state.stage,
      persona,
      boot_id: inputs.boot_id,
    };
    const issued: State = { ...kept, runs: { ...runs, [fresh.id]: fresh } };
    return withDiscarded({ state: issued, action: runAction(fresh, state) }, discarded);
  }

  return withDiscarded({ state: kept, action: { type: 'continue' } }, discarded);
}
