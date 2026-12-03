import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { failureSignature } from '../engine/signature.js';
import {
  CommitFactSchema,
  GoalPhaseSchema,
  RunReportSchema,
  RunResultSchema,
  RunSnapshotSchema,
  StatusCodeSchema,
  requiresCommit,
  type CommitFact,
  type Goal,
  type GoalPhase,
  type Plan,
  type RunReport,
  type RunResult,
  type RunSnapshot,
  type ServerRecord,
  type Stage,
  type StatusCode,
  type ToolEnvelope,
} from '../engine/schemas.js';
import type { Repo } from '../git/repo.js';
import { takeSnapshot, verifyCommitTree } from '../git/snapshot.js';
import { RunInputError } from '../run/argv.js';
import {
  runChecks,
  runTests,
  type ChecksResult,
  type RunnerFailureKind,
  type TestRunResult,
} from '../run/test-runner.js';
import {
  FAILURE_CLASS,
  type FailureKind,
  type ReportCounters,
  type ReportFailure,
} from '../run/test-report.js';
import { readMemlog } from '../store/append-log.js';
import { isMissingFile } from '../store/fs-error.js';
import { composeFramework } from '../workspace/personas.js';
import { readDocument } from '../workspace/documents.js';
import { readAgentflowFile } from '../workspace/agentflow-file.js';
import { effectiveExpectation, overrideNote, type Overrides } from '../engine/overrides.js';
import { getRepoPaths } from '../workspace/paths.js';
import type { AgentflowConfig } from '../workspace/config.js';
import { buildBundle, type BuiltBundle, type BundleInputs } from '../bundles/build.js';
import { presentBounded, untrustedBlock } from '../bundles/present.js';
import { ok } from './envelope.js';
import { readCurrentPlan } from './doc.js';
import { storedHandoffFor } from './handoff.js';
import {
  ESCALATION_PERSONA,
  ESCALATION_STAGE,
  escalationHandoffText,
  reportEscalationRun,
  reportFailedEscalation,
  type EscalationReportContext,
} from './escalation.js';
import {
  REVIEWER_PERSONA,
  SYNTHESIZER_PERSONA,
  reportValidateRun,
  reviewBundleTextOf,
  reviewTokenBudget,
  reviewerResultsText,
  type ValidateContext,
} from './validate.js';
import {
  LAST_END_SNAPSHOT,
  ToolFailure,
  commitSnapshotKey,
  createToolSupport,
  endSnapshotKey,
  loadSettings,
  newRunId,
  startSnapshotKey,
  requireCurrentGoal,
  runCall,
  unwrapEnvelope,
  unwrapGit,
  type RunAuthority,
  type RunGuard,
  type ToolSupportOptions,
} from './tool-support.js';

/** Work slots (Goal section, test output, changed files) are capped at this many tokens each. */
const WORK_SLOT_TOKENS = 1500;
const CHECK_OUTPUT_TOKENS = 500;
const FAILURE_MESSAGE_TOKENS = 300;
/** A failure payload carries at most this many lines of its message. */
const FAILURE_MESSAGE_LINES = 15;
const CHECK_TIMEOUT_MS = 600_000;
/** The server-written document holding the latest test or Check output, read by the next Persona bundle. */
export const LATEST_OUTPUT_DOCUMENT = 'latest-output.md';
const MEMLOG_TAIL_LINES = 20;

const RunKeyInputSchema = z.object({ key: z.string().min(1), run_id: z.string().min(1) }).strict();

const RunReportInputSchema = z
  .object({
    key: z.string().min(1),
    run_id: z.string().min(1),
    status: StatusCodeSchema,
    summary: z.string().optional(),
    reason: z.string().optional(),
    failure: z.unknown().optional(),
    result: RunResultSchema.optional(),
  })
  .strict();
type RunReportInput = z.infer<typeof RunReportInputSchema>;

/** The report fields a Persona controls, with the Run's identity taken from the Run itself. */
interface ReportCandidate {
  run_id: string;
  stage: Stage;
  persona: string;
  status: StatusCode;
  summary?: string;
  reason?: string;
  failure?: unknown;
  result?: RunResult;
}

/** The commit facts only the server can supply for a successful Run. */
interface ServerFacts {
  commit: CommitFact;
  end_snapshot: RunSnapshot;
}

export interface RunToolsOptions extends ToolSupportOptions {
  /** The repository a Run's end Snapshot and commit are checked against. */
  repo: Repo;
  /** The workspace whose settings, personas and Current Plan are read. */
  workspaceRoot: string;
  /** The Run id source the validate Stage's dispatches use; the server's random ids when absent. */
  ids?: () => string;
}

export interface RunFailureOutput {
  source: 'case' | 'file';
  name: string;
  location: string;
  scenario_ids: string[];
  kind: FailureKind;
  class: 'expected' | 'wrong_reason';
  signature: string;
  message: string;
}

export interface TestRunOutput {
  outcome: TestRunResult['outcome'];
  exit_code: number | null;
  timed_out: boolean;
  runner_failure: { kind: RunnerFailureKind; message: string } | null;
  counters: ReportCounters | null;
  dropped_failures: number;
  failures: RunFailureOutput[];
}

export interface CheckOutput {
  id: string;
  kind: string;
  outcome: string;
  exit_code: number | null;
  timed_out: boolean;
  truncated: boolean;
  output: string;
}

export interface ChecksOutput {
  outcome: ChecksResult['outcome'];
  counters: ChecksResult['counters'];
  checks: CheckOutput[];
}

/** The Persona-facing Run tools: the Run Report, the Input Bundle, and the test and Check runs. */
export function createRunTools(options: RunToolsOptions) {
  const { repo, workspaceRoot: root, fileLayer } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const ids = options.ids ?? newRunId;
  const support = createToolSupport(options);
  const guard: RunGuard = { root, bootId: options.bootId };
  const validateContext: ValidateContext = {
    root,
    home: options.home,
    repoId: options.repoId,
    repo,
    bootId: options.bootId,
    now,
    ids,
    fileLayer,
  };
  const escalationContext: EscalationReportContext = {
    root,
    repo,
    home: options.home,
    repoId: options.repoId,
    bootId: options.bootId,
    now,
    ids,
    fileLayer,
  };

  /**
   * The commit facts of a successful Run, from the server alone: the commit commit_prepare recorded and
   * the end Snapshot it holds. The commit must hold that end Snapshot, and the working tree must still
   * match the commit, so an edit made after the commit is refused.
   */
  async function serverFacts(runId: string, record: ServerRecord): Promise<ServerFacts> {
    const commitEntry = record.snapshots[commitSnapshotKey(runId)];
    const recorded = CommitFactSchema.safeParse({ sha: commitEntry?.head, tree: commitEntry?.id });
    const endSnapshot = RunSnapshotSchema.safeParse(record.snapshots[endSnapshotKey(runId)]);
    if (!endSnapshot.success) {
      throw new ToolFailure(
        'E_INVALID_TRANSITION',
        `Run ${runId} has no commit_prepare result; commit the Run before reporting success.`,
      );
    }
    const commit = recorded.success
      ? recorded.data
      : await unchangedRunCommit(runId, record, endSnapshot.data);
    const { sha } = commit;
    if (!unwrapGit(await verifyCommitTree(repo, sha, endSnapshot.data.id))) {
      throw new ToolFailure(
        'E_TREE_DIRTY',
        `The commit of Run ${runId} does not hold its end Snapshot.`,
      );
    }
    const current = unwrapGit(await takeSnapshot(repo, { now }));
    if (!unwrapGit(await verifyCommitTree(repo, sha, current.id))) {
      throw new ToolFailure('E_TREE_DIRTY', `Run ${runId} changed files after its commit.`);
    }
    return { commit, end_snapshot: endSnapshot.data };
  }

  /**
   * A Run that changed nothing has no commit of its own (commit_prepare records none for `no-changes`).
   * It is attributed to HEAD, but only when its start and end trees are the same and HEAD holds that tree,
   * so a success never names a commit that does not hold the work the Run ended with.
   */
  async function unchangedRunCommit(
    runId: string,
    record: ServerRecord,
    endSnapshot: RunSnapshot,
  ): Promise<CommitFact> {
    const start = record.snapshots[startSnapshotKey(runId)];
    if (start?.id !== endSnapshot.id) {
      throw new ToolFailure(
        'E_INVALID_TRANSITION',
        `Run ${runId} has no commit_prepare result; commit the Run before reporting success.`,
      );
    }
    const head = unwrapGit(await repo.headSha());
    if (!unwrapGit(await verifyCommitTree(repo, head, endSnapshot.id))) {
      throw new ToolFailure(
        'E_TREE_DIRTY',
        `Run ${runId} changed no files, but HEAD does not hold its end Snapshot.`,
      );
    }
    return { sha: head, tree: endSnapshot.id };
  }

  /**
   * An identical repeat returns the stored report, and the stored server facts are reused. A repeat with
   * another status, or other content, is a conflict and is refused.
   */
  function replayOrRefuse(
    stored: RunReport,
    candidate: ReportCandidate,
  ): ToolEnvelope<{ report: RunReport }> {
    if (candidate.status !== stored.status || !sameContent(stored, candidate)) {
      throw new ToolFailure(
        'E_INVALID_TRANSITION',
        `Run ${stored.run_id} already reported different content.`,
      );
    }
    return ok({ report: stored });
  }

  async function runReport(input: unknown): Promise<ToolEnvelope<{ report: RunReport }>> {
    return runCall(support, guard, input, {
      tool: 'run_report',
      schema: RunReportInputSchema,
      replayable: true,
      body: async (parsed: RunReportInput, authority: RunAuthority, record) => {
        const candidate = reportCandidate(parsed, authority);
        if (authority.report !== undefined) return replayOrRefuse(authority.report, candidate);
        if (parsed.result && 'goal' in parsed.result && parsed.result.goal !== undefined) {
          requireCurrentGoal(record, parsed.result.goal);
        }
        if (parsed.status === 0 && parsed.result === undefined) {
          throw new ToolFailure('E_BAD_INPUT', 'A successful Run must report its result.');
        }
        // A Persona that can hand off must store its Handoff before it reports stuck (FR-24).
        if (
          parsed.status === 2 &&
          authority.persona.tools.includes('handoff_create') &&
          storedHandoffFor(record, authority.runId) === undefined
        ) {
          throw new ToolFailure(
            'E_INVALID_TRANSITION',
            `Run ${authority.runId} has no stored Handoff; call handoff_create before reporting status 2.`,
          );
        }
        // A read-only validate Persona cannot hand off: its uncertainty is a partial or missing verdict (FR-22, FR-23).
        if (authority.stage === 'validate' && parsed.status === 2) {
          throw new ToolFailure(
            'E_BAD_INPUT',
            'Reviewer/Synthesizer cannot report Status Code 2; express uncertainty as a partial or missing verdict instead.',
          );
        }
        // A validate Persona's status 0 or 1 report is concluded here, not through the Stage Graph (FR-22, FR-23).
        if (authority.stage === 'validate') {
          const report = parseReport(candidate);
          await support.commitRecord(
            parsed.key,
            await reportValidateRun(validateContext, parsed.key, record, report),
          );
          return ok({ report });
        }
        const facts =
          parsed.status === 0 && requiresCommit(authority.stage)
            ? await serverFacts(authority.runId, record)
            : undefined;
        const report = parseReport({ ...candidate, ...facts });
        // An escalation's successful report is concluded here: its result is the Stage Graph's escalation_result (FR-25).
        if (authority.stage === ESCALATION_STAGE && parsed.status === 0) {
          await support.commitRecord(
            parsed.key,
            await reportEscalationRun(escalationContext, parsed.key, record, report),
          );
          return ok({ report });
        }
        // A failed escalation Run is counted and relaunched or escalated to a checkpoint in the tool layer (FR-25).
        if (authority.stage === ESCALATION_STAGE && parsed.status === 1) {
          await support.commitRecord(
            parsed.key,
            await reportFailedEscalation(escalationContext, parsed.key, record, report),
          );
          return ok({ report });
        }
        await support.commitRecord(parsed.key, {
          ...record,
          run_reports: { ...record.run_reports, [report.run_id]: report },
        });
        return ok({ report });
      },
    });
  }

  async function bundleGet(input: unknown): Promise<ToolEnvelope<BuiltBundle>> {
    return runCall(support, guard, input, {
      tool: 'bundle_get',
      schema: RunKeyInputSchema,
      body: async (parsed, authority, record) => {
        const framework = unwrapEnvelope(composeFramework(authority.config, authority.persona.id));
        const reviewing =
          authority.persona.id === REVIEWER_PERSONA || authority.persona.id === SYNTHESIZER_PERSONA;
        return buildBundle({
          persona: authority.persona,
          phase: phaseOf(authority.stage),
          framework,
          inputs: {
            ...(await bundleInputs(parsed.key, record)),
            ...(await validateInputs(authority.persona.id, parsed.key, record, authority.runId)),
            ...escalationInputs(authority, record),
          },
          workBudgetTokens: reviewing ? await reviewTokenBudget(root) : WORK_SLOT_TOKENS,
        });
      },
    });
  }

  /** The slot only the escalation Persona reads: the stored Handoff of the stuck Run it resolves (FR-25). */
  function escalationInputs(authority: RunAuthority, record: ServerRecord): BundleInputs {
    if (authority.persona.id !== ESCALATION_PERSONA) return {};
    const handoff = escalationHandoffText(
      record,
      authority.persona,
      authority.config.basePrompt.path,
    );
    return handoff === undefined ? {} : { handoff };
  }

  /** The slots only validate's Personas read: a Reviewer's own Review Bundle, and the Synthesizer's Reviewer results. */
  async function validateInputs(
    persona: string,
    key: string,
    record: ServerRecord,
    runId: string,
  ): Promise<BundleInputs> {
    if (persona === REVIEWER_PERSONA) {
      return { reviewBundle: await reviewBundleTextOf(validateContext, key, record, runId) };
    }
    if (persona === SYNTHESIZER_PERSONA) return { reviewerResults: reviewerResultsText(record) };
    return {};
  }

  /** The inputs a Persona's bundle is built from: the current Goal section only, never the whole Plan. */
  async function bundleInputs(key: string, record: ServerRecord): Promise<BundleInputs> {
    const changed = record.snapshots[LAST_END_SNAPSHOT]?.paths ?? [];
    return {
      goalSection: await currentGoalSection(key, record),
      ticket: await readOptionalDocument(key, 'ticket.json'),
      spec: await readOptionalDocument(key, 'requirements.md'),
      // A slot with no evidence yet is empty, never invented: no project context file, no output yet, no change.
      projectContext: (await readOptionalAgentflowText('project-context.md')) ?? '',
      preferencesPitfalls: await readOptionalAgentflowLines('preferences.md'),
      memlog: await readOptionalMemlog(key),
      // The latest test or Check output: a retry sees the failure it must fix, and a Refactor sees the Green Checks.
      testOutput: (await readOptionalDocument(key, LATEST_OUTPUT_DOCUMENT)) ?? '',
      // The Goal's changed files come from the last Run that ended, the Green Run for a Refactor.
      changedFiles: changed.join('\n'),
    };
  }

  async function readOptionalAgentflowText(name: string): Promise<string | undefined> {
    const text = await readAgentflowFile(root, name);
    return text === undefined || text.trim() === '' ? undefined : text;
  }

  async function readOptionalAgentflowLines(name: string): Promise<string[] | undefined> {
    const text = await readOptionalAgentflowText(name);
    if (text === undefined) return undefined;
    return text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  /** The Ticket's Memlog tail: the decisions made so far, most recent last. */
  async function readOptionalMemlog(key: string): Promise<string[] | undefined> {
    const text = await readMemlog(getRepoPaths(options.home, options.repoId, key).memlog);
    const lines = text.split('\n').filter((line) => line.trim().length > 0);
    return lines.length === 0 ? undefined : lines.slice(-MEMLOG_TAIL_LINES);
  }

  async function currentGoalSection(
    key: string,
    record: ServerRecord,
  ): Promise<string | undefined> {
    const goalId = record.state.cursor?.goal;
    if (goalId === undefined) return undefined;
    let plan: Plan;
    try {
      plan = await readCurrentPlan(root, key, record, fileLayer);
    } catch (error) {
      if (isMissingFile(error)) return undefined;
      throw error;
    }
    const goal = plan.goals.find(({ id }) => id === goalId);
    return goal === undefined ? undefined : renderGoalSection(goal, record.overrides);
  }

  async function readOptionalDocument(key: string, name: string): Promise<string | undefined> {
    try {
      return (await readDocument(root, key, name, { fileLayer })).toString('utf8');
    } catch (error) {
      if (isMissingFile(error)) return undefined;
      throw error;
    }
  }

  async function runTestsTool(input: unknown): Promise<ToolEnvelope<TestRunOutput>> {
    return runCall(support, guard, input, {
      tool: 'run_tests',
      schema: RunKeyInputSchema,
      body: async () => ok(presentTestRun(await executeTests(root, await loadSettings(root)))),
    });
  }

  async function runChecksTool(input: unknown): Promise<ToolEnvelope<ChecksOutput>> {
    return runCall(support, guard, input, {
      tool: 'run_checks',
      schema: RunKeyInputSchema,
      body: async () => ok(presentChecks(await executeChecks(root, await loadSettings(root)))),
    });
  }

  return {
    run_report: runReport,
    bundle_get: bundleGet,
    run_tests: runTestsTool,
    run_checks: runChecksTool,
  };
}

/**
 * One run of the configured test runner. The Persona's run_tests tool and the server's own triage and
 * trace stages both call this, so a Ticket's tests run the same way whoever asks.
 */
export async function executeTests(
  root: string,
  settings: AgentflowConfig,
): Promise<TestRunResult> {
  const runner = settings.runner;
  if (runner === undefined) {
    throw new ToolFailure('E_CONFIG_INVALID', 'runner is not configured in .agentflow/config.yml.');
  }
  return withRunnerInput(() =>
    runTests({
      runner: { kind: runner.kind, version: runner.version },
      argv: runner.argv,
      cwd: root,
      timeoutMs: runner.timeout_seconds * 1000,
      maxFailures: settings.failures.max,
    }),
  );
}

/** One run of every configured Check, in order: the Persona's run_checks tool and the server's Checks stage. */
export async function executeChecks(
  root: string,
  settings: AgentflowConfig,
): Promise<ChecksResult> {
  const checks = settings.checks;
  if (checks === undefined) {
    throw new ToolFailure(
      'E_CONFIG_INVALID',
      'checks are not configured in .agentflow/config.yml.',
    );
  }
  return withRunnerInput(() =>
    runChecks({
      checks: checks.map(({ id, kind, argv }) => ({ id, kind, argv })),
      cwd: root,
      timeoutMs: CHECK_TIMEOUT_MS,
    }),
  );
}

function reportCandidate(input: RunReportInput, authority: RunAuthority): ReportCandidate {
  return {
    run_id: authority.runId,
    stage: authority.stage,
    persona: authority.persona.id,
    status: input.status,
    ...(input.summary === undefined ? {} : { summary: input.summary }),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    ...(input.failure === undefined ? {} : { failure: input.failure }),
    ...(input.result === undefined ? {} : { result: input.result }),
  };
}

/**
 * Whether a stored report says what a candidate says. Compared on the fields the Persona controls, so
 * the server facts stored with a successful report never make an identical repeat look different.
 */
function sameContent(stored: RunReport, candidate: ReportCandidate): boolean {
  const replayed = parseReport({ ...candidate, ...factsOf(stored) });
  return isDeepStrictEqual(contentOf(stored), contentOf(replayed));
}

function contentOf(report: RunReport) {
  return {
    run_id: report.run_id,
    stage: report.stage,
    persona: report.persona,
    status: report.status,
    summary: report.summary,
    reason: report.reason,
    failure: report.failure,
    result: report.result,
  };
}

function factsOf(report: RunReport): Partial<ServerFacts> {
  if (report.commit === undefined || report.end_snapshot === undefined) return {};
  return { commit: report.commit, end_snapshot: report.end_snapshot };
}

function parseReport(candidate: unknown): RunReport {
  const parsed = RunReportSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new ToolFailure(
      'E_BAD_INPUT',
      parsed.error.issues.map((issue) => issue.message).join('; '),
    );
  }
  return parsed.data;
}

/** The Stage's Goal phase, or null when the Stage is not a Goal phase. */
function phaseOf(stage: Stage): GoalPhase | null {
  const phase = GoalPhaseSchema.safeParse(stage.replace(/^implement:/, ''));
  return phase.success ? phase.data : null;
}

/** The current Goal rendered alone: its criteria, files and checklist items with their Scenarios. */
function renderGoalSection(goal: Goal, overrides: Overrides = {}): string {
  const items = goal.items.flatMap((item) => [
    `- ${item.id}: ${item.description}`,
    ...item.scenarios.map(
      (scenario) =>
        `  - ${scenario.id} [${effectiveExpectation(scenario, overrides)}] given ${scenario.given}, when ${scenario.when}, then ${scenario.then}; assertion: ${scenario.assertion}${overrideNote(scenario, overrides) === undefined ? '' : '; ' + overrideNote(scenario, overrides)}`,
    ),
  ]);
  return [
    `Goal ${goal.id} (${goal.status})`,
    `Acceptance criteria: ${goal.acs.join(', ')}`,
    `Depends on: ${goal.depends_on.join(', ') || 'none'}`,
    `Files: ${goal.files.join(', ') || 'none'}`,
    'Checklist:',
    ...items,
  ].join('\n');
}

async function withRunnerInput<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof RunInputError) throw new ToolFailure('E_CONFIG_INVALID', error.message);
    throw error;
  }
}

/** Keeps at most `maxLines` lines; a cut message ends with a marker naming how many lines it lost. */
function boundLines(text: string, maxLines: number): string {
  const lines = text.split('\n');
  if (lines.length <= maxLines) return text;
  const kept = maxLines - 1;
  return [...lines.slice(0, kept), `[truncated: ${lines.length - kept} lines]`].join('\n');
}

/**
 * The one path for test and Check output a Persona reads: redacted, token-bounded, optionally
 * line-bounded, then delimited as untrusted data. Reports whether anything was cut.
 */
function presentData(
  source: string,
  body: string,
  maxTokens: number,
  maxLines?: number,
): { text: string; truncated: boolean } {
  const bounded = presentBounded(body, maxTokens);
  const lines = maxLines === undefined ? bounded.text : boundLines(bounded.text, maxLines);
  return {
    text: untrustedBlock(source, lines),
    truncated: bounded.truncated || lines !== bounded.text,
  };
}

function presentFailureText(source: string, text: string): string {
  return presentData(source, text, FAILURE_MESSAGE_TOKENS, FAILURE_MESSAGE_LINES).text;
}

function failureOutput(failure: ReportFailure): RunFailureOutput {
  const scenarioId = failure.scenarioIds[0] ?? failure.fullName ?? failure.file;
  return {
    source: failure.origin,
    name: failure.fullName ?? failure.file,
    location: failure.file,
    scenario_ids: failure.scenarioIds,
    kind: failure.kind,
    class: FAILURE_CLASS[failure.kind],
    signature: failureSignature({
      id: scenarioId,
      file_path: failure.file,
      message: failure.message,
    }),
    message: presentFailureText('test failure', failure.message),
  };
}

export function presentTestRun(result: TestRunResult): TestRunOutput {
  const report = result.report;
  const runnerFailure = result.runnerFailure;
  return {
    outcome: result.outcome,
    exit_code: result.exitCode,
    timed_out: result.timedOut,
    runner_failure:
      runnerFailure === null
        ? null
        : {
            kind: runnerFailure.kind,
            message: presentFailureText('runner output', runnerFailure.message),
          },
    counters: report?.counters ?? null,
    dropped_failures: report?.droppedFailures ?? 0,
    failures: (report?.failures ?? []).map(failureOutput),
  };
}

export function presentChecks(result: ChecksResult): ChecksOutput {
  return {
    outcome: result.outcome,
    counters: result.counters,
    checks: result.checks.map((check) => {
      const shown = presentData(`check ${check.id}`, check.output, CHECK_OUTPUT_TOKENS);
      return {
        id: check.id,
        kind: check.kind,
        outcome: check.outcome,
        exit_code: check.exitCode,
        timed_out: check.timedOut,
        truncated: check.truncated || shown.truncated,
        output: shown.text,
      };
    }),
  };
}
