import { describe, expect, it } from 'vitest';
import { resumeTicket, type ResumeInputs } from '../../src/engine/waits.js';
import { StateSchema, type Run, type State } from '../../src/engine/schemas.js';

function buildState(overrides: Partial<State> = {}): State {
  return StateSchema.parse({
    stage: 'implement:green',
    cursor: {
      wave: 1,
      goal: 'G1',
      phase: 'green',
      goals: { G1: 'in_progress' },
    },
    ...overrides,
  });
}

const currentBoot: ResumeInputs = { boot_id: 'boot-new', fresh_run_id: 'R-fresh' };
const oldRun: Run = {
  id: 'R-old',
  stage: 'implement:green',
  persona: 'implementer',
  boot_id: 'boot-old',
};

describe('waits and resume', () => {
  it('opens pending Wait Reasons one at a time in queue order', () => {
    const state = buildState({ waits: ['gate_plan', 'ask_human', 'ci_running'] });

    expect(resumeTicket(state, currentBoot)).toEqual({
      state,
      action: { type: 'open_gate', kind: 'plan' },
    });
    const nextState = { ...state, waits: ['ask_human', 'ci_running'] as State['waits'] };
    const next = resumeTicket(nextState, currentBoot);
    expect(next.action).toEqual({ type: 'open_gate', kind: 'ask_human' });
    expect(next.state.waits).toEqual(['ask_human', 'ci_running']);
  });

  it('reopens the first pending Gate when starting a waiting Ticket', () => {
    const state = buildState({ waits: ['gate_spec', 'gate_plan'] });

    expect(resumeTicket(state, currentBoot).action).toEqual({ type: 'open_gate', kind: 'spec' });
  });

  it('checks CI once when ci_running is the first pending wait', () => {
    const state = buildState({ stage: 'ci', waits: ['ci_running'] });

    expect(resumeTicket(state, currentBoot)).toEqual({
      state,
      action: { type: 'check_ci' },
    });
  });

  it('removes an old-boot Run before a waiting Ticket and returns its id without issuing a new Run', () => {
    const state = buildState({ waits: ['ask_human'], runs: { 'R-old': oldRun } });

    const resumed = resumeTicket(state, currentBoot);

    expect(resumed).toEqual({
      state: { ...state, runs: {} },
      action: { type: 'open_gate', kind: 'ask_human' },
      discarded_run_ids: ['R-old'],
    });
    expect(resumed.state.runs).toEqual({});
  });

  it('keeps a current-boot unrelated Run and every waiting reason while discarding an old-boot Run', () => {
    const reviewRun: Run = {
      id: 'R-review',
      stage: 'plan',
      persona: 'planner',
      boot_id: 'boot-new',
    };
    const waits: State['waits'] = ['gate_plan', 'ask_human'];
    const state = buildState({ waits, runs: { 'R-old': oldRun, 'R-review': reviewRun } });

    const resumed = resumeTicket(state, currentBoot);

    expect(resumed.action).toEqual({ type: 'open_gate', kind: 'plan' });
    expect(resumed.state.runs).toEqual({ 'R-review': reviewRun });
    expect(resumed.state.waits).toEqual(waits);
    expect(resumed.discarded_run_ids).toEqual(['R-old']);
  });

  it('discards a Run from an older boot and starts a fresh Run in the same Goal Phase', () => {
    const state = buildState({
      runs: { 'R-old': oldRun },
      cursor: { wave: 2, goal: 'G7', phase: 'green', goals: { G7: 'in_progress' } },
    });

    expect(resumeTicket(state, currentBoot)).toEqual({
      state: {
        ...state,
        runs: {
          'R-fresh': {
            id: 'R-fresh',
            stage: 'implement:green',
            persona: 'implementer',
            boot_id: 'boot-new',
          },
        },
      },
      action: {
        type: 'run_persona',
        run_id: 'R-fresh',
        stage: 'implement:green',
        persona: 'implementer',
        goal: 'G7',
        phase: 'green',
      },
      discarded_run_ids: ['R-old'],
    });
  });

  it('discards only old-boot Runs and keeps a current-boot Run of another Stage', () => {
    const reviewRun: Run = {
      id: 'R-review',
      stage: 'plan',
      persona: 'planner',
      boot_id: 'boot-new',
    };
    const state = buildState({ runs: { 'R-old': oldRun, 'R-review': reviewRun } });

    const resumed = resumeTicket(state, currentBoot);

    expect(resumed.discarded_run_ids).toEqual(['R-old']);
    expect(resumed.state.runs).toEqual({
      'R-review': reviewRun,
      'R-fresh': {
        id: 'R-fresh',
        stage: 'implement:green',
        persona: 'implementer',
        boot_id: 'boot-new',
      },
    });
  });

  it('reuses a live Run from this boot instead of issuing a second Run for the Stage', () => {
    const liveRun: Run = {
      id: 'R-live',
      stage: 'implement:green',
      persona: 'implementer',
      boot_id: 'boot-new',
    };
    const state = buildState({ runs: { 'R-live': liveRun } });

    expect(resumeTicket(state, currentBoot)).toEqual({
      state,
      action: {
        type: 'run_persona',
        run_id: 'R-live',
        stage: 'implement:green',
        persona: 'implementer',
        goal: 'G1',
        phase: 'green',
      },
    });
  });

  it('resumes from the stored Goal Phase cursor rather than the Stage start', () => {
    const state = buildState({
      stage: 'implement:refactor',
      cursor: { wave: 3, goal: 'G9', phase: 'refactor', goals: { G9: 'checked' } },
    });

    const resumed = resumeTicket(state, currentBoot);

    expect(resumed.action).toMatchObject({
      type: 'run_persona',
      run_id: 'R-fresh',
      stage: 'implement:refactor',
      goal: 'G9',
      phase: 'refactor',
    });
    expect(resumed.state.runs).toEqual({
      'R-fresh': {
        id: 'R-fresh',
        stage: 'implement:refactor',
        persona: 'refactorer',
        boot_id: 'boot-new',
      },
    });
  });
});
