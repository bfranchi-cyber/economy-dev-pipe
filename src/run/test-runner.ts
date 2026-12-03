import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunInputError, validateArgv } from './argv.js';
import { resolveCommand } from './command.js';
import type { Environment } from './env-profiles.js';
import { exec, type ExecResult } from './exec.js';
import { boundText, collectSecretValues, redactText } from './output.js';
import { parseVitestReport, type TestReport } from './test-report.js';

/** Runner versions whose JSON output shape has an authentic captured fixture. Anything else fails closed. */
export const VERIFIED_RUNNER_VERSIONS: Readonly<Record<RunnerKind, readonly string[]>> = {
  vitest: ['5.1.0'],
  jest: [],
};

export type RunnerKind = 'vitest' | 'jest';

export interface RunnerIdentity {
  kind: RunnerKind;
  version: string;
}

/** Command settings consumed as inputs; the configuration owner decides their values. */
export interface CommandOptions {
  cwd: string;
  timeoutMs: number;
  env?: Environment;
  configuredEnv?: Environment;
  scratchEnv?: Environment;
  configuredSecretKeys?: readonly string[];
  platform?: NodeJS.Platform;
  maxMessageChars?: number;
}

export interface TestRunInput extends CommandOptions {
  runner: RunnerIdentity;
  /** The base command. The runner appends the JSON reporter flags and the report path itself. */
  argv: readonly string[];
  maxCases?: number;
  maxFailures?: number;
}

export type RunnerFailureKind =
  'timeout' | 'tool_failure' | 'missing_report' | 'malformed_report' | 'unsupported_runner';

export interface RunnerFailure {
  kind: RunnerFailureKind;
  message: string;
  truncated: boolean;
}

export interface TestRunResult {
  /** `passed`: report with no failures and exit 0. `failed`: expected test failures. `runner_error`: no usable report. */
  outcome: 'passed' | 'failed' | 'runner_error';
  runner: RunnerIdentity;
  exitCode: number | null;
  timedOut: boolean;
  report: TestReport | null;
  runnerFailure: RunnerFailure | null;
}

export type CheckKind = 'typecheck' | 'lint' | 'format' | 'test';

export interface CheckCommand {
  id: string;
  kind: CheckKind;
  argv: readonly string[];
}

export interface RunChecksInput extends CommandOptions {
  checks: readonly CheckCommand[];
}

export type CheckOutcome = 'passed' | 'failed' | 'timeout' | 'tool_failure';

export interface CheckResult {
  id: string;
  kind: CheckKind;
  outcome: CheckOutcome;
  exitCode: number | null;
  timedOut: boolean;
  /** Bounded, redacted output. Empty for passing checks. */
  output: string;
  truncated: boolean;
}

export interface ChecksResult {
  outcome: 'passed' | 'failed';
  counters: { total: number; passed: number; failed: number };
  checks: CheckResult[];
}

const DEFAULT_MESSAGE_CHARS = 2_000;
const RESERVED_FLAG_PREFIXES = ['--reporter', '--outputFile', '--watch'];

function reservedFlagIn(argv: readonly string[]): string | undefined {
  return argv.find(
    (entry) =>
      entry === '-w' ||
      RESERVED_FLAG_PREFIXES.some((prefix) => entry === prefix || entry.startsWith(`${prefix}=`)),
  );
}

/** Per-runner argv rules. Vitest needs `run` so it never starts watch mode; Jest has no rule until it is verified. */
function requireRunnerArgv(kind: RunnerKind, argv: readonly string[]): void {
  if (kind === 'vitest' && !argv.includes('run')) {
    throw new RunInputError(
      'E_INVALID_ARGV',
      'the Vitest command must include `run` so it never starts watch mode',
    );
  }
}

function validateRunnerArgv(
  argv: readonly string[],
  kind: RunnerKind,
  platform: NodeJS.Platform,
): readonly [string, ...string[]] {
  const validated = validateArgv(argv, platform);
  const reserved = reservedFlagIn(validated);
  if (reserved !== undefined) {
    throw new RunInputError(
      'E_INVALID_ARGV',
      `${reserved} is set by the runner and may not be supplied`,
    );
  }
  requireRunnerArgv(kind, validated);
  return validated;
}

function environmentFor(options: CommandOptions): Environment {
  return options.env ?? process.env;
}

/** The inputs command resolution needs: the working directory, the platform, and the environment the child will see. */
function resolutionOptions(
  options: CommandOptions,
  platform: NodeJS.Platform,
): { cwd: string; platform: NodeJS.Platform; env: Environment } {
  return {
    cwd: options.cwd,
    platform,
    env: { ...environmentFor(options), ...options.configuredEnv },
  };
}

function secretsFor(options: CommandOptions): string[] {
  const merged: Environment = { ...environmentFor(options), ...options.configuredEnv };
  return collectSecretValues(merged, options.configuredSecretKeys ?? []);
}

function outputOf(result: ExecResult): string {
  return [result.stderr, result.stdout].filter((text) => text.length > 0).join('\n');
}

function runnerFailure(kind: RunnerFailureKind, message: string, limit: number): RunnerFailure {
  const bounded = boundText(message, limit);
  return { kind, message: bounded.text, truncated: bounded.truncated };
}

type ReportRead = { ok: true; value: unknown } | { ok: false; failure: RunnerFailure };

async function readJsonReport(reportPath: string, limit: number): Promise<ReportRead> {
  const text = await readFile(reportPath, 'utf8');
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown parse error';
    return {
      ok: false,
      failure: runnerFailure('malformed_report', `Report is not valid JSON: ${reason}`, limit),
    };
  }
}

/** The single place a command is spawned: repo-code environment profile, no shell, the caller's command settings. */
function execRepoCode(
  argv: readonly [string, ...string[]],
  options: CommandOptions,
  platform: NodeJS.Platform,
): Promise<ExecResult> {
  return exec(argv, {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    envProfile: 'repo-code',
    env: options.env,
    configuredEnv: options.configuredEnv,
    scratchEnv: options.scratchEnv,
    configuredSecretKeys: options.configuredSecretKeys,
    platform,
  });
}

/** Runs one Vitest invocation with the JSON reporter, normalizes its report, and classifies every runner-level failure. */
export async function runTests(input: TestRunInput): Promise<TestRunResult> {
  const platform = input.platform ?? process.platform;
  const argv = validateRunnerArgv(input.argv, input.runner.kind, platform);
  const limit = input.maxMessageChars ?? DEFAULT_MESSAGE_CHARS;

  const verified = VERIFIED_RUNNER_VERSIONS[input.runner.kind].includes(input.runner.version);
  if (!verified) {
    return {
      runner: input.runner,
      outcome: 'runner_error',
      exitCode: null,
      timedOut: false,
      report: null,
      runnerFailure: runnerFailure(
        'unsupported_runner',
        `${input.runner.kind} ${input.runner.version} has no verified report fixture`,
        limit,
      ),
    };
  }

  const command = resolveCommand(argv, resolutionOptions(input, platform));
  const scratch = await mkdtemp(join(tmpdir(), 'agentflow-tests-'));
  try {
    const reportPath = join(scratch, 'report.json');
    const result = await execRepoCode(
      [...command, '--reporter=json', `--outputFile=${reportPath}`],
      input,
      platform,
    );
    return await interpretRun(result, reportPath, input, limit);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function interpretRun(
  result: ExecResult,
  reportPath: string,
  input: TestRunInput,
  limit: number,
): Promise<TestRunResult> {
  const secrets = secretsFor(input);
  const runnerError = (failure: RunnerFailure): TestRunResult => ({
    runner: input.runner,
    outcome: 'runner_error',
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    report: null,
    runnerFailure: failure,
  });

  if (result.timedOut) {
    return runnerError(
      runnerFailure(
        'timeout',
        `Test process exceeded ${input.timeoutMs}ms and was terminated`,
        limit,
      ),
    );
  }
  if (!existsSync(reportPath)) {
    const detail = boundText(redactText(outputOf(result), secrets), limit).text;
    const kind = result.exitCode === null ? 'tool_failure' : 'missing_report';
    const reason =
      result.exitCode === null
        ? 'Runner did not start or was killed by a signal'
        : `Runner exited with code ${result.exitCode} without writing a JSON report`;
    return runnerError(runnerFailure(kind, `${reason}. Output: ${detail}`, limit));
  }

  const read = await readJsonReport(reportPath, limit);
  if (!read.ok) return runnerError(read.failure);

  const parsed = parseVitestReport(read.value, {
    maxCases: input.maxCases,
    maxFailures: input.maxFailures,
    maxMessageChars: limit,
    secretValues: secrets,
  });
  if (!parsed.ok) {
    return runnerError(
      runnerFailure('malformed_report', 'Report does not match the Vitest JSON shape', limit),
    );
  }

  const hasFailures = parsed.report.counters.failed > 0 || parsed.report.counters.fileFailures > 0;
  if (result.exitCode !== 0 && !hasFailures) {
    return runnerError(
      runnerFailure(
        'tool_failure',
        `Runner exited with code ${result.exitCode} but its report contains no failures`,
        limit,
      ),
    );
  }
  return {
    runner: input.runner,
    outcome: hasFailures ? 'failed' : 'passed',
    exitCode: result.exitCode,
    timedOut: false,
    report: parsed.report,
    runnerFailure: null,
  };
}

function checkOutcome(result: ExecResult): CheckOutcome {
  if (result.timedOut) return 'timeout';
  if (result.exitCode === null) return 'tool_failure';
  return result.exitCode === 0 ? 'passed' : 'failed';
}

/** Runs each check in order without a shell. Every check runs, even after an earlier failure, so the caller sees all results. */
export async function runChecks(input: RunChecksInput): Promise<ChecksResult> {
  const platform = input.platform ?? process.platform;
  const ids = new Set<string>();
  const planned = input.checks.map((check) => {
    if (check.id.length === 0 || ids.has(check.id)) {
      throw new RunInputError(
        'E_INVALID_RUN_INPUT',
        `check ids must be unique and non-empty: ${check.id}`,
      );
    }
    ids.add(check.id);
    return {
      ...check,
      argv: resolveCommand(validateArgv(check.argv, platform), resolutionOptions(input, platform)),
    };
  });
  const limit = input.maxMessageChars ?? DEFAULT_MESSAGE_CHARS;
  const secrets = secretsFor(input);

  const checks: CheckResult[] = [];
  for (const check of planned) {
    const result = await execRepoCode(check.argv, input, platform);
    const outcome = checkOutcome(result);
    const output =
      outcome === 'passed'
        ? { text: '', truncated: false }
        : boundText(redactText(outputOf(result), secrets), limit);
    checks.push({
      id: check.id,
      kind: check.kind,
      outcome,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      output: output.text,
      truncated: output.truncated,
    });
  }

  const passed = checks.filter((check) => check.outcome === 'passed').length;
  return {
    outcome: passed === checks.length ? 'passed' : 'failed',
    counters: { total: checks.length, passed, failed: checks.length - passed },
    checks,
  };
}
