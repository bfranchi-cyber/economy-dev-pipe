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
  'escalation_run',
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
  ask_human: ['continue', 'escalate', 'edit_plan', 'stop', 'reopen_gate', 'strengthen_test'],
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

/** A git object id: a lowercase SHA-1 (40 hex) or SHA-256 (64 hex) name. */
export const GitObjectIdSchema = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);

function isLiteralRepoPath(path: string): boolean {
  if (path.startsWith('/') || path.startsWith(':') || /^[A-Za-z]:/.test(path)) return false;
  if (path.includes('\\')) return false;
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return false;
  }
  return segments[0] !== '.agentflow';
}

/**
 * A repo-relative path written with `/`: literal (no magic pathspec, no `..`, no empty segment) and
 * never inside `.agentflow/`, which no Snapshot or restore may touch (FR-43).
 */
export const RepoPathSchema = z.string().min(1).refine(isLiteralRepoPath, {
  message: 'Path must be a relative literal path outside .agentflow/.',
});

/** A ref a discard creates: under `refs/agentflow/`, with no `..` traversal. */
const RefNameSchema = z
  .string()
  .regex(/^refs\/agentflow\/[A-Za-z0-9._/-]+$/)
  .refine((ref) => !ref.includes('..'), { message: 'Ref name must not contain "..".' });

/**
 * A Run as issued. `boot_id` is the server boot that issued it: a Run whose boot differs from the
 * record's boot is an old-boot Run. A legacy Run without one is stamped at the load boundary only.
 * `model` is the model an escalation Run was issued on, as the escalation Gate's approval chose it (FR-25).
 */
export const RunSchema = z
  .object({
    id: z.string().min(1),
    stage: StageSchema,
    persona: z.string().min(1),
    started_at: IsoTimestampSchema.optional(),
    boot_id: z.string().min(1),
    model: z.string().min(1).optional(),
  })
  .strict();
export type Run = z.infer<typeof RunSchema>;

/** A map whose every value must be filed under the id that the value itself carries. */
function filedUnderOwnId<Value>(
  valueSchema: z.ZodType<Value>,
  idOf: (value: Value) => string,
  noun: string,
) {
  return z.record(z.string().min(1), valueSchema).superRefine((values, context) => {
    for (const [key, value] of Object.entries(values)) {
      const id = idOf(value);
      if (id !== key) {
        context.addIssue({
          code: 'custom',
          path: [key],
          message: `${noun} ${id} is filed under ${key}.`,
        });
      }
    }
  });
}

/** The only active-Run authority: every Run keyed by its own id. */
const RunsSchema = filedUnderOwnId(RunSchema, (run) => run.id, 'Run');

const AcceptanceCriterionIdSchema = z.string().regex(IdPattern.acceptanceCriterion);
const GoalIdSchema = z.string().regex(IdPattern.goal);

/** One Review Bundle as the record files it: the Reviewer Run it was dispatched to, its Goal, and its document. */
export const ReviewBundleFactSchema = z
  .object({
    run_id: z.string().min(1),
    goal: GoalIdSchema,
    path: z.string().min(1),
    shares_acs: z.array(AcceptanceCriterionIdSchema).min(1).optional(),
    /** Failed (status 1) Reviewer Runs on this bundle in the current attempt; absent means none. */
    attempts: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ReviewBundleFact = z.infer<typeof ReviewBundleFactSchema>;

/** Review Bundles keyed by the Run id each one was dispatched to. */
const ReviewBundlesSchema = filedUnderOwnId(
  ReviewBundleFactSchema,
  (fact) => fact.run_id,
  'Review Bundle',
);

/** A Reviewer's verdict on one AC. A verdict other than `met` needs a named gap, and the bare phrase "tests pass" is never evidence. */
const ReviewerEntrySchema = z
  .object({
    ac_id: AcceptanceCriterionIdSchema,
    verdict: z.enum(['met', 'partial', 'missing']),
    evidence: z.string().min(1),
    gaps: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict()
  .superRefine((entry, context) => {
    if (entry.verdict !== 'met' && entry.gaps === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['gaps'],
        message: `A ${entry.verdict} verdict on ${entry.ac_id} needs at least one named gap.`,
      });
    }
    if (entry.evidence.trim().toLowerCase() === 'tests pass') {
      context.addIssue({
        code: 'custom',
        path: ['evidence'],
        message: 'Evidence must cite the diff or a test, not "tests pass".',
      });
    }
  });

/** One Reviewer Run's result: one entry per AC its Review Bundle covers. */
export const ReviewerResultSchema = z.array(ReviewerEntrySchema).min(1);
export type ReviewerResult = z.infer<typeof ReviewerResultSchema>;

/** The Synthesizer's result: one verdict per Goal, with any Reviewer disagreement named in `per_ac`. */
export const SynthesizerResultSchema = z
  .array(
    z
      .object({
        goal_id: GoalIdSchema,
        verdict: z.enum(['pass', 'fail']),
        gaps: z.array(z.string().min(1)),
        per_ac: z
          .array(
            z
              .object({ ac_id: AcceptanceCriterionIdSchema, resolution: z.string().min(1) })
              .strict(),
          )
          .optional(),
      })
      .strict(),
  )
  .min(1);
export type SynthesizerResult = z.infer<typeof SynthesizerResultSchema>;

export const HandoffReasonSchema = z.enum(['stuck', 'cross_module', 'spec_conflict']);
export type HandoffReason = z.infer<typeof HandoffReasonSchema>;

/** A structured Handoff (FR-24). The human fills reason, attempts, ask and constraints; the server fills the rest. */
export const HandoffSchema = z
  .object({
    id: z.string().regex(/^H-\d+$/),
    run_id: z.string().min(1),
    reason: HandoffReasonSchema,
    attempts: z.array(z.string().min(1)),
    ask: z.string().min(1),
    constraints: z.array(z.string().min(1)),
    persona: z.string().min(1),
    model: z.string().min(1),
    goal: GoalIdSchema,
    phase: GoalPhaseSchema,
    scenario_ids: z.array(ScenarioIdSchema),
    files: z.array(RepoPathSchema),
    counters: PhaseCounterSchema,
    discard_refs: z.array(RefNameSchema),
    role_prompt_path: z.string().min(1),
  })
  .strict();
export type Handoff = z.infer<typeof HandoffSchema>;

/** Handoffs keyed by their own `H-n` id. */
const HandoffsSchema = filedUnderOwnId(HandoffSchema, (handoff) => handoff.id, 'Handoff');

/** The escalation Persona's result: resolved, partial or cannot, with the files it changed. */
export const EscalationResultSchema = z
  .object({
    status: z.enum(['resolved', 'partial', 'cannot']),
    summary: z.string().min(1),
    files_changed: z.array(RepoPathSchema),
    follow_ups: z.array(z.string().min(1)).optional(),
  })
  .strict();
export type EscalationResult = z.infer<typeof EscalationResultSchema>;
export const RunResultKindSchema = z.enum([
  'spec',
  'plan',
  'red',
  'green',
  'refactor',
  'reviewer',
  'synthesizer',
  'escalation',
]);
export type RunResultKind = z.infer<typeof RunResultKindSchema>;

/** The result kinds each Stage may report. `validate` hosts the parallel Reviewers and then the Synthesizer. */
const resultKindsByStage: Partial<Record<Stage, readonly RunResultKind[]>> = {
  spec: ['spec'],
  plan: ['plan'],
  'implement:red': ['red'],
  'implement:green': ['green'],
  'implement:refactor': ['refactor'],
  validate: ['reviewer', 'synthesizer'],
  escalation_run: ['escalation'],
};

/** The Goal Phase result: the Goal, the scenarios it covers and the paths it changed. */
const GoalPhaseRunResultSchema = z
  .object({
    kind: z.enum(['spec', 'plan', 'red', 'green', 'refactor']),
    goal: z.string().regex(IdPattern.goal).optional(),
    scenario_ids: z.array(ScenarioIdSchema).default([]),
    changed_paths: z.array(RepoPathSchema).default([]),
  })
  .strict();

/**
 * The Persona-specific result a Run reports, discriminated by `kind` (AD-13, FR-44). Reviewer and
 * Synthesizer report a list of entries (`entries`); the escalation Persona reports one (`entry`).
 * The kind must also match the Run's Stage, which `RunReportSchema` checks.
 */
export const RunResultSchema = z.discriminatedUnion('kind', [
  GoalPhaseRunResultSchema,
  z.object({ kind: z.literal('reviewer'), entries: ReviewerResultSchema }).strict(),
  z.object({ kind: z.literal('synthesizer'), entries: SynthesizerResultSchema }).strict(),
  z.object({ kind: z.literal('escalation'), entry: EscalationResultSchema }).strict(),
]);
export type RunResult = z.infer<typeof RunResultSchema>;

/** The commit a successful Run made, by commit sha and by the commit's tree id. */
export const CommitFactSchema = z
  .object({ sha: GitObjectIdSchema, tree: GitObjectIdSchema })
  .strict();
export type CommitFact = z.infer<typeof CommitFactSchema>;

/** The end Snapshot of a Run, as `git/snapshot.ts` takes it. */
export const RunSnapshotSchema = z
  .object({
    id: GitObjectIdSchema,
    head: GitObjectIdSchema,
    created_at: IsoTimestampSchema,
    paths: z.array(z.string().min(1)),
  })
  .strict();
export type RunSnapshot = z.infer<typeof RunSnapshotSchema>;

const RunFailureSchema = z
  .object({
    id: z.string().optional(),
    file_path: z.string().optional(),
    message: z.string().optional(),
  })
  .strict();

/** Stages whose status 0 must come with a commit and its end Snapshot (B6 verification). */
export function requiresCommit(stage: Stage): boolean {
  return stage.startsWith('implement:') || stage === 'escalation_run';
}

/**
 * A full Run Report, stored by Run id once it is validated. A commit and its end Snapshot are
 * recorded together, and the commit's tree is the end Snapshot's tree.
 */
export const RunReportSchema = z
  .object({
    run_id: z.string().min(1),
    stage: StageSchema,
    persona: z.string().min(1),
    status: StatusCodeSchema,
    summary: z.string().optional(),
    reason: z.string().optional(),
    failure: RunFailureSchema.optional(),
    result: RunResultSchema.optional(),
    commit: CommitFactSchema.optional(),
    end_snapshot: RunSnapshotSchema.optional(),
  })
  .strict()
  .superRefine((report, context) => {
    const addIssue = (path: string, message: string) =>
      context.addIssue({ code: 'custom', path: [path], message });
    if (report.result && !(resultKindsByStage[report.stage] ?? []).includes(report.result.kind)) {
      addIssue('result', `Result kind ${report.result.kind} does not match ${report.stage}.`);
    }
    if ((report.commit === undefined) !== (report.end_snapshot === undefined)) {
      addIssue('commit', 'The commit and the end Snapshot must be recorded together.');
    }
    if (report.commit && report.end_snapshot && report.commit.tree !== report.end_snapshot.id) {
      addIssue('commit', 'The commit tree must equal the end Snapshot tree.');
    }
    if (report.status === 0 && requiresCommit(report.stage) && report.commit === undefined) {
      addIssue('commit', `Status 0 for ${report.stage} needs its commit and end Snapshot.`);
    }
  });
export type RunReport = z.infer<typeof RunReportSchema>;

/** Stored Run Reports, keyed by the Run id each one reports. */
const RunReportsSchema = filedUnderOwnId(RunReportSchema, (report) => report.run_id, 'Run Report');

const RunReportEventSchema = z
  .object({
    type: z.literal('run_report'),
    run_id: z.string().min(1),
    status: StatusCodeSchema,
    summary: z.string().optional(),
    reason: z.string().optional(),
    failure: RunFailureSchema.optional(),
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
      failure: RunFailureSchema.optional(),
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
  // Orthogonal to the Stage Graph: they add Runs while the cursor stays at `validate` (AD-2).
  z
    .object({ type: z.literal('validate_dispatch'), bundle_count: z.number().int().positive() })
    .strict(),
  z.object({ type: z.literal('synthesize_dispatch') }).strict(),
  // A Reviewer Run has reported: its full result is stored by the tool layer; decide needs only id and status.
  z
    .object({
      type: z.literal('reviewer_report'),
      run_id: z.string().min(1),
      status: StatusCodeSchema,
    })
    .strict(),
  // The Synthesizer Run has reported: as reviewer_report, for the Synthesizer's own Run (status 1 retry).
  z
    .object({
      type: z.literal('synthesizer_report'),
      run_id: z.string().min(1),
      status: StatusCodeSchema,
    })
    .strict(),
]);
export type Event = z.infer<typeof EventSchema>;

/**
 * The Goal cursor. `wave` is the 1-based Wave the cursor serves, `goals` holds only that Wave's Goals, and
 * `waves` is the whole schedule (one array of Goal ids per Wave, in order). Absent `waves` means no schedule.
 */
const GoalCursorSchema = z
  .object({
    wave: z.number().int().positive(),
    waves: z
      .array(z.array(z.string().min(1)).min(1))
      .min(1)
      .optional(),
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
    runs: RunsSchema.default({}),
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
    /** The reason of the Ask Human now open, so its directive can name it; cleared when its Gate completes. */
    ask_reason: AskHumanReasonSchema.optional(),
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

/** The journal kinds that restore or discard git state: each must carry its typed payload. */
export const TypedEffectKinds = ['discard_ref', 'restore_snapshot'] as const;

export const DiscardRefPayloadSchema = z
  .object({
    run_id: z.string().min(1),
    tree: GitObjectIdSchema,
    ref: RefNameSchema,
  })
  .strict();
export type DiscardRefPayload = z.infer<typeof DiscardRefPayloadSchema>;

export const RestoreSnapshotPayloadSchema = z
  .object({
    run_id: z.string().min(1),
    snapshot: GitObjectIdSchema,
    paths: z.array(RepoPathSchema),
  })
  .strict()
  .superRefine(({ paths }, context) => {
    if (new Set(paths).size !== paths.length) {
      context.addIssue({
        code: 'custom',
        path: ['paths'],
        message: 'Restore paths must be unique.',
      });
    }
  });
export type RestoreSnapshotPayload = z.infer<typeof RestoreSnapshotPayloadSchema>;

const PendingEffectFields = {
  key: z.string().min(1),
  done: z.boolean().optional(),
};

const PendingDiscardRefSchema = z
  .object({
    kind: z.literal('discard_ref'),
    payload: DiscardRefPayloadSchema,
    ...PendingEffectFields,
  })
  .strict();

const PendingRestoreSnapshotSchema = z
  .object({
    kind: z.literal('restore_snapshot'),
    payload: RestoreSnapshotPayloadSchema,
    ...PendingEffectFields,
  })
  .strict();

/** A generic legacy row. A typed kind without its payload is refused, never guessed. */
const PendingGenericEffectSchema = z
  .object({
    kind: z
      .string()
      .min(1)
      .refine((kind) => !(TypedEffectKinds as readonly string[]).includes(kind), {
        message: 'A discard_ref or restore_snapshot row must carry its payload.',
      }),
    ...PendingEffectFields,
  })
  .strict();

export const PendingEffectSchema = z.union([
  PendingDiscardRefSchema,
  PendingRestoreSnapshotSchema,
  PendingGenericEffectSchema,
]);
export type PendingEffect = z.infer<typeof PendingEffectSchema>;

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

/**
 * A Scenario whose expectation a human overrode at a triage anomaly Ask Human. Written only from that Gate's
 * own `continue` decision; `gate_record_id` names the GateRecord that carries it, and `effective_expectation`
 * replaces the Plan's tag for triage only. The Plan itself is never edited.
 */
export const OverrideSchema = z
  .object({
    scenario_id: ScenarioIdSchema,
    gate_record_id: z.string().regex(IdPattern.gateRecord),
    effective_expectation: z.enum(['new', 'change', 'existing']),
    problem: z.string().min(1),
  })
  .strict();
export type Override = z.infer<typeof OverrideSchema>;

/** The anomalies a triage found and left for the human: the server writes them, the Gate decision only reads them. */
export const PendingTriageSchema = z
  .object({
    goal: z.string().min(1),
    findings: z
      .array(
        z
          .object({
            scenario_id: ScenarioIdSchema.optional(),
            goal: z.string().min(1),
            problem: z.string().min(1),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();
export type PendingTriage = z.infer<typeof PendingTriageSchema>;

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
    run_reports: RunReportsSchema,
    snapshots: z.record(z.string().min(1), SnapshotSchema),
    overrides: z.record(z.string().min(1), OverrideSchema).default({}),
    pending_triage: PendingTriageSchema.optional(),
    review_bundles: ReviewBundlesSchema.default({}),
    /** Failed (status 1) Synthesizer Runs in the current validate attempt; absent means none. */
    synthesizer_attempts: z.number().int().nonnegative().optional(),
    /** Failed (status 1) escalation Runs since the last concluded escalation; absent means none. */
    escalation_attempts: z.number().int().nonnegative().optional(),
    handoffs: HandoffsSchema.default({}),
  })
  .strict();
export type ServerRecord = z.infer<typeof RecordSchema>;

export const EffectSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('run_persona'), run: RunSchema }).strict(),
  // The plural dispatch of parallel Reviewer Runs (FR-5); one Run uses `run_persona`.
  z.object({ type: z.literal('run_personas'), runs: z.array(RunSchema).min(2) }).strict(),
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
