/**
 * The tool-owned Stages of the B6 path: Wave triage, Checks and the blocking Trace. The server runs them
 * itself, so no Persona or Conductor call is needed: each one runs the configured argv (never a shell),
 * writes its evidence, and returns the engine event that routes the next Stage. No model API is called.
 */
import { stringify } from 'yaml';
import { parseSpec } from '../engine/docs.js';
import { effectiveExpectation } from '../engine/overrides.js';
import { currentWaveGoals } from '../engine/waves.js';
import type { Event, PendingTriage, Plan, ServerRecord, Stage } from '../engine/schemas.js';
import { buildTraceChain, type TraceChain } from '../engine/trace.js';
import {
  classifyTriage,
  type FileFailure,
  type PlannedScenario,
  type TestObservation,
  type TestRunObservation,
} from '../engine/triage.js';
import type { ChecksResult, RunnerFailureKind, TestRunResult } from '../run/test-runner.js';
import type { FailureKind, NormalizedCase } from '../run/test-report.js';
import type { AgentflowConfig } from '../workspace/config.js';
import { readDocument, writeDocument } from '../workspace/documents.js';
import { readCurrentPlan } from './doc.js';
import {
  executeChecks,
  executeTests,
  LATEST_OUTPUT_DOCUMENT,
  presentChecks,
  presentTestRun,
} from './run.js';
import { ToolFailure } from './tool-support.js';

/** The Stages the server runs itself on the B6 path. Every other tool Stage is left to a later Bolt. */
export type ChainedStage = 'implement:triage' | 'checks' | 'trace';
const CHAINED: ReadonlySet<Stage> = new Set<Stage>(['implement:triage', 'checks', 'trace']);

export function isChainedStage(stage: Stage): stage is ChainedStage {
  return CHAINED.has(stage);
}

/**
 * The two runner calls the server stages make. The real ones run the configured argv; a test may inject
 * deterministic results for ordering tests. Each call still receives the Ticket's own configuration.
 */
export interface StageRunners {
  tests(root: string, settings: AgentflowConfig): Promise<TestRunResult>;
  checks(root: string, settings: AgentflowConfig): Promise<ChecksResult>;
}

export const DEFAULT_STAGE_RUNNERS: StageRunners = { tests: executeTests, checks: executeChecks };

/** The file a runner-level failure is reported against: it names no test, so it blocks the whole Wave. */
const RUNNER_FILE = 'test runner';

/** The first line of a message: the Failure Signature hashes only that, never a stack or raw output. */
function firstLine(message: string | undefined): string {
  return (message ?? '').split('\n')[0] ?? '';
}

/**
 * A runner that produced no usable report failed for a reason no Scenario can own. A timeout is its own
 * wrong-reason kind; every other runner-level failure is a setup failure. Both send the Goal back to Red.
 */
function runnerFailureKind(kind: RunnerFailureKind): FailureKind {
  return kind === 'timeout' ? 'timeout' : 'setup';
}

function caseObservation(test: NormalizedCase): TestObservation {
  const failure = test.failure;
  return {
    title: test.title,
    outcome: test.status,
    file: test.file,
    ...(failure === null
      ? {}
      : { failure_kind: failure.kind, message: firstLine(failure.message) }),
  };
}

/** The normalized observation of one runner result: its test cases and file-level failures. */
export function observationOf(result: TestRunResult): TestRunObservation {
  const report = result.report;
  if (report !== null) {
    return {
      tests: report.cases.map(caseObservation),
      file_failures: report.fileFailures.map((failure): FileFailure => ({
        file: failure.file,
        kind: failure.kind,
        message: firstLine(failure.message),
      })),
    };
  }
  const failure = result.runnerFailure;
  return {
    tests: [],
    file_failures:
      failure === null
        ? []
        : [
            {
              file: RUNNER_FILE,
              kind: runnerFailureKind(failure.kind),
              message: firstLine(failure.message),
            },
          ],
  };
}

/** The Goal ids of the current Wave: the cursor's Goals, in the order the schedule gave them. */
export function waveGoalsOf(record: ServerRecord): string[] {
  const cursor = record.state.cursor;
  if (cursor === undefined) {
    throw new ToolFailure(
      'E_INVALID_TRANSITION',
      'The Ticket has no Goal cursor; approve the Plan first.',
    );
  }
  return currentWaveGoals(cursor);
}

/** Every planned Scenario of the Wave's Goals, with the expectation its Plan tag declares. */
export function waveScenarios(
  plan: Plan,
  goals: readonly string[],
  overrides: ServerRecord['overrides'] = {},
): PlannedScenario[] {
  return plan.goals
    .filter((goal) => goals.includes(goal.id))
    .flatMap((goal) =>
      goal.items.flatMap((item) =>
        item.scenarios.map((scenario) => ({
          id: scenario.id,
          goal: goal.id,
          // A human override replaces the expectation for triage only; the Plan keeps its tag.
          expectation: effectiveExpectation(scenario, overrides),
        })),
      ),
    );
}

/** What one tool Stage produced: the routing event, the output it leaves for the next Persona, and a memlog line. */
export interface StageOutcome {
  readonly event: Event;
  readonly output: string;
  readonly summary: string;
  /** The anomaly findings a triage leaves for a human Gate decision, stored on the record. */
  readonly pending?: PendingTriage;
}

/** One Red Wave's tests: every planned Scenario classified, then one triage_result for the routed Goal. */
async function triageStage(
  root: string,
  key: string,
  record: ServerRecord,
  settings: AgentflowConfig,
  runners: StageRunners,
): Promise<StageOutcome> {
  const scenarios = waveScenarios(
    await readCurrentPlan(root, key, record),
    waveGoalsOf(record),
    record.overrides,
  );
  if (scenarios.length === 0) {
    throw new ToolFailure('E_INVALID_TRANSITION', 'The Wave has no planned Scenario to triage.');
  }
  const result = await runners.tests(root, settings);
  const triage = classifyTriage(scenarios, observationOf(result));
  const event: Event = {
    type: 'triage_result',
    goal: triage.goal,
    result: triage.result,
    payload: triage.payload,
    ...(triage.failure === undefined ? {} : { failure: triage.failure }),
  };
  return {
    event,
    output: JSON.stringify(presentTestRun(result), null, 2),
    summary: `Triage of the Wave: ${triage.result} for ${triage.goal}.`,
    // An anomaly is left for the human: its findings are stored with the record the Gate decision reads.
    ...(triage.result === 'other_anomaly'
      ? { pending: { goal: triage.goal, findings: triage.findings } }
      : {}),
  };
}

/** The configured Checks, each run as argv in order; a failing Check returns the Goal Phase with its output. */
async function checksStage(
  root: string,
  settings: AgentflowConfig,
  runners: StageRunners,
): Promise<StageOutcome> {
  const result = await runners.checks(root, settings);
  return {
    event: { type: 'check_result', result: result.outcome === 'passed' ? 'pass' : 'fail' },
    output: JSON.stringify(presentChecks(result), null, 2),
    summary: `Checks ${result.outcome}: ${result.counters.passed} of ${result.counters.total} passed.`,
  };
}

/**
 * The full-chain Trace: the Spec, the current Plan and one full test run. The server writes trace.yml
 * itself, so the evidence is never supplied by a Persona. A gap returns its Goals to Green, and when a gap
 * names no Goal every Goal of the Wave goes back.
 */
async function traceStage(
  root: string,
  key: string,
  record: ServerRecord,
  settings: AgentflowConfig,
  runners: StageRunners,
): Promise<StageOutcome> {
  const goals = waveGoalsOf(record);
  const spec = parseSpec((await readDocument(root, key, 'requirements.md')).toString('utf8'));
  const plan = await readCurrentPlan(root, key, record);
  const result = await runners.tests(root, settings);
  const chain: TraceChain = buildTraceChain({ spec, plan, observation: observationOf(result) });
  await writeDocument(root, key, 'trace.yml', traceDocument(chain));
  const returned = chain.goals.length > 0 ? chain.goals : goals;
  return {
    event: { type: 'trace_result', gap: chain.blocking, goals: chain.blocking ? returned : [] },
    output: JSON.stringify(presentTestRun(result), null, 2),
    summary: chain.blocking
      ? `Trace has ${chain.gaps.length} gap(s); ${returned.join(', ')} return to Green.`
      : 'Trace is clean: every Acceptance Criterion reaches a passing test.',
  };
}

/** The trace.yml body: deterministic for the same inputs, with no timestamp or host detail. */
export function traceDocument(chain: TraceChain): string {
  return stringify({
    blocking: chain.blocking,
    goals: chain.goals,
    gaps: chain.gaps,
    rows: chain.rows,
  });
}

/**
 * Runs one tool Stage, writes the output the next Persona's bundle reads, and returns the routing event.
 * Throws a ToolFailure when the stage cannot run (missing configuration, no Plan, no cursor).
 */
export async function runChainedStage(
  stage: ChainedStage,
  root: string,
  key: string,
  record: ServerRecord,
  settings: AgentflowConfig,
  runners: StageRunners = DEFAULT_STAGE_RUNNERS,
): Promise<StageOutcome> {
  const outcome =
    stage === 'implement:triage'
      ? await triageStage(root, key, record, settings, runners)
      : stage === 'checks'
        ? await checksStage(root, settings, runners)
        : await traceStage(root, key, record, settings, runners);
  await writeDocument(root, key, LATEST_OUTPUT_DOCUMENT, outcome.output);
  return outcome;
}
