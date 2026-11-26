import { z } from 'zod';

export const GoalPhaseSchema = z.enum(['red', 'triage', 'green', 'refactor']);
const goalPhaseStage = (phase: (typeof GoalPhaseSchema.options)[number]) =>
  `implement:${phase}` as const;

export const StageSchema = z.enum([
  'start',
  'spec',
  'plan',
  ...GoalPhaseSchema.options.map(goalPhaseStage),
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
]);
export type Stage = z.infer<typeof StageSchema>;

export type GoalPhase = z.infer<typeof GoalPhaseSchema>;

export const GoalStatusSchema = z.enum(['pending', 'in_progress', 'checked', 'done']);
export type GoalStatus = z.infer<typeof GoalStatusSchema>;

export const WaitReasonSchema = z.enum([
  'gate_spec',
  'gate_plan',
  'gate_correct_course',
  'gate_escalation',
  'gate_push',
  'gate_confirm_action',
  'ask_human',
  'ci_running',
]);
export type WaitReason = z.infer<typeof WaitReasonSchema>;

export const StatusCodeSchema = z.union([z.literal(0), z.literal(1), z.literal(2)]);
export type StatusCode = z.infer<typeof StatusCodeSchema>;

export const GateKindSchema = z.enum([
  'spec',
  'plan',
  'correct_course',
  'escalation',
  'push',
  'ask_human',
  'confirm_action',
]);
export type GateKind = z.infer<typeof GateKindSchema>;

const decisionsByGate = {
  spec: ['approve', 'edit', 'reject'],
  plan: ['approve', 'edit', 'reject'],
  correct_course: ['approve', 'edit', 'reject'],
  escalation: ['approve', 'edit', 'reject'],
  push: ['approve', 'edit_walkthrough', 'edit_rework', 'reject'],
  ask_human: ['continue', 'escalate', 'edit_plan', 'stop', 'reopen_gate'],
  confirm_action: ['approve', 'reject'],
} as const satisfies { [K in GateKind]: readonly string[] };

export const GateDecisionSchema = z.enum([...new Set(Object.values(decisionsByGate).flat())]);
export type GateDecision = z.infer<typeof GateDecisionSchema>;

export const GateSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('spec'), decision: z.enum(decisionsByGate.spec) }).strict(),
  z.object({ kind: z.literal('plan'), decision: z.enum(decisionsByGate.plan) }).strict(),
  z
    .object({ kind: z.literal('correct_course'), decision: z.enum(decisionsByGate.correct_course) })
    .strict(),
  z
    .object({ kind: z.literal('escalation'), decision: z.enum(decisionsByGate.escalation) })
    .strict(),
  z.object({ kind: z.literal('push'), decision: z.enum(decisionsByGate.push) }).strict(),
  z.object({ kind: z.literal('ask_human'), decision: z.enum(decisionsByGate.ask_human) }).strict(),
  z
    .object({ kind: z.literal('confirm_action'), decision: z.enum(decisionsByGate.confirm_action) })
    .strict(),
]);
export type Gate = z.infer<typeof GateSchema>;

export const AskHumanReasonSchema = z.enum([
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
]);
export type AskHumanReason = z.infer<typeof AskHumanReasonSchema>;

export const ErrorCodeSchema = z.enum([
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
  'E_GIT_FAILED',
  'E_TREE_DIRTY',
  'E_PROTECTED_BRANCH',
  'E_CONFIG_INVALID',
  'E_CREDENTIALS_MISSING',
  'E_REMOTE_FAILED',
  'E_TICKET_ACTIVE',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

const NonNegativeCountSchema = z.number().int().nonnegative();
const PhaseCounterSchema = z
  .object({ attempts: NonNegativeCountSchema, same_failure_runs: NonNegativeCountSchema })
  .strict();
const GoalCounterSchema = z
  .object({ validation_rounds: NonNegativeCountSchema, escalations: NonNegativeCountSchema })
  .strict();
const TicketCounterSchema = z
  .object({ patch_loops: NonNegativeCountSchema, ask_human: NonNegativeCountSchema })
  .strict();
const GateCounterSchema = z.object({ edit_rounds: NonNegativeCountSchema }).strict();

export const CountersSchema = z
  .object({
    phase: z.record(z.string().min(1), z.partialRecord(GoalPhaseSchema, PhaseCounterSchema)),
    goal: z.record(z.string().min(1), GoalCounterSchema),
    ticket: TicketCounterSchema,
    gate: z.partialRecord(GateKindSchema, GateCounterSchema),
  })
  .strict();
export type Counters = z.infer<typeof CountersSchema>;

const IsoTimestampSchema = z.string().datetime({ offset: true });
const IdPattern = {
  acceptanceCriterion: /^AC-\d+$/,
  goal: /^G\d+$/,
  item: /^\d+$/,
  scenario: /^S\d+\.\d+\.\d+$/,
  gateRecord: /^GR-\d+$/,
} as const;
const GivenWhenThenSchema = z.object({
  given: z.string().min(1),
  when: z.string().min(1),
  then: z.string().min(1),
});
const SourceTagSchema = z
  .string()
  .regex(
    /^(?:description|comment:[A-Za-z0-9_-]+|link:[A-Z][A-Z0-9_]+-\d+|assumption|assumption_accepted|user)$/,
  );
const StrictGivenWhenThenSchema = GivenWhenThenSchema.strict();
const AcceptanceCriterionSchema = StrictGivenWhenThenSchema.extend({
  id: z.string().regex(IdPattern.acceptanceCriterion),
  source: z.array(SourceTagSchema).length(1),
}).strict();
const ScenarioIdSchema = z.string().regex(IdPattern.scenario);
const ScenarioSchema = StrictGivenWhenThenSchema.extend({
  id: ScenarioIdSchema,
  tag: z.enum(['new', 'change', 'existing']),
  assertion: z.string().min(1),
}).strict();

export const SpecSchema = z
  .object({
    acs: z.array(AcceptanceCriterionSchema),
    out_of_scope: z.array(z.string()),
  })
  .strict()
  .superRefine(({ acs }, context) => {
    const ids = acs.map(({ id }) => id);
    if (new Set(ids).size !== ids.length) {
      context.addIssue({
        code: 'custom',
        path: ['acs'],
        message: 'Acceptance Criterion IDs must be unique.',
      });
    }
  });
export type Spec = z.infer<typeof SpecSchema>;

export const ChecklistItemSchema = z
  .object({
    id: z.string().regex(IdPattern.item),
    description: z.string().min(1),
    scenarios: z.array(ScenarioSchema).min(1),
  })
  .strict();
export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;

export const GoalSchema = z
  .object({
    id: z.string().regex(IdPattern.goal),
    acs: z.array(z.string().regex(IdPattern.acceptanceCriterion)).min(1),
    depends_on: z.array(z.string().regex(IdPattern.goal)),
    parallel_group: z.string().min(1),
    files: z.array(z.string().min(1)),
    items: z.array(ChecklistItemSchema),
    status: z.enum(['pending', 'in_progress', 'done']),
  })
  .strict();
export type Goal = z.infer<typeof GoalSchema>;

export const PlanSchema = z
  .object({ goals: z.array(GoalSchema) })
  .strict()
  .superRefine(({ goals }, context) => {
    const goalIds = goals.map(({ id }) => id);
    if (new Set(goalIds).size !== goalIds.length) {
      context.addIssue({ code: 'custom', path: ['goals'], message: 'Goal IDs must be unique.' });
    }
    const itemIds = goals.flatMap(({ id, items }) => items.map((item) => `${id}.${item.id}`));
    if (new Set(itemIds).size !== itemIds.length) {
      context.addIssue({
        code: 'custom',
        path: ['goals'],
        message: 'Checklist Item IDs must be unique per Goal.',
      });
    }
    const scenarioIds = goals.flatMap(({ id, items }) =>
      items.flatMap(({ id: itemId, scenarios }) =>
        scenarios.map(({ id: scenarioId }) => ({
          id: scenarioId,
          prefix: `S${id.slice(1)}.${itemId}.`,
        })),
      ),
    );
    const seen = new Set<string>();
    for (const scenario of scenarioIds) {
      if (!scenario.id.startsWith(scenario.prefix)) {
        context.addIssue({
          code: 'custom',
          path: ['goals'],
          message: `Scenario ${scenario.id} does not match its Goal and Checklist Item.`,
        });
      }
      if (seen.has(scenario.id)) {
        context.addIssue({
          code: 'custom',
          path: ['goals'],
          message: `Scenario ID ${scenario.id} must be unique.`,
        });
      }
      seen.add(scenario.id);
    }
  });
export type Plan = z.infer<typeof PlanSchema>;

const GoalChangeSchema = z
  .object({
    id: z.string().regex(IdPattern.goal),
    acs: z.array(z.string().regex(IdPattern.acceptanceCriterion)).min(1).optional(),
    depends_on: z.array(z.string().regex(IdPattern.goal)).optional(),
    parallel_group: z.string().min(1).optional(),
    files: z.array(z.string().min(1)).optional(),
    status: z.enum(['pending', 'in_progress', 'done']).optional(),
  })
  .strict();
const ChecklistItemChangeSchema = z
  .object({
    id: z.string().regex(IdPattern.item),
    description: z.string().min(1).optional(),
    scenarios: z.array(ScenarioSchema).min(1).optional(),
  })
  .strict();
export const PatchPlanSchema = z
  .object({
    add: z
      .object({
        goals: z.array(GoalSchema),
        items: z.array(ChecklistItemSchema),
        scenarios: z.array(ScenarioSchema),
      })
      .strict(),
    change: z
      .object({
        goals: z.array(GoalChangeSchema),
        items: z.array(ChecklistItemChangeSchema),
        scenarios: z.array(ScenarioSchema),
      })
      .strict(),
  })
  .strict();
export type PatchPlan = z.infer<typeof PatchPlanSchema>;

export const CorrectCourseSchema = z
  .object({
    affected: z.array(z.string().regex(/^(?:AC-\d+|G\d+)$/)).min(1),
    evidence: z.string().min(1),
    change: z.string().min(1),
  })
  .strict();
export type CorrectCourse = z.infer<typeof CorrectCourseSchema>;

export const RunSchema = z
  .object({
    id: z.string().min(1),
    stage: StageSchema,
    persona: z.string().min(1),
    started_at: IsoTimestampSchema.optional(),
  })
  .strict();
export type Run = z.infer<typeof RunSchema>;

const RunReportEventSchema = z
  .object({
    type: z.literal('run_report'),
    run_id: z.string().min(1),
    status: StatusCodeSchema,
    summary: z.string().optional(),
    reason: z.string().optional(),
    failure: z
      .object({
        id: z.string().optional(),
        file_path: z.string().optional(),
        message: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const EventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start') }).strict(),
  z
    .object({
      type: z.literal('start_ticket'),
      ticket_key: z.string().min(1),
      restart: z.boolean().optional(),
    })
    .strict(),
  RunReportEventSchema,
  z.object({ type: z.literal('gate_decision'), gate: GateSchema }).strict(),
  z
    .object({ type: z.literal('ask_human'), reason: AskHumanReasonSchema, evidence: z.string() })
    .strict(),
  z.object({ type: z.literal('check_result'), result: z.enum(['pass', 'fail']) }).strict(),
  z
    .object({
      type: z.literal('triage_result'),
      goal: z.string().min(1),
      result: z.enum(['none', 'wrong_reason', 'other_anomaly']),
      payload: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('escalation_result'),
      result: z.enum(['resolved', 'partial', 'cannot']),
    })
    .strict(),
  z
    .object({
      type: z.literal('trace_result'),
      gap: z.boolean(),
      goals: z.array(z.string().min(1)),
    })
    .strict(),
  z
    .object({
      type: z.literal('validate_result'),
      result: z.enum(['met', 'partial', 'missing']),
      goals: z.array(z.string().min(1)),
    })
    .strict(),
  z
    .object({
      type: z.literal('ci_result'),
      result: z.enum(['success', 'failure', 'cancelled', 'timed_out', 'no_run', 'max_wait']),
    })
    .strict(),
  z.object({ type: z.literal('stop_ticket') }).strict(),
  z.object({ type: z.literal('skip_ticket') }).strict(),
  z.object({ type: z.literal('restart_ticket') }).strict(),
  z
    .object({
      type: z.literal('head_check'),
      head: z.string().optional(),
      validated_head: z.string().optional(),
    })
    .strict(),
  z
    .object({ type: z.literal('planner_output'), result: z.enum(['patch_plan', 'correct_course']) })
    .strict(),
  z.object({ type: z.literal('wait_resolved'), reason: WaitReasonSchema }).strict(),
]);
export type Event = z.infer<typeof EventSchema>;

const GoalCursorSchema = z
  .object({
    wave: z.number().int().positive(),
    goal: z.string().min(1),
    phase: GoalPhaseSchema,
    goals: z.record(z.string().min(1), GoalStatusSchema),
  })
  .strict();

const LastReportSchema = z
  .object({
    run_id: z.string().min(1),
    status: StatusCodeSchema,
    summary: z.string().optional(),
    reason: z.string().optional(),
    failure: z.record(z.string(), z.unknown()).optional(),
    row_id: z.string().min(1),
    effects: z.array(z.unknown()),
  })
  .strict();

export const StateSchema = z
  .object({
    stage: StageSchema,
    run: RunSchema.optional(),
    cursor: GoalCursorSchema.optional(),
    waits: z.array(WaitReasonSchema).default([]),
    counters: CountersSchema.optional(),
    last_report: LastReportSchema.optional(),
    last_failure_signature: z.string().optional(),
    previous_stage: StageSchema.optional(),
    pending_action: z.enum(['stop', 'skip', 'restart']).optional(),
    validated_head: z.string().optional(),
    head: z.string().optional(),
    ticket_key: z.string().optional(),
    checkpoint_n: z.number().int().positive().optional(),
    config: z
      .object({ checkpoint: z.object({ n: z.number().int().positive() }).strict() })
      .strict()
      .optional(),
    spec_or_plan: z.enum(['spec', 'plan']).optional(),
    reopen_stage: z.enum(['spec', 'plan', 'correct_course']).optional(),
    stopped_reason: z.string().min(1).optional(),
  })
  .strict();
export type State = z.infer<typeof StateSchema>;

const RecordHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

const GateChannelSchema = z.enum(['elicitation', 'tool_confirmation', 'cli']);

export const GateRecordSchema = z
  .object({
    id: z.string().regex(IdPattern.gateRecord),
    kind: GateKindSchema,
    decision: GateDecisionSchema,
    channel: GateChannelSchema,
    channel_ref: z.string().min(1),
    timestamp: IsoTimestampSchema,
    shown_digest: z.string().regex(/^[0-9a-f]{64}$/),
    subject_digest: z.string().regex(/^[0-9a-f]{64}$/),
    note: z.string().optional(),
  })
  .strict()
  .superRefine(({ kind, decision }, context) => {
    if (!(decisionsByGate[kind] as readonly string[]).includes(decision)) {
      context.addIssue({
        code: 'custom',
        path: ['decision'],
        message: `Invalid decision for ${kind}.`,
      });
    }
  });
export type GateRecord = z.infer<typeof GateRecordSchema>;

export const PendingGateSchema = z
  .object({
    id: z.string().min(1),
    kind: GateKindSchema,
    subject: z.string().min(1),
    reason: AskHumanReasonSchema.optional(),
    channel: GateChannelSchema,
  })
  .strict();
export type PendingGate = z.infer<typeof PendingGateSchema>;

export const PendingEffectSchema = z
  .object({
    kind: z.string().min(1),
    key: z.string().min(1),
    done: z.boolean().optional(),
  })
  .strict();

const SnapshotSchema = z
  .object({
    id: z.string().min(1).optional(),
    head: z.string().min(1).optional(),
    created_at: IsoTimestampSchema.optional(),
    paths: z.array(z.string()),
  })
  .strict();

/**
 * A Jira issue key such as `PROJ-123`: a project key (an uppercase letter, then uppercase letters,
 * digits or underscores, two characters at least), a dash and a number. `git/repo.ts` and
 * `workspace/paths.ts` repeat this pattern because the import graph (AD-10) lets neither import
 * from `engine/`; change all of them together.
 */
export const TicketKeySchema = z.string().regex(/^[A-Z][A-Z0-9_]+-\d+$/);

/** One Ticket as listed by the Jira source: enough to choose it, nothing more. */
export const TicketSummarySchema = z
  .object({ key: TicketKeySchema, summary: z.string().min(1) })
  .strict();
export type TicketSummary = z.infer<typeof TicketSummarySchema>;

/** The `ticket.json` Ticket snapshot written at `start_ticket` (FR-2). External URLs are listed, never fetched. */
export const TicketSnapshotSchema = z
  .object({
    key: TicketKeySchema,
    summary: z.string().min(1),
    description: z.string(),
    comments: z.array(
      z.object({ id: z.string().min(1), author: z.string(), text: z.string() }).strict(),
    ),
    links: z.array(
      z
        .object({
          key: TicketKeySchema,
          type: z.string().min(1),
          direction: z.enum(['inward', 'outward']),
        })
        .strict(),
    ),
    attachments: z.array(
      z
        .object({
          id: z.string().min(1),
          filename: z.string().min(1),
          mime_type: z.string(),
          size: z.number().int().nonnegative(),
        })
        .strict(),
    ),
    linked_issues: z.array(
      z.object({ key: TicketKeySchema, summary: z.string(), description: z.string() }).strict(),
    ),
    external_urls: z.array(z.string().min(1)),
  })
  .strict();
export type TicketSnapshot = z.infer<typeof TicketSnapshotSchema>;

export const ToolErrorSchema = z
  .object({
    code: ErrorCodeSchema,
    message: z.string().min(1),
    details: z.array(z.unknown()).optional(),
  })
  .strict();

export const ToolEnvelopeSchema = z.union([
  z.object({ ok: z.literal(true), data: z.unknown() }).strict(),
  z.object({ ok: z.literal(false), error: ToolErrorSchema }).strict(),
]);

const LastAdvanceSchema = z
  .object({
    run_id: z.string().min(1),
    status: StatusCodeSchema,
    envelope: ToolEnvelopeSchema,
  })
  .strict();

export const RecordSchema = z
  .object({
    state: StateSchema,
    boot_id: z.string().min(1),
    last_advance: LastAdvanceSchema.optional(),
    counters: CountersSchema,
    next_ids: z.record(z.string().min(1), z.number().int().nonnegative()),
    pending: z.array(PendingEffectSchema),
    memlog_entries: z.number().int().nonnegative(),
    approved_versions: z.record(z.string().min(1), RecordHashSchema),
    config_digest: RecordHashSchema,
    gate_records: z.array(GateRecordSchema),
    pending_gates: z.array(PendingGateSchema).default([]),
    run_reports: z.record(z.string().min(1), z.unknown()),
    snapshots: z.record(z.string().min(1), SnapshotSchema),
  })
  .strict();
export type ServerRecord = z.infer<typeof RecordSchema>;

export const EffectSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('run_persona'), run: RunSchema }).strict(),
  z
    .object({
      type: z.literal('open_gate'),
      kind: GateKindSchema,
      reason: AskHumanReasonSchema.optional(),
    })
    .strict(),
  z.object({ type: z.literal('run_tool'), tool: z.string().min(1) }).strict(),
  z.object({ type: z.literal('wait'), reason: WaitReasonSchema }).strict(),
  z.object({ type: z.literal('end'), stage: StageSchema }).strict(),
]);
export type Effect = z.infer<typeof EffectSchema>;

export type ToolEnvelope<T = unknown> =
  { ok: true; data: T } | { ok: false; error: z.infer<typeof ToolErrorSchema> };

export function ok<T>(data: T): ToolEnvelope<T> {
  return { ok: true, data };
}

export function fail(error: z.input<typeof ToolErrorSchema>): ToolEnvelope<never> {
  return { ok: false, error: ToolErrorSchema.parse(error) };
}
