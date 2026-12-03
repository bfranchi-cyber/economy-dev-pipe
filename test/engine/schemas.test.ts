import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import {
  AskHumanReasonSchema,
  CountersSchema,
  EffectSchema,
  ErrorCodeSchema,
  EventSchema,
  GateDecisionSchema,
  GateKindSchema,
  GateRecordSchema,
  GateSchema,
  PlanSchema,
  PatchPlanSchema,
  CorrectCourseSchema,
  EscalationResultSchema,
  HandoffSchema,
  ReviewBundleFactSchema,
  ReviewerResultSchema,
  SynthesizerResultSchema,
  SpecSchema,
  GoalPhaseSchema,
  GoalStatusSchema,
  RunSchema,
  RunReportSchema,
  PendingEffectSchema,
  DiscardRefPayloadSchema,
  RestoreSnapshotPayloadSchema,
  RecordSchema,
  StageSchema,
  StateSchema,
  StatusCodeSchema,
  TicketSnapshotSchema,
  ToolEnvelopeSchema,
  WaitReasonSchema,
  fail,
  ok,
} from '../../src/engine/schemas.js';

const run = {
  id: 'R-1',
  stage: 'implement:green',
  persona: 'implementer',
  boot_id: 'boot-1',
};

const counters = {
  phase: {
    G1: {
      green: { attempts: 2, same_failure_runs: 1 },
    },
  },
  goal: { G1: { validation_rounds: 1, escalations: 0 } },
  ticket: { patch_loops: 0, ask_human: 1 },
  gate: { plan: { edit_rounds: 1 } },
};

const state = {
  stage: 'implement:green',
  runs: { 'R-1': run },
  cursor: {
    wave: 1,
    goal: 'G1',
    phase: 'green',
    goals: { G1: 'in_progress', G2: 'pending' },
  },
  waits: ['gate_plan'],
  counters,
};

const validEvents = [
  { type: 'start' },
  { type: 'start_ticket', ticket_key: 'PROJ-123' },
  { type: 'run_report', run_id: 'R-1', status: 0, summary: 'Done.' },
  { type: 'gate_decision', gate: { kind: 'spec', decision: 'approve' } },
  { type: 'ask_human', reason: 'loop_checkpoint', evidence: 'Repeated failure.' },
  { type: 'check_result', result: 'pass' },
  { type: 'triage_result', goal: 'G1', result: 'wrong_reason', payload: 'Failure payload.' },
  { type: 'escalation_result', result: 'resolved' },
  { type: 'trace_result', gap: true, goals: ['G1'] },
  { type: 'validate_result', result: 'partial', goals: ['G1'] },
  { type: 'ci_result', result: 'timed_out' },
  { type: 'stop_ticket' },
  { type: 'skip_ticket' },
  { type: 'restart_ticket' },
  { type: 'wait_resolved', reason: 'ci_running' },
];

const validEffects = [
  { type: 'run_persona', run },
  { type: 'open_gate', kind: 'ask_human', reason: 'loop_checkpoint' },
  { type: 'run_tool', tool: 'checks' },
  { type: 'wait', reason: 'ci_running' },
  { type: 'end', stage: 'done' },
];

describe('engine schemas', () => {
  it('validates a Gate Record and rejects invalid IDs, digests, decisions, timestamps and keys', () => {
    const record = {
      id: 'GR-1',
      kind: 'spec',
      decision: 'approve',
      channel: 'elicitation',
      channel_ref: 'prompt-1',
      timestamp: '2026-11-17T12:00:00.000Z',
      shown_digest: 'a'.repeat(64),
      subject_digest: 'b'.repeat(64),
      note: 'Approved after review.',
    };

    expect(GateRecordSchema.parse(record)).toEqual(record);
    expect(() => GateRecordSchema.parse({ ...record, unexpected: true })).toThrow();
    expect(() => GateRecordSchema.parse({ ...record, decision: 'continue' })).toThrow();
    expect(() => GateRecordSchema.parse({ ...record, id: 'GR-x' })).toThrow();
    expect(() => GateRecordSchema.parse({ ...record, shown_digest: 'A'.repeat(64) })).toThrow();
    expect(() => GateRecordSchema.parse({ ...record, timestamp: 'yesterday' })).toThrow();
  });

  it('validates strict Spec, Plan, Patch Plan and Correct-Course documents', () => {
    const acceptanceCriterion = {
      id: 'AC-1',
      given: 'A registered user',
      when: 'They sign in',
      then: 'They reach their dashboard',
      source: ['description'],
    };
    const spec = { acs: [acceptanceCriterion], out_of_scope: [] };
    const scenario = {
      id: 'S1.1.1',
      tag: 'new',
      given: 'A registered user',
      when: 'They sign in',
      then: 'The dashboard loads',
      assertion: 'The response contains the dashboard view',
    };
    const item = { id: '1', description: 'Sign-in journey', scenarios: [scenario] };
    const goal = {
      id: 'G1',
      acs: ['AC-1'],
      depends_on: [],
      parallel_group: 'auth',
      files: ['src/auth/**'],
      items: [item],
      status: 'pending',
    };
    const plan = { goals: [goal] };
    const patchPlan = {
      add: { goals: [goal], items: [], scenarios: [] },
      change: { goals: [], items: [], scenarios: [] },
    };
    const correctCourse = {
      affected: ['AC-1'],
      evidence: 'CI failure',
      change: 'Update auth flow',
    };

    expect(SpecSchema.parse(spec)).toEqual(spec);
    expect(PlanSchema.parse(plan)).toEqual(plan);
    expect(PatchPlanSchema.parse(patchPlan)).toEqual(patchPlan);
    expect(CorrectCourseSchema.parse(correctCourse)).toEqual(correctCourse);
    expect(() =>
      SpecSchema.parse({ acs: [{ ...acceptanceCriterion, when: undefined }] }),
    ).toThrow();
    expect(() => SpecSchema.parse({ acs: [{ ...acceptanceCriterion, source: [] }] })).toThrow();
    expect(() =>
      SpecSchema.parse({ acs: [{ ...acceptanceCriterion, source: ['description', 'user'] }] }),
    ).toThrow();
    expect(() =>
      SpecSchema.parse({ acs: [{ ...acceptanceCriterion, source: 'internal' }] }),
    ).toThrow();
    expect(() => SpecSchema.parse({ acs: [acceptanceCriterion, acceptanceCriterion] })).toThrow();
    expect(() => PlanSchema.parse({ goals: [{ ...goal, acs: [] }] })).toThrow();
    expect(() => PlanSchema.parse({ goals: [goal, goal] })).toThrow();
    expect(() =>
      PlanSchema.parse({
        goals: [{ ...goal, items: [{ ...item, scenarios: [{ ...scenario, id: 'S1.1' }] }] }],
      }),
    ).toThrow();
    expect(() =>
      PlanSchema.parse({
        goals: [{ ...goal, items: [{ ...item, scenarios: [{ ...scenario, assertion: '' }] }] }],
      }),
    ).toThrow();
    expect(() =>
      PlanSchema.parse({ goals: [{ ...goal, items: [{ ...item, scenarios: [] }] }] }),
    ).toThrow();
    expect(() => PlanSchema.parse({ goals: [goal], unexpected: true })).toThrow();
  });

  it('accepts the complete FR-4 Stage and Goal Phase sets only', () => {
    const stages = [
      'start',
      'spec',
      'plan',
      'implement:red',
      'implement:triage',
      'implement:green',
      'implement:refactor',
      'checks',
      'escalation',
      'trace',
      'validate',
      'push',
      'ci',
      'patch_plan',
      'correct_course',
      'ask_human',
      'confirm_action',
      'stopped',
      'skipped',
      'done',
    ];
    const phases = ['red', 'triage', 'green', 'refactor'];

    expect(stages.map((stage) => StageSchema.parse(stage))).toEqual(stages);
    expect(phases.map((phase) => GoalPhaseSchema.parse(phase))).toEqual(phases);
    expect(() => StageSchema.parse('wave_synthesis')).toThrow();
    expect(() => StageSchema.parse('implement:missing')).toThrow();
    expect(() => GoalPhaseSchema.parse('checks')).toThrow();
  });

  it('accepts only FR-16 numeric Status Codes 0, 1, and 2', () => {
    expect([0, 1, 2].map((status) => StatusCodeSchema.parse(status))).toEqual([0, 1, 2]);
    for (const status of ['0', 'ok', -1, 3]) {
      expect(() => StatusCodeSchema.parse(status)).toThrow();
    }
  });

  it('accepts only the FR-6 Wait Reasons', () => {
    const waitReasons = [
      'gate_spec',
      'gate_plan',
      'gate_correct_course',
      'gate_escalation',
      'gate_push',
      'gate_confirm_action',
      'ask_human',
      'ci_running',
    ];

    expect(waitReasons.map((reason) => WaitReasonSchema.parse(reason))).toEqual(waitReasons);
    for (const reason of ['human', 'ci', 'lock', 'remote', 'run']) {
      expect(() => WaitReasonSchema.parse(reason)).toThrow();
    }
  });

  it('validates Gate kinds and kind-specific decisions', () => {
    const gates = [
      ['spec', ['approve', 'edit', 'reject']],
      ['plan', ['approve', 'edit', 'reject']],
      ['escalation', ['approve', 'edit', 'reject']],
      ['correct_course', ['approve', 'edit', 'reject']],
      ['push', ['approve', 'edit_walkthrough', 'edit_rework', 'reject']],
      ['ask_human', ['continue', 'escalate', 'edit_plan', 'stop']],
      ['confirm_action', ['approve', 'reject']],
    ] as const;

    for (const [kind, decisions] of gates) {
      expect(GateKindSchema.parse(kind)).toBe(kind);
      for (const decision of decisions) {
        expect(GateSchema.parse({ kind, decision })).toEqual({ kind, decision });
        expect(GateDecisionSchema.parse(decision)).toBe(decision);
      }
    }
    expect(() => GateSchema.parse({ kind: 'push', decision: 'edit' })).toThrow();
    expect(() => GateSchema.parse({ kind: 'confirm_action', decision: 'continue' })).toThrow();
    expect(GateSchema.parse({ kind: 'ask_human', decision: 'reopen_gate' })).toEqual({
      kind: 'ask_human',
      decision: 'reopen_gate',
    });
    expect(() => GateSchema.parse({ kind: 'unknown', decision: 'approve' })).toThrow();
    expect(() => GateSchema.parse({ kind: 'spec', decision: 'approve', extra: true })).toThrow();
  });

  it('accepts persona-raised, server-raised, and config_changed Ask Human reasons only', () => {
    const reasons = [
      'ticket_ambiguous',
      'spec_conflict',
      'plan_wrong',
      'ac_ambiguous',
      'escalation_cannot',
      'loop_checkpoint',
      'triage_anomaly',
      'unattributed_change',
      'artifact_changed',
      'record_invalid',
      'config_changed',
      'ci_no_result',
      'remote_diverged',
    ];

    expect(reasons.map((reason) => AskHumanReasonSchema.parse(reason))).toEqual(reasons);
    expect(() => AskHumanReasonSchema.parse('unknown_reason')).toThrow();
  });

  it('accepts each ErrorCode and rejects unregistered codes', () => {
    const codes = [
      'E_NO_CHANNEL',
      'E_DOC_INVALID',
      'E_NOT_AUTHORIZED',
      'E_STALE_RUN',
      'E_INVALID_TRANSITION',
      'E_RECORD_CORRUPT',
      'E_LOCK_HELD',
      'E_UNKNOWN_STAGE',
      'E_GRAPH_INVALID',
      'E_BAD_INPUT',
    ];

    expect(codes.map((code) => ErrorCodeSchema.parse(code))).toEqual(codes);
    expect(() => ErrorCodeSchema.parse('E_NOT_REAL')).toThrow();
  });

  it('validates all FR-7 counter groups and rejects unknown counters', () => {
    expect(CountersSchema.parse(counters)).toEqual(counters);
    expect(() =>
      CountersSchema.parse({ ...counters, ticket: { ...counters.ticket, retries: 1 } }),
    ).toThrow();
    expect(() =>
      CountersSchema.parse({
        ...counters,
        phase: { G1: { green: { attempts: -1, same_failure_runs: 0 } } },
      }),
    ).toThrow();
  });

  it('validates State with its Wave, Goal, Goal Phase cursor and strict nested keys', () => {
    expect(StateSchema.parse(state)).toEqual(state);
    expect(StateSchema.parse({ ...state, reopen_stage: 'spec' })).toMatchObject({
      reopen_stage: 'spec',
    });
    expect(() => StateSchema.parse({ ...state, reopen_stage: 'start' })).toThrow();
    expect(() => StateSchema.parse({ ...state, surprise: true })).toThrow();
    expect(() =>
      StateSchema.parse({
        ...state,
        cursor: { ...state.cursor, phase: 'missing' },
      }),
    ).toThrow();
    expect(
      ['pending', 'in_progress', 'checked', 'done'].map((status) => GoalStatusSchema.parse(status)),
    ).toEqual(['pending', 'in_progress', 'checked', 'done']);
    expect(() =>
      StateSchema.parse({
        ...state,
        cursor: { ...state.cursor, goals: { G1: 'blocked' } },
      }),
    ).toThrow();
    expect(() => StateSchema.parse({ ...state, waits: ['remote'] })).toThrow();
  });

  it('accepts the complete Event union and rejects unknown literals and keys', () => {
    for (const event of validEvents) {
      expect(EventSchema.parse(event)).toEqual(event);
    }
    expect(() => EventSchema.parse({ type: 'run_report', run_id: 'R-1', status: 'ok' })).toThrow();
    expect(() => EventSchema.parse({ type: 'check_result', result: 'unknown' })).toThrow();
    expect(() => EventSchema.parse({ type: 'start', extra: true })).toThrow();
    expect(() => EventSchema.parse({ type: 'unknown' })).toThrow();
  });

  it('accepts the complete Effect union and rejects unknown literals and keys', () => {
    for (const effect of validEffects) {
      expect(EffectSchema.parse(effect)).toEqual(effect);
    }
    expect(() => EffectSchema.parse({ type: 'wait', reason: 'remote' })).toThrow();
    expect(() => EffectSchema.parse({ type: 'end', stage: 'missing' })).toThrow();
    expect(() => EffectSchema.parse({ type: 'run_persona', run, extra: true })).toThrow();
    expect(() => EffectSchema.parse({ type: 'unknown' })).toThrow();
  });

  it('accepts a Run and rejects unknown Run keys', () => {
    expect(RunSchema.parse(run)).toEqual(run);
    expect(() => RunSchema.parse({ ...run, surprise: true })).toThrow();
  });

  it('builds and validates strict success and failure envelopes', () => {
    const success = ok({ stage: 'spec' });
    const failure = fail({ code: 'E_INVALID_TRANSITION', message: 'No matching row.' });

    expect(ToolEnvelopeSchema.parse(success)).toEqual(success);
    expect(ToolEnvelopeSchema.parse(failure)).toEqual(failure);
    expect(() => ToolEnvelopeSchema.parse({ ok: true, data: {}, extra: true })).toThrow();
    expect(() =>
      ToolEnvelopeSchema.parse({
        ok: false,
        error: { code: 'E_NOT_REAL', message: 'No.' },
      }),
    ).toThrow();
  });

  it('validates the persistent server record and its nested journal, timestamps, and hashes', () => {
    const record = {
      state,
      boot_id: 'boot-1',
      counters,
      next_ids: { run: 1 },
      pending: [
        { kind: 'push', key: 'R-1' },
        { kind: 'commit', key: 'R-2', done: true },
      ],
      last_advance: {
        run_id: 'R-3',
        status: 0,
        envelope: { ok: true, data: { state: { stage: 'spec' } } },
      },
      memlog_entries: 0,
      approved_versions: { spec: 'a'.repeat(64) },
      config_digest: 'b'.repeat(64),
      gate_records: [],
      run_reports: {},
      snapshots: {},
    };

    expect(RecordSchema.parse(record)).toMatchObject({ ...record, pending_gates: [] });
    expect(
      RecordSchema.parse({
        ...record,
        pending_gates: [
          { id: 'G-1', kind: 'spec', subject: 'requirements.md', channel: 'elicitation' },
          {
            id: 'G-2',
            kind: 'ask_human',
            subject: 'requirements.md',
            reason: 'artifact_changed',
            channel: 'tool_confirmation',
          },
        ],
      }).pending_gates,
    ).toHaveLength(2);
    expect(() => RecordSchema.parse({ ...record, gate_records: [{ id: 'GR-x' }] })).toThrow();
    expect(() => RecordSchema.parse({ ...record, pending_gates: [{ id: 'G-1' }] })).toThrow();
    expect(() => RecordSchema.parse({ ...record, surprise: true })).toThrow();
    expect(() => {
      const missingBootId = { ...record } as Record<string, unknown>;
      delete missingBootId.boot_id;
      RecordSchema.parse(missingBootId);
    }).toThrow();
    expect(() =>
      RecordSchema.parse({
        ...record,
        state: { ...state, runs: { 'R-1': { ...run, started_at: 'not-a-timestamp' } } },
      }),
    ).toThrow();
    expect(() => RecordSchema.parse({ ...record, config_digest: 'A'.repeat(64) })).toThrow();
    expect(() => RecordSchema.parse({ ...record, pending: [{ kind: 'push' }] })).toThrow();
    expect(() =>
      RecordSchema.parse({ ...record, pending: [{ kind: 'push', key: 'R-1', done: 'yes' }] }),
    ).toThrow();
    expect(() =>
      RecordSchema.parse({
        ...record,
        last_advance: {
          run_id: 'R-3',
          status: 0,
          envelope: { ok: false, error: { code: 'E_NOT_REAL', message: 'No.' } },
        },
      }),
    ).toThrow();
  });
});

const HEX_TREE = 'b'.repeat(40);
const HEX_HEAD = 'c'.repeat(40);
const endSnapshot = {
  id: HEX_TREE,
  head: HEX_HEAD,
  created_at: '2026-11-19T00:00:00.000Z',
  paths: ['src/a.ts'],
};
const commitFact = { sha: HEX_HEAD, tree: HEX_TREE };
const greenReport = {
  run_id: 'R-2',
  stage: 'implement:green',
  persona: 'implementer',
  status: 0,
  summary: 'Green.',
  result: { kind: 'green', goal: 'G1', scenario_ids: ['S1.1.1'], changed_paths: ['src/a.ts'] },
  commit: commitFact,
  end_snapshot: endSnapshot,
};
const discardPayload = { run_id: 'R-2', tree: HEX_TREE, ref: 'refs/agentflow/discard/R-2' };
const restorePayload = { run_id: 'R-2', snapshot: HEX_TREE, paths: ['src/a.ts'] };

describe('Run map, Run Report and journal payload contracts', () => {
  it('requires every Run to carry the boot id that issued it', () => {
    expect(RunSchema.parse(run)).toEqual(run);
    const withoutBoot: Record<string, unknown> = { ...run };
    delete withoutBoot.boot_id;
    expect(() => RunSchema.parse(withoutBoot)).toThrow(ZodError);
  });

  it('keeps active Runs only in a strict state.runs map keyed by Run id', () => {
    const parsed = StateSchema.parse({ stage: 'implement:green', waits: [], runs: { 'R-1': run } });
    expect(parsed.runs).toEqual({ 'R-1': run });
    expect(StateSchema.parse({ stage: 'spec', waits: [] }).runs).toEqual({});
    expect(() => StateSchema.parse({ stage: 'implement:green', waits: [], run })).toThrow(ZodError);
    expect(() =>
      StateSchema.parse({ stage: 'implement:green', waits: [], runs: { 'R-9': run } }),
    ).toThrow(ZodError);
  });

  it('accepts a status 0 implementation Report only with its commit and end Snapshot facts', () => {
    expect(RunReportSchema.parse(greenReport)).toEqual(greenReport);
    const withoutCommit: Record<string, unknown> = { ...greenReport };
    delete withoutCommit.commit;
    expect(() => RunReportSchema.parse(withoutCommit)).toThrow(ZodError);
    expect(() =>
      RunReportSchema.parse({ ...greenReport, commit: { sha: HEX_HEAD, tree: 'd'.repeat(40) } }),
    ).toThrow(ZodError);
    expect(() =>
      RunReportSchema.parse({ ...greenReport, result: { ...greenReport.result, kind: 'red' } }),
    ).toThrow(ZodError);
    expect(() => RunReportSchema.parse({ ...greenReport, unexpected: true })).toThrow(ZodError);
  });

  it('accepts a Red report that commits its tests with status 0, and a status 1 report without a commit', () => {
    const red = {
      run_id: 'R-3',
      stage: 'implement:red',
      persona: 'implementer',
      status: 0,
      result: {
        kind: 'red',
        goal: 'G1',
        scenario_ids: ['S1.1.1'],
        changed_paths: ['test/a.test.ts'],
      },
      commit: commitFact,
      end_snapshot: endSnapshot,
    };
    const blocked = {
      run_id: 'R-3',
      stage: 'implement:red',
      persona: 'implementer',
      status: 1,
      reason: 'Cannot read the Scenario list.',
    };

    expect(RunReportSchema.parse(red)).toEqual(red);
    expect(RunReportSchema.parse(blocked)).toEqual(blocked);
  });

  it('accepts generic journal rows and typed discard and restore payload rows', () => {
    const discardRow = { kind: 'discard_ref', key: 'E-2', done: false, payload: discardPayload };
    const restoreRow = {
      kind: 'restore_snapshot',
      key: 'E-3',
      done: false,
      payload: restorePayload,
    };

    expect(PendingEffectSchema.parse({ kind: 'push', key: 'E-1', done: false })).toEqual({
      kind: 'push',
      key: 'E-1',
      done: false,
    });
    expect(PendingEffectSchema.parse(discardRow)).toEqual(discardRow);
    expect(PendingEffectSchema.parse(restoreRow)).toEqual(restoreRow);
  });

  it('refuses a discard or restore row without its payload instead of guessing one', () => {
    expect(() =>
      PendingEffectSchema.parse({ kind: 'discard_ref', key: 'E-2', done: false }),
    ).toThrow(ZodError);
    expect(() =>
      PendingEffectSchema.parse({ kind: 'restore_snapshot', key: 'E-3', done: false }),
    ).toThrow(ZodError);
  });

  it('refuses payloads that are not literal git ids, refs or repo paths, and never restores .agentflow', () => {
    expect(() =>
      DiscardRefPayloadSchema.parse({ ...discardPayload, ref: 'refs/heads/main' }),
    ).toThrow(ZodError);
    expect(() =>
      RestoreSnapshotPayloadSchema.parse({ ...restorePayload, snapshot: 'not-a-tree' }),
    ).toThrow(ZodError);
    expect(() =>
      RestoreSnapshotPayloadSchema.parse({ ...restorePayload, paths: ['.agentflow/state.yml'] }),
    ).toThrow(ZodError);
    expect(() =>
      RestoreSnapshotPayloadSchema.parse({ ...restorePayload, paths: ['../outside.ts'] }),
    ).toThrow(ZodError);
    expect(() =>
      RestoreSnapshotPayloadSchema.parse({ ...restorePayload, paths: ['src/a.ts', 'src/a.ts'] }),
    ).toThrow(ZodError);
  });

  it('refuses a Record whose run_reports entry is filed under another Run id', () => {
    const record = {
      state: { stage: 'spec', waits: [] },
      boot_id: 'boot-1',
      counters,
      next_ids: {},
      pending: [],
      memlog_entries: 0,
      approved_versions: {},
      config_digest: 'a'.repeat(64),
      gate_records: [],
      run_reports: { 'R-2': greenReport },
      snapshots: {},
    };

    expect(RecordSchema.parse(record).run_reports).toEqual({ 'R-2': greenReport });
    expect(() => RecordSchema.parse({ ...record, run_reports: { 'R-9': greenReport } })).toThrow(
      ZodError,
    );
  });
});

describe('triage_result failure payload', () => {
  const triage = {
    type: 'triage_result',
    goal: 'G1',
    result: 'wrong_reason',
    payload: 'Bad import.',
  };

  it('accepts a triage_result carrying a valid shared failure', () => {
    const failure = { id: 'S1.1.1', file_path: 'test/a.test.ts', message: 'Cannot find module.' };

    expect(EventSchema.parse({ ...triage, failure })).toEqual({ ...triage, failure });
  });

  it('rejects a triage_result failure with a malformed field or an unknown key', () => {
    expect(() => EventSchema.parse({ ...triage, failure: { id: 5 } })).toThrow(ZodError);
    expect(() => EventSchema.parse({ ...triage, failure: { id: 'S1.1.1', stack: 'x' } })).toThrow(
      ZodError,
    );
  });
});

describe('intake schemas', () => {
  const ticketSnapshot = {
    key: 'PROJ-123',
    summary: 'Add login',
    description: 'Users sign in with email.',
    comments: [{ id: '10001', author: 'Ada', text: 'Looks good.' }],
    links: [{ key: 'PROJ-99', type: 'blocks', direction: 'outward' }],
    attachments: [{ id: '20001', filename: 'mock.png', mime_type: 'image/png', size: 2048 }],
    linked_issues: [{ key: 'PROJ-99', summary: 'Session store', description: 'Short sessions.' }],
    external_urls: ['https://example.com/spec'],
  };

  it('adds the intake error codes E_CONFIG_INVALID, E_CREDENTIALS_MISSING and E_REMOTE_FAILED', () => {
    const codes = ['E_CONFIG_INVALID', 'E_CREDENTIALS_MISSING', 'E_REMOTE_FAILED'];

    expect(codes.map((code) => ErrorCodeSchema.parse(code))).toEqual(codes);
  });

  it('accepts a complete Ticket snapshot as written to ticket.json', () => {
    expect(TicketSnapshotSchema.parse(ticketSnapshot)).toEqual(ticketSnapshot);
    expect(
      TicketSnapshotSchema.parse({ ...ticketSnapshot, description: '', comments: [] }),
    ).toMatchObject({ description: '', comments: [] });
  });

  it('rejects a Ticket snapshot with an unknown key', () => {
    expect(() => TicketSnapshotSchema.parse({ ...ticketSnapshot, token: 'x' })).toThrow(ZodError);
  });

  it('rejects a Ticket snapshot without a summary', () => {
    expect(() => TicketSnapshotSchema.parse({ ...ticketSnapshot, summary: undefined })).toThrow(
      ZodError,
    );
  });

  it('rejects a comment without an id', () => {
    expect(() =>
      TicketSnapshotSchema.parse({
        ...ticketSnapshot,
        comments: [{ author: 'Ada', text: 'No id here.' }],
      }),
    ).toThrow(ZodError);
  });
});

describe('B7 Batch A: Review Bundle, result, Handoff and escalation contracts', () => {
  const reviewBundle = { run_id: 'R-10', goal: 'G1', path: 'review-bundle-1.md' };
  const recordWithoutBatchA = {
    state: { stage: 'validate', waits: [] },
    boot_id: 'boot-1',
    counters,
    next_ids: {},
    pending: [],
    memlog_entries: 0,
    approved_versions: {},
    config_digest: 'a'.repeat(64),
    gate_records: [],
    run_reports: {},
    snapshots: {},
  };
  const handoff = {
    id: 'H-1',
    run_id: 'R-20',
    reason: 'stuck',
    attempts: ['The Red test cannot import ./ticket.'],
    ask: 'Decide whether ./ticket is part of the Spec.',
    constraints: ['Do not change the Plan.'],
    persona: 'implementer',
    model: 'model-high-1',
    goal: 'G1',
    phase: 'green',
    scenario_ids: ['S1.1.1'],
    files: ['src/ticket.ts'],
    counters: { attempts: 2, same_failure_runs: 1 },
    discard_refs: ['refs/agentflow/discard/R-20'],
    role_prompt_path: 'agentflow/prompts/implementer.md',
  };

  it('validates a Review Bundle fact, with optional shared ACs for a split bundle', () => {
    const split = {
      ...reviewBundle,
      run_id: 'R-11',
      path: 'review-bundle-2.md',
      shares_acs: ['AC-1'],
    };

    expect(ReviewBundleFactSchema.parse(reviewBundle)).toEqual(reviewBundle);
    expect(ReviewBundleFactSchema.parse(split)).toEqual(split);
    expect(() => ReviewBundleFactSchema.parse({ ...reviewBundle, goal: 'Goal1' })).toThrow(
      ZodError,
    );
    expect(() => ReviewBundleFactSchema.parse({ ...reviewBundle, shares_acs: ['AC-x'] })).toThrow(
      ZodError,
    );
    expect(() => ReviewBundleFactSchema.parse({ ...reviewBundle, path: '' })).toThrow(ZodError);
    expect(() => ReviewBundleFactSchema.parse({ ...reviewBundle, extra: true })).toThrow(ZodError);
  });

  it('files each Review Bundle under its own Run id in the record and defaults the map to empty', () => {
    const filed = { ...recordWithoutBatchA, review_bundles: { 'R-10': reviewBundle } };

    expect(RecordSchema.parse(filed).review_bundles).toEqual({ 'R-10': reviewBundle });
    expect(RecordSchema.parse(recordWithoutBatchA).review_bundles).toEqual({});
    expect(() =>
      RecordSchema.parse({ ...filed, review_bundles: { 'R-99': reviewBundle } }),
    ).toThrow(ZodError);
  });

  it('accepts a Reviewer result with one entry per AC and a named gap for every non-met verdict', () => {
    const result = [
      {
        ac_id: 'AC-1',
        verdict: 'met',
        evidence: 'src/ticket.ts:12 returns the Ticket; test/ticket.test.ts:8 asserts it.',
      },
      {
        ac_id: 'AC-2',
        verdict: 'partial',
        evidence: 'src/ticket.ts:30 handles the happy path only.',
        gaps: ['No branch for an empty Ticket in src/ticket.ts.'],
      },
    ];

    expect(ReviewerResultSchema.parse(result)).toEqual(result);
  });

  it('refuses a Reviewer entry that is not met but names no gap', () => {
    expect(() =>
      ReviewerResultSchema.parse([
        { ac_id: 'AC-2', verdict: 'missing', evidence: 'src/ticket.ts' },
      ]),
    ).toThrow(ZodError);
    expect(() =>
      ReviewerResultSchema.parse([
        { ac_id: 'AC-2', verdict: 'partial', evidence: 'src/ticket.ts', gaps: [] },
      ]),
    ).toThrow(ZodError);
  });

  it('refuses evidence that is the bare phrase "tests pass", in any letter case, for any verdict', () => {
    for (const evidence of ['tests pass', 'Tests Pass', '  TESTS PASS  ']) {
      expect(() =>
        ReviewerResultSchema.parse([{ ac_id: 'AC-1', verdict: 'met', evidence }]),
      ).toThrow(ZodError);
    }
  });

  it('refuses an empty Reviewer result and a verdict outside met, partial and missing', () => {
    expect(() => ReviewerResultSchema.parse([])).toThrow(ZodError);
    expect(() =>
      ReviewerResultSchema.parse([{ ac_id: 'AC-1', verdict: 'pass', evidence: 'src/a.ts' }]),
    ).toThrow(ZodError);
  });

  it('accepts a Synthesizer verdict per Goal and refuses a verdict outside pass and fail', () => {
    const verdicts = [
      { goal_id: 'G1', verdict: 'pass', gaps: [] },
      {
        goal_id: 'G2',
        verdict: 'fail',
        gaps: ['AC-2: no branch for an empty Ticket.'],
        per_ac: [
          {
            ac_id: 'AC-2',
            resolution:
              'R-11 says partial and R-12 says met; the stricter verdict, partial, stands.',
          },
        ],
      },
    ];

    expect(SynthesizerResultSchema.parse(verdicts)).toEqual(verdicts);
    expect(() =>
      SynthesizerResultSchema.parse([{ goal_id: 'G1', verdict: 'partial', gaps: [] }]),
    ).toThrow(ZodError);
    expect(() =>
      SynthesizerResultSchema.parse([{ goal_id: 'Goal1', verdict: 'pass', gaps: [] }]),
    ).toThrow(ZodError);
  });

  it('accepts a complete Handoff and refuses an unknown reason, an empty ask, or an unknown key', () => {
    expect(HandoffSchema.parse(handoff)).toEqual(handoff);
    expect(HandoffSchema.parse({ ...handoff, reason: 'cross_module' })).toMatchObject({
      reason: 'cross_module',
    });
    expect(() => HandoffSchema.parse({ ...handoff, reason: 'tired' })).toThrow(ZodError);
    expect(() => HandoffSchema.parse({ ...handoff, ask: '' })).toThrow(ZodError);
    expect(() => HandoffSchema.parse({ ...handoff, surprise: true })).toThrow(ZodError);
  });

  it('files each Handoff under its own H-n id in the record and defaults the map to empty', () => {
    const filed = { ...recordWithoutBatchA, handoffs: { 'H-1': handoff } };

    expect(RecordSchema.parse(filed).handoffs).toEqual({ 'H-1': handoff });
    expect(RecordSchema.parse(recordWithoutBatchA).handoffs).toEqual({});
    expect(() => RecordSchema.parse({ ...filed, handoffs: { 'H-2': handoff } })).toThrow(ZodError);
  });

  it('accepts an escalation result with status resolved, partial or cannot, and a non-empty summary', () => {
    const resolved = {
      status: 'resolved',
      summary: 'Added the empty-Ticket branch.',
      files_changed: ['src/ticket.ts'],
      follow_ups: ['Add a regression for the empty Ticket.'],
    };

    expect(EscalationResultSchema.parse(resolved)).toEqual(resolved);
    expect(
      EscalationResultSchema.parse({
        status: 'cannot',
        summary: 'Spec conflict.',
        files_changed: [],
      }),
    ).toMatchObject({ status: 'cannot' });
    expect(() => EscalationResultSchema.parse({ ...resolved, status: 'done' })).toThrow(ZodError);
    expect(() => EscalationResultSchema.parse({ ...resolved, summary: '' })).toThrow(ZodError);
  });

  it('accepts the escalation_run Stage and the dispatch Event and Effect shapes', () => {
    const reviewerRun = { id: 'R-1', stage: 'validate', persona: 'reviewer', boot_id: 'boot-1' };
    const otherReviewerRun = { ...reviewerRun, id: 'R-2' };

    expect(StageSchema.parse('escalation_run')).toBe('escalation_run');
    expect(EventSchema.parse({ type: 'validate_dispatch', bundle_count: 2 })).toEqual({
      type: 'validate_dispatch',
      bundle_count: 2,
    });
    expect(EventSchema.parse({ type: 'synthesize_dispatch' })).toEqual({
      type: 'synthesize_dispatch',
    });
    for (const bundle_count of [0, -1, 1.5]) {
      expect(() => EventSchema.parse({ type: 'validate_dispatch', bundle_count })).toThrow(
        ZodError,
      );
    }
    expect(() => EventSchema.parse({ type: 'synthesize_dispatch', extra: true })).toThrow(ZodError);
    expect(
      EffectSchema.parse({ type: 'run_personas', runs: [reviewerRun, otherReviewerRun] }),
    ).toEqual({ type: 'run_personas', runs: [reviewerRun, otherReviewerRun] });
    expect(() => EffectSchema.parse({ type: 'run_personas', runs: [reviewerRun] })).toThrow(
      ZodError,
    );
  });

  it('requires the escalation Persona Run, not the escalation Gate, to commit its status 0 report', () => {
    const escalationReport = {
      run_id: 'R-30',
      stage: 'escalation_run',
      persona: 'escalation',
      status: 0,
      summary: 'Resolved.',
      result: {
        kind: 'escalation',
        entry: { status: 'resolved', summary: 'Resolved.', files_changed: ['src/ticket.ts'] },
      },
      commit: commitFact,
      end_snapshot: endSnapshot,
    };
    const withoutCommit: Record<string, unknown> = { ...escalationReport };
    delete withoutCommit.commit;
    delete withoutCommit.end_snapshot;

    expect(RunReportSchema.parse(escalationReport)).toEqual(escalationReport);
    expect(() => RunReportSchema.parse(withoutCommit)).toThrow(ZodError);
  });

  const reviewerEntries = [
    { ac_id: 'AC-1', verdict: 'met', evidence: 'src/ticket.ts:12 returns the Ticket.' },
    {
      ac_id: 'AC-2',
      verdict: 'missing',
      evidence: 'src/ticket.ts has no empty-Ticket branch.',
      gaps: ['No branch for an empty Ticket in src/ticket.ts.'],
    },
  ];
  const reviewerReport = {
    run_id: 'R-40',
    stage: 'validate',
    persona: 'reviewer',
    status: 0,
    summary: 'Reviewed G1.',
    result: { kind: 'reviewer', entries: reviewerEntries },
  };

  it('accepts a Reviewer run_report whose result is the entries list, and stores it under its Run id', () => {
    expect(RunReportSchema.parse(reviewerReport)).toEqual(reviewerReport);

    const stored = RecordSchema.parse({
      ...recordWithoutBatchA,
      run_reports: { 'R-40': reviewerReport },
    });
    expect(stored.run_reports).toEqual({ 'R-40': reviewerReport });
  });

  it('accepts a Synthesizer run_report under validate and an escalation run_report under escalation_run', () => {
    const synthesizerReport = {
      run_id: 'R-41',
      stage: 'validate',
      persona: 'synthesizer',
      status: 0,
      result: {
        kind: 'synthesizer',
        entries: [{ goal_id: 'G1', verdict: 'pass', gaps: [] }],
      },
    };
    const escalation = {
      run_id: 'R-42',
      stage: 'escalation_run',
      persona: 'escalation',
      status: 1,
      result: {
        kind: 'escalation',
        entry: { status: 'partial', summary: 'Half done.', files_changed: ['src/ticket.ts'] },
      },
    };

    expect(RunReportSchema.parse(synthesizerReport)).toEqual(synthesizerReport);
    expect(RunReportSchema.parse(escalation)).toEqual(escalation);
  });

  it('refuses a result kind that the report Stage does not host', () => {
    // Status 1 carries no commit, so each refusal below is the kind-to-Stage check alone.
    const reviewerOnRed = {
      run_id: 'R-43',
      stage: 'implement:red',
      persona: 'implementer',
      status: 1,
      result: { kind: 'reviewer', entries: reviewerEntries },
    };
    const greenOnValidate = {
      run_id: 'R-44',
      stage: 'validate',
      persona: 'reviewer',
      status: 1,
      result: { kind: 'green', goal: 'G1', scenario_ids: [], changed_paths: [] },
    };
    const reviewerOnEscalation = {
      run_id: 'R-45',
      stage: 'escalation_run',
      persona: 'escalation',
      status: 1,
      result: { kind: 'reviewer', entries: reviewerEntries },
    };

    expect(() => RunReportSchema.parse(reviewerOnRed)).toThrow(ZodError);
    expect(() => RunReportSchema.parse(greenOnValidate)).toThrow(ZodError);
    expect(() => RunReportSchema.parse(reviewerOnEscalation)).toThrow(ZodError);
  });

  it('applies each kind its own rules, so a Reviewer entry with no gap or a foreign shape is refused', () => {
    const entryWithoutGap = [{ ac_id: 'AC-2', verdict: 'partial', evidence: 'src/ticket.ts' }];

    expect(() =>
      RunReportSchema.parse({
        ...reviewerReport,
        result: { kind: 'reviewer', entries: entryWithoutGap },
      }),
    ).toThrow(ZodError);
    expect(() =>
      RunReportSchema.parse({
        ...reviewerReport,
        result: { kind: 'escalation', entries: reviewerEntries },
      }),
    ).toThrow(ZodError);
  });

  it('accepts a reviewer_report event carrying only its Run id and status code', () => {
    expect(EventSchema.parse({ type: 'reviewer_report', run_id: 'R-40', status: 0 })).toEqual({
      type: 'reviewer_report',
      run_id: 'R-40',
      status: 0,
    });
    expect(() => EventSchema.parse({ type: 'reviewer_report', run_id: 'R-40', status: 3 })).toThrow(
      ZodError,
    );
    expect(() => EventSchema.parse({ type: 'reviewer_report', status: 0 })).toThrow(ZodError);
  });
});
