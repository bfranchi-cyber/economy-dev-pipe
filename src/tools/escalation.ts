import { decide } from '../engine/decide.js';
import {
  fail,
  ok,
  type AskHumanReason,
  type Handoff,
  type Run,
  type RunReport,
  type ServerRecord,
  type State,
  type ToolEnvelope,
} from '../engine/schemas.js';
import { withoutRuns } from '../engine/runs.js';
import { DEFAULT_GRAPH } from '../engine/stage-graph.js';
import type { Repo } from '../git/repo.js';
import { diffSnapshots, takeSnapshot, type Snapshot } from '../git/snapshot.js';
import { appendMemlog, memlogEntryCount } from '../store/append-log.js';
import type { FileLayer } from '../store/file-layer.js';
import { getRepoPaths } from '../workspace/paths.js';
import {
  loadPersonas,
  resolveTierModels,
  type Persona,
  type ResolvedTiers,
} from '../workspace/personas.js';
import { checkpointLimitOf, raiseLoopCheckpoint } from './checkpoint.js';
import { storedHandoffFor } from './handoff.js';
import {
  LAST_END_SNAPSHOT,
  ToolFailure,
  endSnapshotKey,
  loadSettings,
  startSnapshotKey,
  unwrapEnvelope,
  unwrapGit,
} from './tool-support.js';

/** The Memlog row id of a failed escalation Run's relaunch (no Stage Graph row). */
const RETRY_ROW_ID = 'escalation_retry';

/** The escalation Persona and the Stage its Run is issued at (FR-25). */
export const ESCALATION_PERSONA = 'escalation';
export const ESCALATION_STAGE = 'escalation_run' as const;
/** The Tier whose first model the escalation Gate pre-selects (FR-25). */
const HIGH_TIER = 'high';
/** The Loop-Checkpoint Ask Human rows that name an escalation's partial or cannot result (G-26, G-27). */
const ESCALATION_ASK_ROWS: readonly string[] = ['G-26', 'G-27'];

/** The models an escalation Gate offers; the first is pre-selected. */
export interface EscalationChoices {
  readonly preselected: string;
  readonly models: readonly string[];
}

/** What the escalation Gate shows about the stuck Run, read from its stored Handoff. */
export interface EscalationGateFacts {
  /** The Handoff's reason, attempts and ask, or a plain statement that none is stored. */
  readonly handoff: string;
  readonly models: readonly string[];
  /** True only for a spec_conflict Handoff, the one case the Gate names Correct-Course for. */
  readonly correctCourse: boolean;
}

/** What a finished escalation Run needs to route its result and log it. */
export interface EscalationReportContext {
  /** The workspace whose settings (the checkpoint limit) are read, and the repository a failed attempt is pinned in. */
  readonly root: string;
  readonly repo: Repo;
  readonly home: string;
  readonly repoId: string;
  readonly bootId: string;
  readonly now: () => string;
  readonly ids: () => string;
  readonly fileLayer?: FileLayer;
}

/**
 * The offered models for an escalation: the high Tier's models first when that Tier is configured,
 * otherwise the escalation Persona's own resolved models; then every other Tier's models, each once.
 */
export function escalationChoicesOf(resolved: ResolvedTiers): ToolEnvelope<EscalationChoices> {
  const high = Object.hasOwn(resolved.tiers, HIGH_TIER) ? resolved.tiers[HIGH_TIER] : undefined;
  const preferred = high ?? resolved.personas.get(ESCALATION_PERSONA)?.models ?? [];
  const models = [...new Set([...preferred, ...Object.values(resolved.tiers).flat()])];
  const [preselected] = models;
  if (preselected === undefined) {
    return fail({
      code: 'E_CONFIG_INVALID',
      message: `persona ${ESCALATION_PERSONA} resolves to no model for the escalation Gate`,
    });
  }
  return ok({ preselected, models });
}

/** The escalation choices of a workspace, from its personas.yml and settings; a bad config throws. */
export async function escalationChoices(root: string): Promise<EscalationChoices> {
  const config = unwrapEnvelope(await loadPersonas(root));
  const settings = await loadSettings(root);
  const resolved = unwrapEnvelope(resolveTierModels(config, settings));
  return unwrapEnvelope(escalationChoicesOf(resolved));
}

/**
 * The stuck Run's stored Handoff: the Run whose status-2 report is the Ticket's last report. An
 * escalation names no other Run, so a Ticket that stored no Handoff for it has none.
 */
function stuckHandoffOf(record: ServerRecord): Handoff | undefined {
  const report = record.state.last_report;
  if (report?.status !== 2) return undefined;
  return storedHandoffFor(record, report.run_id);
}

function handoffSummary(handoff: Handoff): string {
  const attempts = handoff.attempts.join(' / ') || 'none';
  return `reason: ${handoff.reason}; attempts: ${attempts}; ask: ${handoff.ask}`;
}

/** The facts the escalation Gate names: the stuck Handoff and the model choices, plus Correct-Course for spec_conflict. */
export async function escalationGateFacts(
  root: string,
  record: ServerRecord,
): Promise<EscalationGateFacts> {
  const choices = await escalationChoices(root);
  const stuck = stuckHandoffOf(record);
  return {
    handoff:
      stuck === undefined
        ? 'no Handoff is stored for the stuck Run, so this escalation cannot be approved'
        : handoffSummary(stuck),
    models: choices.models,
    correctCourse: stuck?.reason === 'spec_conflict',
  };
}

/**
 * Issues the escalation Run the approval started on the model the human chose, and names it for the
 * Memlog with its reason, Persona and model. A model the Gate did not offer, or an approval with no
 * stored Handoff, is refused before anything is written.
 */
export function issueEscalation(
  record: ServerRecord,
  state: State,
  model: string,
  choices: EscalationChoices,
): { state: State; memlog: string } {
  const handoff = stuckHandoffOf(record);
  if (handoff === undefined) {
    throw new ToolFailure(
      'E_INVALID_TRANSITION',
      'The escalation Gate has no stored Handoff for the stuck Run.',
    );
  }
  if (!choices.models.includes(model)) {
    throw new ToolFailure(
      'E_BAD_INPUT',
      `Model ${model} is not offered by the escalation Gate: ${choices.models.join(', ')}.`,
    );
  }
  const runs = Object.fromEntries(
    Object.entries(state.runs).map(([id, run]) => [
      id,
      run.stage === ESCALATION_STAGE ? { ...run, model } : run,
    ]),
  );
  const issued = Object.values(runs).find((run) => run.stage === ESCALATION_STAGE);
  if (issued === undefined) {
    throw new ToolFailure('E_INVALID_TRANSITION', 'The escalation Gate issued no escalation Run.');
  }
  return {
    state: { ...state, runs },
    memlog: `Escalation Run ${issued.id} issued for Handoff ${handoff.id} (reason ${handoff.reason}, Persona ${issued.persona}, model ${model}).`,
  };
}

/** The Input Bundle text of an escalation Run: its stored Handoff and the prompt paths it lists. */
export function escalationHandoffText(
  record: ServerRecord,
  persona: Persona,
  basePromptPath: string,
): string | undefined {
  const handoff = stuckHandoffOf(record);
  if (handoff === undefined) return undefined;
  return [
    `Handoff ${handoff.id} from Run ${handoff.run_id}`,
    `Reason: ${handoff.reason}`,
    `Stuck Persona: ${handoff.persona}, model ${handoff.model}`,
    `Goal: ${handoff.goal}, phase ${handoff.phase}`,
    `Scenarios: ${handoff.scenario_ids.join(', ') || 'none'}`,
    `Changed files: ${handoff.files.join(', ') || 'none'}`,
    `Discard refs: ${handoff.discard_refs.join(', ') || 'none'}`,
    `Counters: ${handoff.counters.attempts} attempts, ${handoff.counters.same_failure_runs} same-failure runs`,
    'Attempts:',
    ...handoff.attempts.map((attempt) => `- ${attempt}`),
    `Ask: ${handoff.ask}`,
    'Constraints:',
    ...handoff.constraints.map((constraint) => `- ${constraint}`),
    'Paths to read:',
    `- Senior-engineer base prompt: ${basePromptPath}`,
    `- Stuck Persona role prompt: ${handoff.role_prompt_path}`,
    `- Escalation prompt: ${persona.prompt.path}`,
  ].join('\n');
}

/** The Run's summary an Ask Human raised by an escalation's partial or cannot result names as its evidence. */
export function escalationSummaryFor(
  record: ServerRecord,
  reason: AskHumanReason | undefined,
): string | undefined {
  const report = record.state.last_report;
  if (reason !== 'escalation_cannot' || report === undefined) return undefined;
  return ESCALATION_ASK_ROWS.includes(report.row_id) ? report.summary : undefined;
}

/**
 * Routes a finished escalation Run: its `resolved`, `partial` or `cannot` result is the Stage Graph's
 * escalation_result event (G-25 to G-27, G-59), and the report, its summary and the routing are logged.
 * A partial or cannot result leaves the Ask Human that answers it with a reason the Conductor can request.
 */
export async function reportEscalationRun(
  context: EscalationReportContext,
  key: string,
  record: ServerRecord,
  report: RunReport,
): Promise<ServerRecord> {
  const result = report.result;
  if (result?.kind !== 'escalation') {
    throw new ToolFailure('E_BAD_INPUT', 'An escalation Run reports an escalation result.');
  }
  const { entry } = result;
  const decision = decide(
    record.state,
    { type: 'escalation_result', result: entry.status },
    DEFAULT_GRAPH,
    { now: context.now(), ids: context.ids, boot_id: context.bootId },
  );
  if (decision.error || decision.row_id === undefined) {
    throw new ToolFailure(
      decision.error?.code ?? 'E_INVALID_TRANSITION',
      decision.error?.message ?? 'No Stage Graph row matches the escalation result.',
    );
  }
  const state: State = {
    ...decision.state,
    last_report: {
      run_id: report.run_id,
      status: 0,
      summary: entry.summary,
      row_id: decision.row_id,
      effects: [],
    },
  };
  const run = Object.hasOwn(record.state.runs, report.run_id)
    ? record.state.runs[report.run_id]
    : undefined;
  const reason = stuckHandoffOf(record)?.reason ?? 'unknown';
  const memlog = getRepoPaths(context.home, context.repoId, key).memlog;
  await appendMemlog(
    memlog,
    {
      timestamp: context.now(),
      row_id: decision.row_id,
      message: `Escalation Run ${report.run_id} (Persona ${ESCALATION_PERSONA}, model ${run?.model ?? 'unrecorded'}, reason ${reason}) reported ${entry.status}: ${entry.summary} State is ${state.stage}.`,
    },
    context.fileLayer,
  );
  return {
    ...record,
    state,
    run_reports: { ...record.run_reports, [report.run_id]: report },
    escalation_attempts: 0,
    memlog_entries: await memlogEntryCount(memlog, context.fileLayer),
  };
}

/**
 * A failed (status 1) escalation Run: its Run leaves State and is counted. Below the checkpoint limit a fresh
 * escalation Run is issued at the same Stage on the same model, with no Stage Graph row (the validate retry shape).
 * At the limit Ask Human `loop_checkpoint` is raised instead, and the count resets so a human `continue` gets a
 * fresh budget. The failed attempt's uncommitted edits are kept: they are pinned as the attribution baseline, so
 * the relaunched Run is not stopped as an unattributed change. They are not restored; see the code summary.
 */
export async function reportFailedEscalation(
  context: EscalationReportContext,
  key: string,
  record: ServerRecord,
  report: RunReport,
): Promise<ServerRecord> {
  const runId = report.run_id;
  const failed = Object.hasOwn(record.state.runs, runId) ? record.state.runs[runId] : undefined;
  const start = record.snapshots[startSnapshotKey(runId)];
  if (failed === undefined || start?.id === undefined) {
    throw new ToolFailure('E_STALE_RUN', `Run ${runId} is not an active escalation Run.`);
  }
  const startTreeId = start.id;
  const attempts = (record.escalation_attempts ?? 0) + 1;
  const limit = await checkpointLimitOf(context.root);
  const current = unwrapGit(await takeSnapshot(context.repo, { now: context.now }));
  const pinned: Snapshot = {
    ...current,
    paths: unwrapGit(await diffSnapshots(context.repo, startTreeId, current.id)),
  };
  const remaining = withoutRuns(record.state.runs, (run) => run.id === runId);
  const memlog = getRepoPaths(context.home, context.repoId, key).memlog;
  const base = {
    ...record,
    run_reports: { ...record.run_reports, [runId]: report },
    snapshots: {
      ...record.snapshots,
      [endSnapshotKey(runId)]: pinned,
      [LAST_END_SNAPSHOT]: pinned,
    },
  };

  if (attempts >= limit) {
    const state = await raiseLoopCheckpoint(
      { ...record.state, runs: remaining },
      { path: memlog, now: context.now(), fileLayer: context.fileLayer },
      `Escalation Run ${runId} failed ${attempts} time(s), the checkpoint limit; Ask Human loop_checkpoint raised.`,
    );
    return {
      ...base,
      state,
      escalation_attempts: 0,
      memlog_entries: await memlogEntryCount(memlog, context.fileLayer),
    };
  }

  const relaunched: Run = {
    id: context.ids(),
    stage: ESCALATION_STAGE,
    persona: ESCALATION_PERSONA,
    started_at: context.now(),
    boot_id: context.bootId,
    ...(failed.model === undefined ? {} : { model: failed.model }),
  };
  await appendMemlog(
    memlog,
    {
      timestamp: context.now(),
      row_id: RETRY_ROW_ID,
      message: `Escalation Run ${runId} reported 1 (attempt ${attempts} of ${limit}); relaunched as ${relaunched.id} on model ${failed.model ?? 'unrecorded'}.`,
    },
    context.fileLayer,
  );
  return {
    ...base,
    state: { ...record.state, runs: { ...remaining, [relaunched.id]: relaunched } },
    escalation_attempts: attempts,
    memlog_entries: await memlogEntryCount(memlog, context.fileLayer),
  };
}
