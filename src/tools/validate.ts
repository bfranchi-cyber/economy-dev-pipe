/**
 * The validate Stage (FR-22, FR-23): the parallel Reviewer Runs over Review Bundles, the Synthesizer over
 * their results, and the routing of the verdict. The Stage is a tool Stage, not a graph row: it dispatches
 * Runs while the cursor stays at `validate`, and its Persona reports are concluded by their own run_report.
 */
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { planReviewBundles, type ReviewChange } from '../bundles/review.js';
import { parseSpec } from '../engine/docs.js';
import { decide, type Decision, type DecideInputs } from '../engine/decide.js';
import { mergeVerdict } from '../engine/verdict.js';
import { DEFAULT_GRAPH } from '../engine/stage-graph.js';
import {
  type Effect,
  type Event,
  type ReviewBundleFact,
  type ReviewerResult,
  type Run,
  type RunReport,
  type ServerRecord,
  type State,
  type SynthesizerResult,
} from '../engine/schemas.js';
import type { ChainRow } from '../engine/trace.js';
import { diffSnapshots, takeSnapshot } from '../git/snapshot.js';
import type { Repo } from '../git/repo.js';
import { appendMemlog, memlogEntryCount, readMemlog } from '../store/append-log.js';
import type { FileLayer } from '../store/file-layer.js';
import { isMissingFile } from '../store/fs-error.js';
import { readDocument, writeDocument } from '../workspace/documents.js';
import { getRepoPaths } from '../workspace/paths.js';
import { loadPersonas } from '../workspace/personas.js';
import { readCurrentPlan } from './doc.js';
import { checkpointLimitOf, raiseLoopCheckpoint } from './checkpoint.js';
import {
  BASELINE_SNAPSHOT,
  ToolFailure,
  loadSettings,
  unwrapEnvelope,
  unwrapGit,
} from './tool-support.js';

export const REVIEWER_PERSONA = 'reviewer';
export const SYNTHESIZER_PERSONA = 'synthesizer';
/** The row-less memlog ids of the validate Stage's own dispatches. */
const DISPATCH_ROW_ID = 'validate_dispatch';
const SYNTHESIZE_ROW_ID = 'synthesize_dispatch';
/** The Checks status the Trace is reached with: the checks Stage ran for every Goal before the Trace (G-18). */
const CHECKS_STATUS = 'passed for every Goal (the checks Stage ran before the Trace)';

const TraceRowsSchema = z.object({
  rows: z.array(
    z.object({
      ac: z.string(),
      goal: z.string(),
      item: z.string(),
      scenario_id: z.string(),
      status: z.enum(['covered', 'missing', 'non_passing']),
      titles: z.array(z.string()),
    }),
  ),
});

type GoalVerdict = SynthesizerResult[number];

/** What the validate Stage needs from the server: the Ticket's root, record location, repository and id sources. */
export interface ValidateContext {
  readonly root: string;
  readonly home: string;
  readonly repoId: string;
  readonly repo: Repo;
  readonly bootId: string;
  readonly now: () => string;
  readonly ids: () => string;
  readonly fileLayer?: FileLayer;
}

/**
 * One step of the Stage: the State after it, the Review Bundle map when this step dispatches them, and the
 * Runs handed to Personas now, in dispatch order. Nothing is committed here; the caller serves and commits.
 */
export interface ValidateStep {
  readonly state: State;
  readonly review_bundles?: ServerRecord['review_bundles'];
  readonly synthesizer_attempts?: number;
  readonly runs: readonly Run[];
}

function decideInputs(ctx: ValidateContext): DecideInputs {
  return { now: ctx.now(), ids: ctx.ids, boot_id: ctx.bootId };
}

function decisionOrThrow(decision: Decision): Decision {
  if (decision.error) throw new ToolFailure(decision.error.code, decision.error.message);
  return decision;
}

function memlogPathOf(ctx: ValidateContext, key: string): string {
  return getRepoPaths(ctx.home, ctx.repoId, key).memlog;
}

async function appendLines(
  ctx: ValidateContext,
  key: string,
  rowId: string,
  messages: readonly string[],
): Promise<void> {
  for (const message of messages) {
    await appendMemlog(memlogPathOf(ctx, key), { timestamp: ctx.now(), row_id: rowId, message });
  }
}

function runsOf(effects: readonly Effect[]): Run[] {
  return effects.flatMap((effect) => {
    if (effect.type === 'run_persona') return [effect.run];
    if (effect.type === 'run_personas') return [...effect.runs];
    return [];
  });
}

function activeRunsOf(state: State, persona: string): Run[] {
  return Object.values(state.runs).filter((run) => run.persona === persona);
}

async function readTextDocument(ctx: ValidateContext, key: string, name: string): Promise<string> {
  try {
    return (await readDocument(ctx.root, key, name, { fileLayer: ctx.fileLayer })).toString('utf8');
  } catch (error) {
    if (isMissingFile(error)) {
      throw new ToolFailure(
        'E_INVALID_TRANSITION',
        `Validate needs ${name}, which this Ticket lacks.`,
      );
    }
    throw error;
  }
}

async function traceRowsOf(ctx: ValidateContext, key: string): Promise<ChainRow[]> {
  const parsed = TraceRowsSchema.safeParse(parse(await readTextDocument(ctx, key, 'trace.yml')));
  if (!parsed.success) {
    throw new ToolFailure('E_RECORD_CORRUPT', 'trace.yml does not match the Trace document.');
  }
  return parsed.data.rows;
}

/** Every changed path since the baseline, each with its own unified diff, read from git. */
async function changesOf(ctx: ValidateContext, record: ServerRecord): Promise<ReviewChange[]> {
  const baseline = record.snapshots[BASELINE_SNAPSHOT];
  if (baseline?.id === undefined) {
    throw new ToolFailure(
      'E_INVALID_TRANSITION',
      'This Ticket has no baseline Snapshot to review against.',
    );
  }
  const baselineTreeId = baseline.id;
  const current = unwrapGit(await takeSnapshot(ctx.repo, { now: ctx.now }));
  const paths = unwrapGit(await diffSnapshots(ctx.repo, baselineTreeId, current.id));
  return Promise.all(
    paths.map(async (path) => ({
      path,
      patch: unwrapGit(await ctx.repo.run(['diff', baselineTreeId, current.id, '--', path])),
    })),
  );
}

async function memlogLines(ctx: ValidateContext, key: string): Promise<string[]> {
  const text = await readMemlog(memlogPathOf(ctx, key), ctx.fileLayer);
  return text.split('\n').filter((line) => line.trim().length > 0);
}

/** The Memlog lines that name each Goal, for the Goal's Review Bundle slice. */
async function memlogByGoal(
  ctx: ValidateContext,
  key: string,
  goalIds: readonly string[],
): Promise<Record<string, string[]>> {
  const lines = await memlogLines(ctx, key);
  return Object.fromEntries(
    goalIds.map((goalId) => [
      goalId,
      lines.filter((line) => new RegExp(`\\b${goalId}\\b`).test(line)),
    ]),
  );
}

/** The Spec's AC text: the Given/When/Then the Acceptance Criterion states, keyed by its id. */
function acTextsOf(spec: ReturnType<typeof parseSpec>): Record<string, string> {
  return Object.fromEntries(
    spec.acs.map((ac) => [ac.id, `Given ${ac.given}, when ${ac.when}, then ${ac.then}`]),
  );
}

/** The persona's Tier name, from personas.yml. */
async function tierOf(root: string, persona: string): Promise<string> {
  const config = unwrapEnvelope(await loadPersonas(root));
  const entry = config.personas.get(persona);
  if (entry === undefined) {
    throw new ToolFailure('E_CONFIG_INVALID', `Persona ${persona} is not in personas.yml.`);
  }
  return entry.tier;
}

/**
 * The token budget of one Review Bundle: the Reviewer's Tier budget. The Synthesizer's Input Bundle uses the
 * same budget, so a Goal's stored Reviewer results are never cut below what their own bundles allowed.
 */
export async function reviewTokenBudget(root: string): Promise<number> {
  const tier = await tierOf(root, REVIEWER_PERSONA);
  const table = (await loadSettings(root)).review.bundle_tokens;
  const budget = Object.hasOwn(table, tier) ? table[tier] : undefined;
  if (budget === undefined) {
    throw new ToolFailure(
      'E_CONFIG_INVALID',
      `review.bundle_tokens.${tier} is not configured for the Reviewer Tier`,
    );
  }
  return budget;
}

function reviewBundleName(index: number): string {
  return `review-bundle-${index + 1}.md`;
}

/** Plans the Review Bundles from the Plan, the diff, the Trace and the Spec, writes each one, and dispatches a Reviewer per bundle. */
async function dispatchReviewers(
  ctx: ValidateContext,
  key: string,
  record: ServerRecord,
): Promise<ValidateStep> {
  const plan = await readCurrentPlan(ctx.root, key, record, ctx.fileLayer);
  const spec = parseSpec(await readTextDocument(ctx, key, 'requirements.md'));
  const planned = unwrapEnvelope(
    planReviewBundles(
      {
        plan,
        changes: await changesOf(ctx, record),
        traceRows: await traceRowsOf(ctx, key),
        acTexts: acTextsOf(spec),
        checks: CHECKS_STATUS,
        memlog: await memlogByGoal(
          ctx,
          key,
          plan.goals.map((goal) => goal.id),
        ),
        tier: await tierOf(ctx.root, REVIEWER_PERSONA),
      },
      await loadSettings(ctx.root),
    ),
  );
  if (planned.bundles.length === 0) {
    throw new ToolFailure('E_INVALID_TRANSITION', 'The Plan has no Goal to review.');
  }
  for (const [index, bundle] of planned.bundles.entries()) {
    await writeDocument(ctx.root, key, reviewBundleName(index), bundle.text, {
      fileLayer: ctx.fileLayer,
    });
  }
  const decision = decisionOrThrow(
    decide(
      record.state,
      { type: 'validate_dispatch', bundle_count: planned.bundles.length },
      DEFAULT_GRAPH,
      decideInputs(ctx),
    ),
  );
  const runs = runsOf(decision.effects);
  const reviewBundles: ServerRecord['review_bundles'] = {};
  planned.bundles.forEach((bundle, index) => {
    const run = runs[index];
    if (run === undefined) {
      throw new ToolFailure(
        'E_INVALID_TRANSITION',
        'Validate dispatched fewer Runs than Review Bundles.',
      );
    }
    const fact: ReviewBundleFact = {
      run_id: run.id,
      goal: bundle.goal,
      path: reviewBundleName(index),
      ...(bundle.shares_acs === undefined ? {} : { shares_acs: [...bundle.shares_acs] }),
    };
    reviewBundles[run.id] = fact;
  });
  const unassignedNote =
    planned.unassigned.length === 0
      ? []
      : [
          `Validate left changed paths outside every Goal unreviewed: ${planned.unassigned.join(', ')}.`,
        ];
  await appendLines(ctx, key, DISPATCH_ROW_ID, [
    `Validate dispatched ${runs.length} Reviewer Runs, one per Review Bundle.`,
    ...unassignedNote,
  ]);
  return { state: decision.state, review_bundles: reviewBundles, runs };
}

/** The stored Reviewer result of one Reviewer Run, or undefined while it has none (never reported, or failed). */
function reportedResult(record: ServerRecord, runId: string): ReviewerResult | undefined {
  const stored = Object.hasOwn(record.run_reports, runId) ? record.run_reports[runId] : undefined;
  const result = stored?.result;
  return result?.kind === 'reviewer' ? result.entries : undefined;
}

/** The stored Reviewer result of one Reviewer Run. A Reviewer that has none is a refused conclusion. */
function reviewerResultOf(record: ServerRecord, runId: string): ReviewerResult {
  const result = reportedResult(record, runId);
  if (result === undefined) {
    throw new ToolFailure('E_INVALID_TRANSITION', `Reviewer Run ${runId} has no stored result.`);
  }
  return result;
}

/** Every Reviewer result with the Goal it covers, rendered for the Synthesizer's Input Bundle. */
export function reviewerResultsText(record: ServerRecord): string | undefined {
  const facts = Object.values(record.review_bundles);
  if (facts.length === 0) return undefined;
  return facts
    .map((fact) =>
      [
        `### Goal ${fact.goal} (run ${fact.run_id})`,
        JSON.stringify(reviewerResultOf(record, fact.run_id), null, 2),
      ].join('\n'),
    )
    .join('\n\n');
}

/** A Reviewer Run's own Review Bundle document, or undefined when the Run has no bundle. */
export async function reviewBundleTextOf(
  ctx: ValidateContext,
  key: string,
  record: ServerRecord,
  runId: string,
): Promise<string | undefined> {
  const fact = Object.hasOwn(record.review_bundles, runId)
    ? record.review_bundles[runId]
    : undefined;
  if (fact === undefined) return undefined;
  return (await readDocument(ctx.root, key, fact.path, { fileLayer: ctx.fileLayer })).toString(
    'utf8',
  );
}

/**
 * Ask Human `loop_checkpoint` once a bundle or the Synthesizer has failed `checkpoint.n` times. The failure
 * counts reset with the raise, so a human who answers `continue` gets a fresh budget, not an immediate ask.
 */
async function askAfterFailures(
  ctx: ValidateContext,
  key: string,
  record: ServerRecord,
  reviewBundles: ServerRecord['review_bundles'],
  synthesizerAttempts: number | undefined,
): Promise<ValidateStep> {
  const state = await raiseLoopCheckpoint(
    record.state,
    { path: memlogPathOf(ctx, key), now: ctx.now(), fileLayer: ctx.fileLayer },
    'Validate asked the human after its Runs failed the checkpoint limit.',
  );
  return {
    state,
    review_bundles: reviewBundles,
    ...(synthesizerAttempts === undefined ? {} : { synthesizer_attempts: synthesizerAttempts }),
    runs: [],
  };
}

/**
 * Re-dispatches only the Reviewers whose bundle has no result, each on its same bundle with a fresh Run id.
 * A bundle that has failed the checkpoint limit asks the human instead of retrying again.
 */
async function retryReviewers(
  ctx: ValidateContext,
  key: string,
  record: ServerRecord,
  missing: readonly ReviewBundleFact[],
): Promise<ValidateStep> {
  const limit = await checkpointLimitOf(ctx.root);
  if (missing.some((fact) => (fact.attempts ?? 0) >= limit)) {
    const reset = { ...record.review_bundles };
    for (const fact of missing) reset[fact.run_id] = { ...fact, attempts: 0 };
    return askAfterFailures(ctx, key, record, reset, record.synthesizer_attempts);
  }
  const decision = decisionOrThrow(
    decide(
      record.state,
      { type: 'validate_dispatch', bundle_count: missing.length },
      DEFAULT_GRAPH,
      decideInputs(ctx),
    ),
  );
  const runs = runsOf(decision.effects);
  const reviewBundles = { ...record.review_bundles };
  missing.forEach((fact, index) => {
    const run = runs[index];
    if (run === undefined) {
      throw new ToolFailure(
        'E_INVALID_TRANSITION',
        'Validate re-dispatched fewer Runs than bundles.',
      );
    }
    Reflect.deleteProperty(reviewBundles, fact.run_id);
    reviewBundles[run.id] = { ...fact, run_id: run.id };
  });
  await appendLines(ctx, key, DISPATCH_ROW_ID, [
    `Validate re-dispatched ${runs.length} Reviewer Run(s) for ${missing.map((fact) => fact.goal).join(', ')}.`,
  ]);
  return { state: decision.state, review_bundles: reviewBundles, runs };
}

/**
 * The Synthesizer's one Run, once every Reviewer named by a Review Bundle has a stored result. A failed
 * Synthesizer Run is dispatched again over the same stored results, until the checkpoint limit asks the human.
 */
async function dispatchSynthesizer(
  ctx: ValidateContext,
  key: string,
  record: ServerRecord,
): Promise<ValidateStep> {
  const failures = record.synthesizer_attempts ?? 0;
  if (failures >= (await checkpointLimitOf(ctx.root))) {
    return askAfterFailures(ctx, key, record, record.review_bundles, 0);
  }
  const decision = decisionOrThrow(
    decide(record.state, { type: 'synthesize_dispatch' }, DEFAULT_GRAPH, decideInputs(ctx)),
  );
  await appendLines(ctx, key, SYNTHESIZE_ROW_ID, [
    `Validate dispatched the Synthesizer over ${Object.keys(record.review_bundles).length} Reviewer results.`,
  ]);
  return { state: decision.state, synthesizer_attempts: failures, runs: runsOf(decision.effects) };
}

/**
 * The validate Stage's next step. While a Reviewer or the Synthesizer is active, the step hands out those
 * Runs again. Otherwise the first arrival dispatches the Reviewers; a bundle with no result is retried; and once
 * every bundle has a result the Synthesizer is dispatched.
 */
export async function validateStep(
  ctx: ValidateContext,
  key: string,
  record: ServerRecord,
): Promise<ValidateStep> {
  const reviewers = activeRunsOf(record.state, REVIEWER_PERSONA);
  if (reviewers.length > 0) return { state: record.state, runs: reviewers };
  const synthesizers = activeRunsOf(record.state, SYNTHESIZER_PERSONA);
  if (synthesizers.length > 0) return { state: record.state, runs: synthesizers };
  if (Object.keys(record.review_bundles).length === 0) return dispatchReviewers(ctx, key, record);
  const missing = Object.values(record.review_bundles).filter(
    (fact) => reportedResult(record, fact.run_id) === undefined,
  );
  if (missing.length > 0) return retryReviewers(ctx, key, record, missing);
  return dispatchSynthesizer(ctx, key, record);
}

/**
 * A failed (status 1) report from a validate Persona: its Run leaves State, and the failure is counted. A
 * Reviewer's count sits on its bundle; the Synthesizer's on the record. The next directive re-dispatches or asks.
 */
async function reportFailedRun(
  ctx: ValidateContext,
  stored: ServerRecord,
  report: RunReport,
): Promise<ServerRecord> {
  if (report.persona === REVIEWER_PERSONA) {
    const fact = Object.hasOwn(stored.review_bundles, report.run_id)
      ? stored.review_bundles[report.run_id]
      : undefined;
    if (fact === undefined) {
      throw new ToolFailure(
        'E_INVALID_TRANSITION',
        `Reviewer Run ${report.run_id} has no Review Bundle.`,
      );
    }
    const counted = {
      ...stored,
      review_bundles: {
        ...stored.review_bundles,
        [report.run_id]: { ...fact, attempts: (fact.attempts ?? 0) + 1 },
      },
    };
    return reviewerReported(ctx, counted, report.run_id, 1);
  }
  const counted = { ...stored, synthesizer_attempts: (stored.synthesizer_attempts ?? 0) + 1 };
  const decision = decisionOrThrow(
    decide(
      counted.state,
      { type: 'synthesizer_report', run_id: report.run_id, status: 1 },
      DEFAULT_GRAPH,
      decideInputs(ctx),
    ),
  );
  return { ...counted, state: decision.state };
}

/** Removes a reporting Reviewer's Run from State; its siblings stay active. */
async function reviewerReported(
  ctx: ValidateContext,
  stored: ServerRecord,
  runId: string,
  status: 0 | 1,
): Promise<ServerRecord> {
  const decision = decisionOrThrow(
    decide(
      stored.state,
      { type: 'reviewer_report', run_id: runId, status },
      DEFAULT_GRAPH,
      decideInputs(ctx),
    ),
  );
  return { ...stored, state: decision.state };
}

/**
 * The per-Goal verdict the Synthesizer's report and the server's own merge both allow. A Goal passes only when
 * the server's merge and the Synthesizer both pass it; the Synthesizer cannot overrule a gap the merge names.
 */
function finalVerdicts(
  goalIds: readonly string[],
  merged: SynthesizerResult,
  reported: SynthesizerResult,
): SynthesizerResult {
  const unknown = reported.find((verdict) => !goalIds.includes(verdict.goal_id));
  if (unknown !== undefined) {
    throw new ToolFailure(
      'E_BAD_INPUT',
      `The Synthesizer names Goal ${unknown.goal_id}, which the Plan does not have.`,
    );
  }
  return goalIds.map((goalId): GoalVerdict => {
    const server = merged.find((verdict) => verdict.goal_id === goalId);
    const synth = reported.find((verdict) => verdict.goal_id === goalId);
    const passed = server?.verdict === 'pass' && synth?.verdict === 'pass';
    const gaps = [...(server?.gaps ?? []), ...(synth?.gaps ?? [])];
    if (synth === undefined) gaps.push(`${goalId} has no Synthesizer verdict`);
    if (!passed && gaps.length === 0) gaps.push(`${goalId} did not pass`);
    const perAc = [...(server?.per_ac ?? []), ...(synth?.per_ac ?? [])];
    return {
      goal_id: goalId,
      verdict: passed ? 'pass' : 'fail',
      gaps: passed ? [] : gaps,
      ...(perAc.length > 0 ? { per_ac: perAc } : {}),
    };
  });
}

/**
 * Concludes the validate Stage from the Synthesizer's report: writes verdict.yml, routes the result as
 * validate_result (met to push, otherwise the named Goals back to Green), records the validated HEAD on a
 * pass, and clears the Review Bundles so a later validate dispatches afresh.
 */
async function concludeValidate(
  ctx: ValidateContext,
  key: string,
  stored: ServerRecord,
  reported: SynthesizerResult,
): Promise<ServerRecord> {
  const plan = await readCurrentPlan(ctx.root, key, stored, ctx.fileLayer);
  const reviewerResults = Object.values(stored.review_bundles).map((fact) => ({
    run_id: fact.run_id,
    result: reviewerResultOf(stored, fact.run_id),
  }));
  const merged = mergeVerdict(
    reviewerResults,
    plan.goals.map((goal) => ({ goal_id: goal.id, acs: goal.acs })),
  );
  const verdicts = finalVerdicts(
    plan.goals.map((goal) => goal.id),
    merged,
    reported,
  );
  await writeDocument(ctx.root, key, 'verdict.yml', stringify({ goals: verdicts }), {
    fileLayer: ctx.fileLayer,
  });
  const notPassing = verdicts.filter((verdict) => verdict.verdict !== 'pass');
  const event: Event =
    notPassing.length === 0
      ? { type: 'validate_result', result: 'met', goals: [] }
      : {
          type: 'validate_result',
          result: 'partial',
          goals: notPassing.map((verdict) => verdict.goal_id),
        };
  const decision = decisionOrThrow(decide(stored.state, event, DEFAULT_GRAPH, decideInputs(ctx)));
  const head = notPassing.length === 0 ? unwrapGit(await ctx.repo.headSha()) : undefined;
  await appendLines(
    ctx,
    key,
    decision.row_id ?? 'validate_result',
    head === undefined
      ? notPassing.map(
          (verdict) =>
            `Validate returned ${verdict.goal_id} to Green; gaps: ${verdict.gaps.join('; ')}.`,
        )
      : [`Validate passed every Goal; HEAD ${head} is validated.`],
  );
  return {
    ...stored,
    state: head === undefined ? decision.state : { ...decision.state, validated_head: head },
    review_bundles: {},
    synthesizer_attempts: 0,
    memlog_entries: await memlogEntryCount(memlogPathOf(ctx, key)),
  };
}

/**
 * Concludes one validate Persona report: a successful (status 0) Reviewer result removes only its own Run from
 * State, a successful Synthesizer result concludes the Stage, and a failed (status 1) report is counted and
 * retried. Status 2 never reaches here: the run tool refuses it. Returns the record the caller commits.
 */
export async function reportValidateRun(
  ctx: ValidateContext,
  key: string,
  record: ServerRecord,
  report: RunReport,
): Promise<ServerRecord> {
  const stored: ServerRecord = {
    ...record,
    run_reports: { ...record.run_reports, [report.run_id]: report },
  };
  if (report.status === 1) return reportFailedRun(ctx, stored, report);
  const result = report.result;
  if (report.persona === REVIEWER_PERSONA) {
    if (result?.kind !== 'reviewer') {
      throw new ToolFailure('E_BAD_INPUT', 'A reviewer Run must report a reviewer result.');
    }
    return reviewerReported(ctx, stored, report.run_id, 0);
  }
  if (report.persona === SYNTHESIZER_PERSONA) {
    if (result?.kind !== 'synthesizer') {
      throw new ToolFailure('E_BAD_INPUT', 'A synthesizer Run must report a synthesizer result.');
    }
    return concludeValidate(ctx, key, stored, result.entries);
  }
  throw new ToolFailure(
    'E_NOT_AUTHORIZED',
    `Persona ${report.persona} does not report at validate.`,
  );
}
