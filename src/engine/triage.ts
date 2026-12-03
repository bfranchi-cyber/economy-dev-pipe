/**
 * Pure classification of one Red Wave's test run, by Scenario ID. The engine never runs tests and
 * never reads a runner's raw output: the caller normalizes each observation first.
 */

export type ScenarioExpectation = 'new' | 'change' | 'existing';

export interface PlannedScenario {
  id: string;
  goal: string;
  expectation: ScenarioExpectation;
}

/** Only `assertion` is an expected Red failure; every other kind is a wrong-reason failure. */
export type FailureKind = 'assertion' | 'timeout' | 'import_or_compile' | 'setup' | 'runtime_error';

export type TestOutcome = 'passed' | 'failed' | 'skipped' | 'pending' | 'todo';

export interface TestObservation {
  /** The test's own title; the engine derives any Scenario ID from its start. */
  title: string;
  outcome: TestOutcome;
  failure_kind?: FailureKind;
  /** The test file, repo-relative. Part of the Failure Signature of a wrong-reason failure. */
  file?: string;
  /** The first line of the failure message, already normalized by the runner adapter. */
  message?: string;
}

/** A file-level failure has no identifiable Scenario, so it affects every Goal in the Wave. */
export interface FileFailure {
  file: string;
  kind: FailureKind;
  message?: string;
}

/** The structured failure a wrong-reason triage carries: the same shape a Run Report failure uses. */
export interface TriageFailure {
  id?: string;
  file_path?: string;
  message?: string;
}

export interface TestRunObservation {
  tests: TestObservation[];
  file_failures: FileFailure[];
}

export type TriageVerdict = 'none' | 'wrong_reason' | 'other_anomaly';

export type TriageProblem =
  | 'missing_test'
  | 'passed_unexpectedly'
  | 'not_run'
  | 'existing_failed'
  | 'wrong_reason'
  | 'file_wrong_reason'
  | 'file_anomaly';

export interface TriageFinding {
  scenario_id?: string;
  goal: string;
  problem: TriageProblem;
}

export interface GoalTriage {
  goal: string;
  verdict: TriageVerdict;
}

export interface TriageResult {
  result: TriageVerdict;
  goal: string;
  goals: GoalTriage[];
  findings: TriageFinding[];
  payload: string;
  /** Present for a wrong-reason result: the first wrong-reason failure of the routed Goal. */
  failure?: TriageFailure;
}

const SCENARIO_TITLE_PREFIX = /^(S\d+\.\d+\.\d+)\s/;
const MAX_PAYLOAD_LENGTH = 2000;
const TRUNCATION_MARK = '\n[truncated]';
const ANOMALY_PROBLEMS: ReadonlySet<TriageProblem> = new Set([
  'missing_test',
  'passed_unexpectedly',
  'not_run',
  'existing_failed',
  'file_anomaly',
]);

/** The Scenario ID a test title carries: exactly at its start, and followed by whitespace. */
export function scenarioIdOf(title: string): string | undefined {
  return SCENARIO_TITLE_PREFIX.exec(title)?.[1];
}

function verdictOf(problem: TriageProblem): TriageVerdict {
  return ANOMALY_PROBLEMS.has(problem) ? 'other_anomaly' : 'wrong_reason';
}

function testProblem(
  expectation: ScenarioExpectation,
  test: TestObservation,
): TriageProblem | undefined {
  if (test.outcome !== 'passed' && test.outcome !== 'failed') return 'not_run';
  if (expectation === 'existing') return test.outcome === 'failed' ? 'existing_failed' : undefined;
  if (test.outcome === 'passed') return 'passed_unexpectedly';
  return test.failure_kind === 'assertion' ? undefined : 'wrong_reason';
}

function scenarioFindings(
  scenario: PlannedScenario,
  tests: readonly TestObservation[],
): TriageFinding[] {
  const mapped = tests.filter((test) => scenarioIdOf(test.title) === scenario.id);
  if (mapped.length === 0) {
    return [{ scenario_id: scenario.id, goal: scenario.goal, problem: 'missing_test' }];
  }
  return mapped.flatMap((test) => {
    const problem = testProblem(scenario.expectation, test);
    return problem ? [{ scenario_id: scenario.id, goal: scenario.goal, problem }] : [];
  });
}

/** Unattributable: a failed file blocks every Goal, and its missing tests are not anomalies. */
function fileFindings(failures: readonly FileFailure[], goals: readonly string[]): TriageFinding[] {
  return failures.flatMap((failure) =>
    goals.map((goal): TriageFinding => ({
      goal,
      problem: failure.kind === 'assertion' ? 'file_anomaly' : 'file_wrong_reason',
    })),
  );
}

function verdictForGoal(goal: string, findings: readonly TriageFinding[]): TriageVerdict {
  const verdicts = findings
    .filter((finding) => finding.goal === goal)
    .map((finding) => verdictOf(finding.problem));
  if (verdicts.includes('other_anomaly')) return 'other_anomaly';
  return verdicts.includes('wrong_reason') ? 'wrong_reason' : 'none';
}

/** The Goals of a plan, each once, in the order the plan first names them. */
export function uniqueGoalsOf(scenarios: readonly { goal: string }[]): string[] {
  return [...new Set(scenarios.map((scenario) => scenario.goal))];
}

function boundedPayload(findings: readonly TriageFinding[]): string {
  const text = findings
    .map((finding) =>
      [finding.goal, finding.scenario_id, finding.problem].filter(Boolean).join(' '),
    )
    .join('\n');
  if (text.length <= MAX_PAYLOAD_LENGTH) return text;
  return `${text.slice(0, MAX_PAYLOAD_LENGTH - TRUNCATION_MARK.length)}${TRUNCATION_MARK}`;
}

function worstVerdict(goals: readonly GoalTriage[]): TriageVerdict {
  if (goals.some((goal) => goal.verdict === 'other_anomaly')) return 'other_anomaly';
  return goals.some((goal) => goal.verdict === 'wrong_reason') ? 'wrong_reason' : 'none';
}

/**
 * The first wrong-reason failure of a Goal: the Failure its Red retry is counted against. A
 * file-level failure carries its own file and message, since it names no Scenario.
 */
function wrongReasonFailure(
  goal: string,
  scenarios: readonly PlannedScenario[],
  observation: TestRunObservation,
): TriageFailure | undefined {
  if (observation.file_failures.length > 0) {
    const failure = observation.file_failures.find((file) => file.kind !== 'assertion');
    return failure ? { file_path: failure.file, message: failure.message } : undefined;
  }
  const wrong = scenarios
    .filter((scenario) => scenario.goal === goal)
    .flatMap((scenario) =>
      observation.tests.filter(
        (test) =>
          scenarioIdOf(test.title) === scenario.id &&
          testProblem(scenario.expectation, test) === 'wrong_reason',
      ),
    );
  const test = wrong[0];
  return test ? { id: test.title, file_path: test.file, message: test.message } : undefined;
}

/**
 * Partitions one Red run by Scenario ID. An anomaly outranks a wrong-reason failure, and the
 * routed Goal is the first one in plan order that carries the overall verdict.
 */
export function classifyTriage(
  scenarios: readonly PlannedScenario[],
  observation: TestRunObservation,
): TriageResult {
  if (scenarios.length === 0) throw new Error('Triage needs at least one planned Scenario.');
  const goals = uniqueGoalsOf(scenarios);
  const findings =
    observation.file_failures.length > 0
      ? fileFindings(observation.file_failures, goals)
      : scenarios.flatMap((scenario) => scenarioFindings(scenario, observation.tests));
  const goalVerdicts = goals.map((goal) => ({ goal, verdict: verdictForGoal(goal, findings) }));
  const result = worstVerdict(goalVerdicts);
  const routed = goalVerdicts.find((goal) => goal.verdict === result)?.goal ?? goals[0] ?? '';
  const failure =
    result === 'wrong_reason' ? wrongReasonFailure(routed, scenarios, observation) : undefined;
  return {
    result,
    goal: routed,
    goals: goalVerdicts,
    findings,
    payload: boundedPayload(findings),
    ...(failure === undefined ? {} : { failure }),
  };
}
