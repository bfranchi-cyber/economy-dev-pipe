import { describe, expect, it } from 'vitest';
import { decide, type DecideInputs } from '../../src/engine/decide.js';
import { failureSignature } from '../../src/engine/signature.js';
import { StateSchema, type Event, type Run, type State } from '../../src/engine/schemas.js';
import { DEFAULT_GRAPH } from '../../src/engine/stage-graph.js';
import { decideRow, makeState } from './graph-row-fixtures.js';

const now = '2026-11-17T12:00:00.000Z';
const bootId = 'boot-1';
const inputs: DecideInputs = { now, ids: () => 'R-next', boot_id: bootId };

function decision(state: State, event: Event) {
  return decide(state, event, DEFAULT_GRAPH, inputs);
}

function activeRun(stage: Run['stage'], persona: string): Run {
  return { id: 'R-active', stage, persona, boot_id: bootId };
}

function issuedRun(stage: Run['stage'], persona: string): Run {
  return { id: 'R-next', stage, persona, started_at: now, boot_id: bootId };
}

const ticketFailure = {
  id: 'S1.1.1 rejects an empty Ticket',
  file_path: 'test/ticket.test.ts',
  message: 'Cannot find module ./ticket',
};
const changedFailure = { ...ticketFailure, message: 'Cannot find module ./tickets' };

function signatureOf(failure: typeof ticketFailure): string {
  return failureSignature({ ...failure, run_report: failure });
}

/** A triage state for G1 whose Red counter already holds `sameFailureRuns` repeats. */
function triageState(sameFailureRuns: number, lastSignature?: string): State {
  return StateSchema.parse({
    stage: 'implement:triage',
    cursor: { wave: 1, goal: 'G1', phase: 'triage', goals: { G1: 'checked' } },
    counters: {
      phase: { G1: { red: { attempts: 1, same_failure_runs: sameFailureRuns } } },
      goal: {},
      ticket: { patch_loops: 0, ask_human: 0 },
      gate: {},
    },
    ...(lastSignature === undefined ? {} : { last_failure_signature: lastSignature }),
  });
}

function wrongReason(failure: typeof ticketFailure): Event {
  return { type: 'triage_result', goal: 'G1', result: 'wrong_reason', failure };
}

describe('decide', () => {
  it('G-49 reopens the matching approval Stage and clears the Ask Human wait context', () => {
    const state = StateSchema.parse({
      stage: 'ask_human',
      waits: ['ask_human'],
      previous_stage: 'implement:green',
      reopen_stage: 'correct_course',
    });
    const result = decision(state, {
      type: 'gate_decision',
      gate: { kind: 'ask_human', decision: 'reopen_gate' },
    });

    expect(result).toMatchObject({ row_id: 'G-49', state: { stage: 'correct_course', waits: [] } });
    expect(result.state).not.toHaveProperty('reopen_stage');
    expect(result.state.reopen_stage).toBeUndefined();
  });

  it('G-49 refuses to reopen a Gate without reopen_stage', () => {
    const state = StateSchema.parse({ stage: 'ask_human', waits: ['ask_human'] });
    const result = decision(state, {
      type: 'gate_decision',
      gate: { kind: 'ask_human', decision: 'reopen_gate' },
    });

    expect(result).toMatchObject({
      state,
      effects: [],
      error: { code: 'E_INVALID_TRANSITION' },
    });
  });

  it('returns E_INVALID_TRANSITION and leaves State unchanged when no row matches', () => {
    const state = StateSchema.parse({ stage: 'done' });
    const result = decision(state, { type: 'stop_ticket' });

    expect(result).toMatchObject({ state, effects: [], error: { code: 'E_INVALID_TRANSITION' } });
  });

  it('is deterministic for identical State, event, graph, and inputs', () => {
    const state = StateSchema.parse({ stage: 'start' });
    const event: Event = { type: 'start_ticket', ticket_key: 'T-1' };
    expect(decision(state, event)).toEqual(decision(state, event));
  });

  it('replays a repeated run_report from its stored result', () => {
    const row = DEFAULT_GRAPH.rows.find((candidate) => candidate.id === 'G-20');
    if (!row) throw new Error('Missing G-20 row from the default graph.');
    const state = makeState(row);
    const event: Event = { type: 'run_report', run_id: 'R-active', status: 1 };
    const first = decision(state, event);
    expect(decision(first.state, event)).toEqual(first);
  });

  it('refuses a run_report from a Run that is not active without changing State', () => {
    const state = StateSchema.parse({
      stage: 'implement:green',
      cursor: { wave: 1, goal: 'G1', phase: 'green', goals: { G1: 'in_progress' } },
      runs: { 'R-active': activeRun('implement:green', 'implementer') },
    });
    const result = decision(state, { type: 'run_report', run_id: 'R-other', status: 0 });

    expect(result).toMatchObject({ state, effects: [], error: { code: 'E_INVALID_TRANSITION' } });
  });

  it('returns effects that dispatch a Persona, open a Gate, run a Tool, or end at a terminal Stage', () => {
    const start = decision(StateSchema.parse({ stage: 'start' }), {
      type: 'start_ticket',
      ticket_key: 'T-1',
    });
    expect(start.effects[0]).toMatchObject({ type: 'run_persona', run: { stage: 'spec' } });

    const approved = decision(StateSchema.parse({ stage: 'spec' }), {
      type: 'gate_decision',
      gate: { kind: 'spec', decision: 'approve' },
    });
    expect(approved.effects[0]).toMatchObject({ type: 'run_persona', run: { stage: 'plan' } });

    const askHuman = DEFAULT_GRAPH.rows.find((row) => row.id === 'G-12');
    if (!askHuman) throw new Error('Missing G-12 row from the default graph.');
    expect(decideRow(askHuman).effects[0]).toMatchObject({ type: 'open_gate', kind: 'ask_human' });

    const toolRun = decision(StateSchema.parse({ stage: 'trace' }), {
      type: 'trace_result',
      gap: false,
      goals: [],
    });
    expect(toolRun.effects).toEqual([{ type: 'run_tool', tool: 'validate' }]);

    const ended = decision(StateSchema.parse({ stage: 'ci' }), {
      type: 'ci_result',
      result: 'success',
    });
    expect(ended.effects).toEqual([{ type: 'end', stage: 'done' }]);
  });

  it('G-50 records the Stage a stop request came from, and a rejected stop returns to it', () => {
    const requested = decision(StateSchema.parse({ stage: 'spec' }), { type: 'stop_ticket' });

    expect(requested).toMatchObject({
      row_id: 'G-50',
      state: { stage: 'confirm_action', pending_action: 'stop', previous_stage: 'spec' },
    });
    const rejected = decision(requested.state, {
      type: 'gate_decision',
      gate: { kind: 'confirm_action', decision: 'reject' },
    });
    expect(rejected).toMatchObject({ row_id: 'G-56', state: { stage: 'spec' } });
  });

  it('G-51 records start as the Stage a skip request came from, and a rejected skip returns to it', () => {
    const requested = decision(StateSchema.parse({ stage: 'start' }), { type: 'skip_ticket' });

    expect(requested).toMatchObject({
      row_id: 'G-51',
      state: { stage: 'confirm_action', pending_action: 'skip', previous_stage: 'start' },
    });
    const rejected = decision(requested.state, {
      type: 'gate_decision',
      gate: { kind: 'confirm_action', decision: 'reject' },
    });
    expect(rejected).toMatchObject({ row_id: 'G-56', state: { stage: 'start' } });
  });

  it('G-52 records stopped as the Stage a restart request came from, and a rejected restart returns to it', () => {
    const requested = decision(StateSchema.parse({ stage: 'stopped' }), {
      type: 'start_ticket',
      ticket_key: 'T-1',
      restart: true,
    });

    expect(requested).toMatchObject({
      row_id: 'G-52',
      state: { stage: 'confirm_action', pending_action: 'restart', previous_stage: 'stopped' },
    });
    const rejected = decision(requested.state, {
      type: 'gate_decision',
      gate: { kind: 'confirm_action', decision: 'reject' },
    });
    expect(rejected).toMatchObject({ row_id: 'G-56', state: { stage: 'stopped' } });
  });

  it('G-8 issues the Red Run for the next pending Goal under this boot', () => {
    const state = StateSchema.parse({
      stage: 'implement:red',
      cursor: { wave: 1, goal: 'G1', phase: 'red', goals: { G1: 'in_progress', G2: 'pending' } },
      runs: { 'R-active': activeRun('implement:red', 'implementer') },
    });
    const result = decision(state, { type: 'run_report', run_id: 'R-active', status: 0 });

    expect(result).toMatchObject({
      row_id: 'G-8',
      state: {
        stage: 'implement:red',
        cursor: { goal: 'G2', phase: 'red', goals: { G1: 'checked', G2: 'in_progress' } },
      },
    });
    expect(result.effects).toEqual([
      { type: 'run_persona', run: issuedRun('implement:red', 'implementer') },
    ]);
    expect(result.state.runs).toEqual({ 'R-next': issuedRun('implement:red', 'implementer') });
  });

  it('G-9 accepts a status 0 Red report while its expected tests still fail, leaving the verdict to triage', () => {
    const state = StateSchema.parse({
      stage: 'implement:red',
      cursor: { wave: 1, goal: 'G1', phase: 'red', goals: { G1: 'in_progress' } },
      runs: { 'R-active': activeRun('implement:red', 'implementer') },
    });
    const result = decision(state, { type: 'run_report', run_id: 'R-active', status: 0 });

    expect(result).toMatchObject({
      row_id: 'G-9',
      state: {
        stage: 'implement:triage',
        cursor: { phase: 'triage', goals: { G1: 'checked' } },
        runs: {},
      },
      effects: [{ type: 'run_tool', tool: 'implement:triage' }],
    });
  });

  it('G-10 starts Green for the Goal that a clean triage result names', () => {
    const state = StateSchema.parse({
      stage: 'implement:triage',
      cursor: {
        wave: 1,
        goal: 'G1',
        phase: 'triage',
        goals: { G1: 'checked', G2: 'checked' },
      },
    });
    const result = decision(state, { type: 'triage_result', goal: 'G2', result: 'none' });

    expect(result).toMatchObject({
      row_id: 'G-10',
      state: {
        stage: 'implement:green',
        cursor: { goal: 'G2', phase: 'green', goals: { G1: 'checked', G2: 'in_progress' } },
      },
    });
    expect(result.effects).toEqual([
      { type: 'run_persona', run: issuedRun('implement:green', 'implementer') },
    ]);
  });

  it('G-10 refuses a triage result that names a Goal outside the Wave', () => {
    const state = StateSchema.parse({
      stage: 'implement:triage',
      cursor: { wave: 1, goal: 'G1', phase: 'triage', goals: { G1: 'checked' } },
    });
    const result = decision(state, { type: 'triage_result', goal: 'G9', result: 'none' });

    expect(result).toMatchObject({ state, effects: [], error: { code: 'E_INVALID_TRANSITION' } });
  });

  it('G-11 returns a wrong-reason Goal to Red and leaves its finished siblings checked', () => {
    const state = StateSchema.parse({
      stage: 'implement:triage',
      cursor: { wave: 1, goal: 'G1', phase: 'triage', goals: { G1: 'checked', G2: 'checked' } },
    });
    const result = decision(state, {
      type: 'triage_result',
      goal: 'G2',
      result: 'wrong_reason',
      failure: ticketFailure,
    });

    expect(result).toMatchObject({
      row_id: 'G-11',
      state: {
        stage: 'implement:red',
        cursor: { goal: 'G2', phase: 'red', goals: { G1: 'checked', G2: 'in_progress' } },
      },
    });
    expect(result.effects).toEqual([
      { type: 'run_persona', run: issuedRun('implement:red', 'implementer') },
    ]);
  });

  it('G-12 sends an anomalous triage result to Ask Human', () => {
    const state = StateSchema.parse({
      stage: 'implement:triage',
      cursor: { wave: 1, goal: 'G1', phase: 'triage', goals: { G1: 'checked' } },
    });
    const result = decision(state, { type: 'triage_result', goal: 'G1', result: 'other_anomaly' });

    expect(result).toMatchObject({
      row_id: 'G-12',
      state: { stage: 'ask_human', waits: ['ask_human'] },
    });
  });

  it('G-14 starts Refactor after a passing Green Check, using the Goal Phase that just finished', () => {
    const state = StateSchema.parse({
      stage: 'checks',
      cursor: { wave: 1, goal: 'G1', phase: 'green', goals: { G1: 'in_progress' } },
    });
    const result = decision(state, { type: 'check_result', result: 'pass' });

    expect(result).toMatchObject({
      row_id: 'G-14',
      state: { stage: 'implement:refactor', cursor: { phase: 'refactor' } },
    });
    expect(result.effects).toEqual([
      { type: 'run_persona', run: issuedRun('implement:refactor', 'refactorer') },
    ]);
  });

  it('G-15 returns to Green after a failing Green Check', () => {
    const state = StateSchema.parse({
      stage: 'checks',
      cursor: { wave: 1, goal: 'G1', phase: 'green', goals: { G1: 'in_progress' } },
    });
    const result = decision(state, { type: 'check_result', result: 'fail' });

    expect(result).toMatchObject({ row_id: 'G-15', state: { stage: 'implement:green' } });
  });

  it('G-17 sends the next Goal to Green after a passing Refactor Check and marks the finished Goal done', () => {
    const state = StateSchema.parse({
      stage: 'checks',
      cursor: {
        wave: 1,
        goal: 'G1',
        phase: 'refactor',
        goals: { G1: 'in_progress', G2: 'checked' },
      },
    });
    const result = decision(state, { type: 'check_result', result: 'pass' });

    expect(result).toMatchObject({
      row_id: 'G-17',
      state: {
        stage: 'implement:green',
        cursor: { goal: 'G2', phase: 'green', goals: { G1: 'done', G2: 'in_progress' } },
      },
    });
    expect(result.effects).toEqual([
      { type: 'run_persona', run: issuedRun('implement:green', 'implementer') },
    ]);
  });

  it('G-18 sends the last Goal to Trace after its Refactor Check passes', () => {
    const state = StateSchema.parse({
      stage: 'checks',
      cursor: { wave: 1, goal: 'G1', phase: 'refactor', goals: { G1: 'in_progress', G2: 'done' } },
    });
    const result = decision(state, { type: 'check_result', result: 'pass' });

    expect(result).toMatchObject({
      row_id: 'G-18',
      state: { stage: 'trace', cursor: { goals: { G1: 'done', G2: 'done' } } },
      effects: [{ type: 'run_tool', tool: 'trace' }],
    });
  });

  it('G-29 returns the Goal a Trace gap names to Green and marks it checked before its Green Run', () => {
    const state = StateSchema.parse({
      stage: 'trace',
      cursor: { wave: 1, goal: 'G1', phase: 'refactor', goals: { G1: 'done', G2: 'done' } },
    });
    const result = decision(state, { type: 'trace_result', gap: true, goals: ['G2'] });

    expect(result).toMatchObject({
      row_id: 'G-29',
      state: {
        stage: 'implement:green',
        cursor: { goal: 'G2', phase: 'green', goals: { G1: 'done', G2: 'in_progress' } },
      },
    });
  });

  it('G-31 returns a Goal named by a partial validation to Green', () => {
    const state = StateSchema.parse({
      stage: 'validate',
      cursor: { wave: 1, goal: 'G2', phase: 'refactor', goals: { G1: 'done', G2: 'done' } },
    });
    const result = decision(state, { type: 'validate_result', result: 'partial', goals: ['G1'] });

    expect(result).toMatchObject({
      row_id: 'G-31',
      state: {
        stage: 'implement:green',
        cursor: { goal: 'G1', phase: 'green', goals: { G1: 'in_progress', G2: 'done' } },
      },
    });
  });

  it('retries the same Phase for a synthesized missing_report, which arrives as status 1', () => {
    const state = StateSchema.parse({
      stage: 'implement:green',
      cursor: { wave: 1, goal: 'G1', phase: 'green', goals: { G1: 'in_progress' } },
      runs: { 'R-active': activeRun('implement:green', 'implementer') },
    });
    const result = decision(state, {
      type: 'run_report',
      run_id: 'R-active',
      status: 1,
      reason: 'missing_report',
    });

    expect(result).toMatchObject({ row_id: 'G-20', state: { stage: 'implement:green' } });
  });

  it('refuses a status 0 report with reason missing_report, which the engine never routes as a retry', () => {
    const state = StateSchema.parse({
      stage: 'implement:triage',
      cursor: { wave: 1, goal: 'G1', phase: 'triage', goals: { G1: 'checked' } },
      runs: { 'R-active': activeRun('implement:triage', 'implementer') },
    });
    const result = decision(state, {
      type: 'run_report',
      run_id: 'R-active',
      status: 0,
      reason: 'missing_report',
    });

    expect(result).toMatchObject({ state, effects: [], error: { code: 'E_INVALID_TRANSITION' } });
  });

  it('refuses a wrong-reason triage result that carries no Failure to count', () => {
    const state = triageState(0);
    const result = decision(state, { type: 'triage_result', goal: 'G1', result: 'wrong_reason' });

    expect(result).toMatchObject({ state, effects: [], error: { code: 'E_INVALID_TRANSITION' } });
  });

  it('counts a repeated wrong-reason Failure Signature and opens a loop checkpoint before another Red Run', () => {
    const result = decision(triageState(2, signatureOf(ticketFailure)), wrongReason(ticketFailure));

    expect(result.state.stage).toBe('ask_human');
    expect(result.effects).toContainEqual({
      type: 'open_gate',
      kind: 'ask_human',
      reason: 'loop_checkpoint',
    });
    expect(result.state.counters?.phase.G1?.red?.same_failure_runs).toBe(3);
  });

  it('runs repeated identical wrong-reason rounds and opens the checkpoint on the fourth identical Failure', () => {
    let issued = 0;
    const sequenced: DecideInputs = { now, ids: () => `R-${(issued += 1)}`, boot_id: bootId };
    let state = triageState(0);
    for (let round = 1; round <= 3; round += 1) {
      const red = decide(state, wrongReason(ticketFailure), DEFAULT_GRAPH, sequenced);
      expect(red.state.stage).toBe('implement:red');
      const runId = Object.keys(red.state.runs)[0] ?? '';
      const triaged = decide(
        red.state,
        { type: 'run_report', run_id: runId, status: 0 },
        DEFAULT_GRAPH,
        sequenced,
      );
      expect(triaged.state.stage).toBe('implement:triage');
      state = triaged.state;
    }

    const fourth = decide(state, wrongReason(ticketFailure), DEFAULT_GRAPH, sequenced);
    expect(fourth.state.stage).toBe('ask_human');
    expect(fourth.effects).toContainEqual({
      type: 'open_gate',
      kind: 'ask_human',
      reason: 'loop_checkpoint',
    });
  });

  it('resets the same-failure count when the Failure Signature changes before another Red Run', () => {
    const result = decision(
      triageState(2, signatureOf(ticketFailure)),
      wrongReason(changedFailure),
    );

    expect(result.state.stage).toBe('implement:red');
    expect(result.state.counters?.phase.G1?.red?.same_failure_runs).toBe(0);
    expect(result.state.last_failure_signature).toBe(signatureOf(changedFailure));
    expect(signatureOf(changedFailure)).not.toBe(signatureOf(ticketFailure));
  });

  it('lets a continued checkpoint permit one more Red retry with a fresh count', () => {
    const checkpoint = decision(
      triageState(2, signatureOf(ticketFailure)),
      wrongReason(ticketFailure),
    );
    const continued = decision(checkpoint.state, {
      type: 'gate_decision',
      gate: { kind: 'ask_human', decision: 'continue' },
    });

    expect(continued.state.stage).toBe('implement:red');
    expect(continued.state.counters?.phase.G1?.red?.same_failure_runs).toBe(0);
    expect(continued.effects[0]).toMatchObject({
      type: 'run_persona',
      run: { stage: 'implement:red', persona: 'implementer' },
    });
  });

  it('keeps an unrelated active Run in the map when the Green Stage moves on', () => {
    const state = StateSchema.parse({
      stage: 'implement:green',
      cursor: { wave: 1, goal: 'G1', phase: 'green', goals: { G1: 'in_progress' } },
      runs: {
        'R-active': activeRun('implement:green', 'implementer'),
        'R-review': { id: 'R-review', stage: 'plan', persona: 'planner', boot_id: bootId },
      },
    });
    const result = decision(state, { type: 'run_report', run_id: 'R-active', status: 0 });

    expect(result).toMatchObject({ row_id: 'G-13', state: { stage: 'checks' } });
    expect(result.state.runs).toEqual({
      'R-review': { id: 'R-review', stage: 'plan', persona: 'planner', boot_id: bootId },
    });
  });
});

/** Counts every id the engine asks for, so a test can prove how many Runs a decision allocated. */
function sequencedInputs(): { inputs: DecideInputs; allocated: () => number } {
  let count = 0;
  return {
    inputs: { now, ids: () => `R-${(count += 1)}`, boot_id: bootId },
    allocated: () => count,
  };
}

function reviewerRun(id: string): Run {
  return { id, stage: 'validate', persona: 'reviewer', started_at: now, boot_id: bootId };
}

describe('escalation Persona Run and parallel dispatch', () => {
  const escalationCursor = {
    wave: 1,
    goal: 'G1',
    phase: 'green' as const,
    goals: { G1: 'in_progress' as const },
  };

  it('G-22 approving the escalation Gate issues the escalation Persona Run at escalation_run', () => {
    const state = StateSchema.parse({ stage: 'escalation', cursor: escalationCursor });
    const result = decision(state, {
      type: 'gate_decision',
      gate: { kind: 'escalation', decision: 'approve' },
    });

    expect(result).toMatchObject({ row_id: 'G-22', state: { stage: 'escalation_run' } });
    expect(result.effects).toEqual([
      { type: 'run_persona', run: issuedRun('escalation_run', 'escalation') },
    ]);
    expect(result.state.runs).toEqual({ 'R-next': issuedRun('escalation_run', 'escalation') });
  });

  it('G-60 a stuck (status 2) escalation Run reopens the escalation Gate and ends that Run', () => {
    const state = StateSchema.parse({
      stage: 'escalation_run',
      cursor: escalationCursor,
      runs: { 'R-active': activeRun('escalation_run', 'escalation') },
    });
    const result = decision(state, { type: 'run_report', run_id: 'R-active', status: 2 });

    expect(result).toMatchObject({ row_id: 'G-60', state: { stage: 'escalation', runs: {} } });
    expect(result.effects).toEqual([{ type: 'open_gate', kind: 'escalation' }]);
  });

  it('G-25 resolved from the escalation Run goes to checks and ends that Run', () => {
    const state = StateSchema.parse({
      stage: 'escalation_run',
      cursor: escalationCursor,
      runs: { 'R-active': activeRun('escalation_run', 'escalation') },
    });
    const result = decision(state, { type: 'escalation_result', result: 'resolved' });

    expect(result).toMatchObject({ row_id: 'G-25', state: { stage: 'checks', runs: {} } });
    expect(result.effects).toEqual([{ type: 'run_tool', tool: 'checks' }]);
  });

  it('G-26 partial from the escalation Run goes to ask_human and ends that Run', () => {
    const state = StateSchema.parse({
      stage: 'escalation_run',
      cursor: escalationCursor,
      runs: { 'R-active': activeRun('escalation_run', 'escalation') },
    });
    const result = decision(state, { type: 'escalation_result', result: 'partial' });

    expect(result).toMatchObject({ row_id: 'G-26', state: { stage: 'ask_human', runs: {} } });
    expect(result.effects).toEqual([{ type: 'open_gate', kind: 'ask_human' }]);
  });

  it('G-27 cannot from the escalation Run goes to ask_human and ends that Run', () => {
    const state = StateSchema.parse({
      stage: 'escalation_run',
      cursor: escalationCursor,
      runs: { 'R-active': activeRun('escalation_run', 'escalation') },
    });
    const result = decision(state, { type: 'escalation_result', result: 'cannot' });

    expect(result).toMatchObject({ row_id: 'G-27', state: { stage: 'ask_human', runs: {} } });
    expect(result.effects).toEqual([{ type: 'open_gate', kind: 'ask_human' }]);
  });

  it('G-25 refuses an escalation_result while the escalation Gate, not an escalation Run, is open', () => {
    const state = StateSchema.parse({ stage: 'escalation', cursor: escalationCursor });
    const result = decision(state, { type: 'escalation_result', result: 'resolved' });

    expect(result).toMatchObject({ state, effects: [], error: { code: 'E_INVALID_TRANSITION' } });
  });

  describe('validate-dispatch', () => {
    const validateCursor = {
      wave: 1,
      goal: 'G2',
      phase: 'refactor' as const,
      goals: { G1: 'done' as const, G2: 'done' as const },
    };

    it('validate-dispatch allocates one fresh Reviewer Run per bundle and returns them as one run_personas effect', () => {
      const { inputs, allocated } = sequencedInputs();
      const state = StateSchema.parse({ stage: 'validate', cursor: validateCursor });
      const result = decide(
        state,
        { type: 'validate_dispatch', bundle_count: 2 },
        DEFAULT_GRAPH,
        inputs,
      );
      const first = { ...reviewerRun('R-1') };
      const second = { ...reviewerRun('R-2') };

      expect(result.error).toBeUndefined();
      expect(allocated()).toBe(2);
      expect(result.effects).toEqual([{ type: 'run_personas', runs: [first, second] }]);
      expect(result.state.runs).toEqual({ 'R-1': first, 'R-2': second });
      expect(result.state.stage).toBe('validate');
    });

    it('validate-dispatch with one bundle issues one ordinary run_persona effect, since run_personas needs two Runs', () => {
      const { inputs, allocated } = sequencedInputs();
      const state = StateSchema.parse({ stage: 'validate', cursor: validateCursor });
      const result = decide(
        state,
        { type: 'validate_dispatch', bundle_count: 1 },
        DEFAULT_GRAPH,
        inputs,
      );

      expect(result.error).toBeUndefined();
      expect(allocated()).toBe(1);
      expect(result.effects).toEqual([{ type: 'run_persona', run: reviewerRun('R-1') }]);
      expect(result.state.runs).toEqual({ 'R-1': reviewerRun('R-1') });
    });

    it('validate-dispatch refuses a second dispatch while a Reviewer Run from the first is still active and allocates nothing', () => {
      const { inputs, allocated } = sequencedInputs();
      const state = StateSchema.parse({
        stage: 'validate',
        cursor: validateCursor,
        runs: { 'R-active': reviewerRun('R-active') },
      });
      const result = decide(
        state,
        { type: 'validate_dispatch', bundle_count: 2 },
        DEFAULT_GRAPH,
        inputs,
      );

      expect(result).toMatchObject({ state, effects: [], error: { code: 'E_INVALID_TRANSITION' } });
      expect(allocated()).toBe(0);
    });

    it('validate-dispatch refuses any Stage other than validate and allocates nothing', () => {
      const { inputs, allocated } = sequencedInputs();
      const state = StateSchema.parse({ stage: 'trace' });
      const result = decide(
        state,
        { type: 'validate_dispatch', bundle_count: 2 },
        DEFAULT_GRAPH,
        inputs,
      );

      expect(result).toMatchObject({ state, effects: [], error: { code: 'E_INVALID_TRANSITION' } });
      expect(allocated()).toBe(0);
    });
  });

  describe('synthesize-dispatch', () => {
    it('synthesize-dispatch allocates exactly one Synthesizer Run once every Reviewer Run has left State', () => {
      const { inputs, allocated } = sequencedInputs();
      const state = StateSchema.parse({ stage: 'validate' });
      const result = decide(state, { type: 'synthesize_dispatch' }, DEFAULT_GRAPH, inputs);
      const synthesizer = {
        id: 'R-1',
        stage: 'validate',
        persona: 'synthesizer',
        started_at: now,
        boot_id: bootId,
      };

      expect(result.error).toBeUndefined();
      expect(allocated()).toBe(1);
      expect(result.effects).toEqual([{ type: 'run_persona', run: synthesizer }]);
      expect(result.state.runs).toEqual({ 'R-1': synthesizer });
    });

    it('synthesize-dispatch refuses while a Reviewer Run is still in State, and allocates nothing', () => {
      const { inputs, allocated } = sequencedInputs();
      const state = StateSchema.parse({
        stage: 'validate',
        runs: { 'R-active': reviewerRun('R-active') },
      });
      const result = decide(state, { type: 'synthesize_dispatch' }, DEFAULT_GRAPH, inputs);

      expect(result).toMatchObject({ state, effects: [], error: { code: 'E_INVALID_TRANSITION' } });
      expect(allocated()).toBe(0);
    });

    it('synthesize-dispatch refuses a second Synthesizer while one is still active', () => {
      const { inputs, allocated } = sequencedInputs();
      const synthesizer: Run = {
        id: 'R-active',
        stage: 'validate',
        persona: 'synthesizer',
        boot_id: bootId,
      };
      const state = StateSchema.parse({ stage: 'validate', runs: { 'R-active': synthesizer } });
      const result = decide(state, { type: 'synthesize_dispatch' }, DEFAULT_GRAPH, inputs);

      expect(result).toMatchObject({ state, effects: [], error: { code: 'E_INVALID_TRANSITION' } });
      expect(allocated()).toBe(0);
    });
  });
});

describe('G-59 Red-phase escalation routing and reviewer_report', () => {
  const redCursor = {
    wave: 1,
    goal: 'G1',
    phase: 'red' as const,
    goals: { G1: 'in_progress' as const },
  };

  it('G-59 routes a resolved Red-phase escalation back to triage, marking the Goal checked', () => {
    const state = StateSchema.parse({
      stage: 'escalation_run',
      cursor: redCursor,
      runs: { 'R-active': activeRun('escalation_run', 'escalation') },
    });
    const result = decision(state, { type: 'escalation_result', result: 'resolved' });

    expect(result).toMatchObject({
      row_id: 'G-59',
      state: {
        stage: 'implement:triage',
        cursor: { goal: 'G1', phase: 'triage', goals: { G1: 'checked' } },
        runs: {},
      },
    });
    expect(result.effects).toEqual([{ type: 'run_tool', tool: 'implement:triage' }]);
  });

  it('G-59 routes a resolved Triage-phase escalation back to triage too, marking the Goal checked', () => {
    const state = StateSchema.parse({
      stage: 'escalation_run',
      cursor: { ...redCursor, phase: 'triage' as const },
      runs: { 'R-active': activeRun('escalation_run', 'escalation') },
    });
    const result = decision(state, { type: 'escalation_result', result: 'resolved' });

    expect(result).toMatchObject({
      row_id: 'G-59',
      state: {
        stage: 'implement:triage',
        cursor: { goal: 'G1', phase: 'triage', goals: { G1: 'checked' } },
        runs: {},
      },
    });
    expect(result.effects).toEqual([{ type: 'run_tool', tool: 'implement:triage' }]);
  });

  describe('reviewer_report', () => {
    const reviewerA = reviewerRun('R-A');
    const reviewerB = reviewerRun('R-B');

    it('removes only the reported Reviewer Run, leaves its sibling active, and returns no effect', () => {
      const state = StateSchema.parse({
        stage: 'validate',
        runs: { 'R-A': reviewerA, 'R-B': reviewerB },
      });
      const result = decision(state, { type: 'reviewer_report', run_id: 'R-A', status: 0 });

      expect(result.error).toBeUndefined();
      expect(result.effects).toEqual([]);
      expect(result.state.stage).toBe('validate');
      expect(result.state.runs).toEqual({ 'R-B': reviewerB });
    });

    it('treats a failed Reviewer report (status 1) as reported: its Run leaves State and no failure is counted', () => {
      const state = StateSchema.parse({
        stage: 'validate',
        runs: { 'R-A': reviewerA, 'R-B': reviewerB },
      });
      const result = decision(state, { type: 'reviewer_report', run_id: 'R-A', status: 1 });

      expect(result.error).toBeUndefined();
      expect(result.state.runs).toEqual({ 'R-B': reviewerB });
      expect(result.state.last_failure_signature).toBeUndefined();
    });

    it('refuses a report whose run_id is not an active Run, leaving State unchanged', () => {
      const state = StateSchema.parse({ stage: 'validate', runs: { 'R-A': reviewerA } });
      const result = decision(state, { type: 'reviewer_report', run_id: 'R-9', status: 0 });

      expect(result).toMatchObject({ state, effects: [], error: { code: 'E_INVALID_TRANSITION' } });
    });

    it('refuses a report naming a Run that is not a Reviewer at validate', () => {
      const synthesizer: Run = {
        id: 'R-S',
        stage: 'validate',
        persona: 'synthesizer',
        boot_id: bootId,
      };
      const state = StateSchema.parse({ stage: 'validate', runs: { 'R-S': synthesizer } });
      const result = decision(state, { type: 'reviewer_report', run_id: 'R-S', status: 0 });

      expect(result).toMatchObject({ state, effects: [], error: { code: 'E_INVALID_TRANSITION' } });
    });

    it('refuses a reviewer_report outside the validate Stage', () => {
      const state = StateSchema.parse({ stage: 'trace', runs: { 'R-A': reviewerA } });
      const result = decision(state, { type: 'reviewer_report', run_id: 'R-A', status: 0 });

      expect(result).toMatchObject({ state, effects: [], error: { code: 'E_INVALID_TRANSITION' } });
    });

    it('lets synthesize-dispatch fire once both Reviewers have reported, and not before', () => {
      const { inputs, allocated } = sequencedInputs();
      const state = StateSchema.parse({
        stage: 'validate',
        runs: { 'R-A': reviewerA, 'R-B': reviewerB },
      });
      const firstReported = decide(
        state,
        { type: 'reviewer_report', run_id: 'R-A', status: 0 },
        DEFAULT_GRAPH,
        inputs,
      );
      const premature = decide(
        firstReported.state,
        { type: 'synthesize_dispatch' },
        DEFAULT_GRAPH,
        inputs,
      );
      const bothReported = decide(
        firstReported.state,
        { type: 'reviewer_report', run_id: 'R-B', status: 0 },
        DEFAULT_GRAPH,
        inputs,
      );
      const synthesized = decide(
        bothReported.state,
        { type: 'synthesize_dispatch' },
        DEFAULT_GRAPH,
        inputs,
      );

      expect(premature.error?.code).toBe('E_INVALID_TRANSITION');
      expect(synthesized.error).toBeUndefined();
      expect(synthesized.effects).toEqual([
        {
          type: 'run_persona',
          run: {
            id: 'R-1',
            stage: 'validate',
            persona: 'synthesizer',
            started_at: now,
            boot_id: bootId,
          },
        },
      ]);
      expect(allocated()).toBe(1);
    });
  });
});
