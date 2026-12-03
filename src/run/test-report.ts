import { z } from 'zod';
import { boundText, redactText } from './output.js';

/**
 * A PRD Scenario ID is `S<goal>.<item>.<n>` (for example `S1.1.1`) at the very start of a test
 * title, followed by whitespace. Other prefixes, shorter forms and punctuation suffixes do not count.
 */
export const SCENARIO_ID_PATTERN = /^(S\d+\.\d+\.\d+)\s/;

export type CaseStatus = 'passed' | 'failed' | 'skipped' | 'pending' | 'todo';
export type FailureKind = 'assertion' | 'timeout' | 'import_or_compile' | 'setup' | 'runtime_error';

/**
 * Red-stage meaning of a failure. Only a genuine assertion counts as an expected failure; every
 * other kind means the test failed for a wrong reason and goes back to Red.
 */
export const FAILURE_CLASS: Readonly<Record<FailureKind, 'expected' | 'wrong_reason'>> = {
  assertion: 'expected',
  timeout: 'wrong_reason',
  import_or_compile: 'wrong_reason',
  setup: 'wrong_reason',
  runtime_error: 'wrong_reason',
};
export type FailureOrigin = 'case' | 'file';

export interface CaseFailure {
  kind: FailureKind;
  message: string;
  truncated: boolean;
}

export interface NormalizedCase {
  file: string;
  fullName: string;
  title: string;
  scenarioIds: string[];
  status: CaseStatus;
  failure: CaseFailure | null;
}

export interface ReportFailure extends CaseFailure {
  origin: FailureOrigin;
  file: string;
  fullName: string | null;
  scenarioIds: string[];
}

export interface ReportCounters {
  files: number;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  pending: number;
  todo: number;
  fileFailures: number;
}

export interface TestReport {
  counters: ReportCounters;
  cases: NormalizedCase[];
  droppedCases: number;
  /** File-level failures (import, compile, setup), kept before case failures. */
  fileFailures: ReportFailure[];
  /** Every failure, file-level first, capped at `maxFailures`. */
  failures: ReportFailure[];
  droppedFailures: number;
  /** True when any file-level failure exists, so the caller can block the whole wave. */
  blocksWave: boolean;
}

export interface ReportOptions {
  /** Maximum number of cases kept in the report. Counters always include every case. */
  maxCases?: number;
  /** Maximum number of failures kept. Counters always include every failure. */
  maxFailures?: number;
  /** Maximum characters kept per failure message. */
  maxMessageChars?: number;
  /** Known secret values removed from messages before they are stored. */
  secretValues?: readonly string[];
}

export type ParseResult = { ok: true; report: TestReport } | { ok: false; reason: 'malformed' };

const STATUS = z.enum(['passed', 'failed', 'skipped', 'pending', 'todo']);

// Shape captured from Vitest 5.1.0's JSON reporter (see test/run/fixtures/vitest-5.1.0).
const assertionSchema = z.object({
  ancestorTitles: z.array(z.string()),
  fullName: z.string(),
  status: STATUS,
  title: z.string(),
  failureMessages: z.array(z.string()),
});

const fileSchema = z.object({
  name: z.string(),
  status: STATUS,
  message: z.string(),
  assertionResults: z.array(assertionSchema),
});

const vitestReportSchema = z.object({
  testResults: z.array(fileSchema),
});

type VitestFile = z.infer<typeof fileSchema>;
type VitestAssertion = z.infer<typeof assertionSchema>;

const TIMEOUT_PATTERN = /\b(?:Test|Hook) timed out in \d+ms/;
const ASSERTION_PATTERN = /^(?:[\w$.]+\.)?AssertionError\b/;
const IMPORT_OR_COMPILE_PATTERN =
  /Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND|Failed to (?:load|resolve)|Failed to resolve import|Transform failed|SyntaxError|Cannot use import statement/;

/** Classifies a test-body failure. Timeouts come first; an AssertionError is an expected assertion even if its text mentions a syntax word. */
export function classifyCaseFailure(message: string): FailureKind {
  if (TIMEOUT_PATTERN.test(message)) return 'timeout';
  if (ASSERTION_PATTERN.test(message)) return 'assertion';
  if (IMPORT_OR_COMPILE_PATTERN.test(message)) return 'import_or_compile';
  return 'runtime_error';
}

/** Classifies a file-level failure, where no test body ran at all. */
export function classifyFileFailure(message: string): FailureKind {
  if (TIMEOUT_PATTERN.test(message)) return 'timeout';
  if (IMPORT_OR_COMPILE_PATTERN.test(message)) return 'import_or_compile';
  return 'setup';
}

export function scenarioIdsFromTitle(title: string): string[] {
  const id = SCENARIO_ID_PATTERN.exec(title)?.[1];
  return id === undefined ? [] : [id];
}

/** Redacts and bounds untrusted report text before it is stored; every stored message passes through here. */
function toFailure(
  text: string,
  kind: FailureKind,
  options: Required<Pick<ReportOptions, 'maxMessageChars'>> & ReportOptions,
): CaseFailure {
  const bounded = boundText(redactText(text, options.secretValues ?? []), options.maxMessageChars);
  return { kind, message: bounded.text, truncated: bounded.truncated };
}

function isFileFailure(file: VitestFile): boolean {
  if (file.message.length > 0) return true;
  return (
    file.status === 'failed' && !file.assertionResults.some((result) => result.status === 'failed')
  );
}

function caseFailure(
  result: VitestAssertion,
  options: Required<Pick<ReportOptions, 'maxMessageChars'>> & ReportOptions,
): CaseFailure | null {
  if (result.status !== 'failed') return null;
  const combined = result.failureMessages.join('\n\n');
  return toFailure(combined, classifyCaseFailure(combined), options);
}

function fileFailure(
  file: VitestFile,
  options: Required<Pick<ReportOptions, 'maxMessageChars'>> & ReportOptions,
): CaseFailure {
  return toFailure(file.message, classifyFileFailure(file.message), options);
}

function emptyCounters(files: number): ReportCounters {
  return {
    files,
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    pending: 0,
    todo: 0,
    fileFailures: 0,
  };
}

function countStatus(counters: ReportCounters, status: CaseStatus): void {
  counters.total += 1;
  counters[status] += 1;
}

/**
 * Normalizes a parsed Vitest 5.1.0 JSON report. Parsing is pure: it never reads files or runs
 * processes, and it reports a malformed payload instead of guessing at its contents.
 */
export function parseVitestReport(raw: unknown, options: ReportOptions = {}): ParseResult {
  const parsed = vitestReportSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'malformed' };

  const maxCases = options.maxCases ?? 2_000;
  const maxFailures = options.maxFailures ?? 50;
  const resolved = { ...options, maxMessageChars: options.maxMessageChars ?? 2_000 };
  const counters = emptyCounters(parsed.data.testResults.length);
  const cases: NormalizedCase[] = [];
  const fileFailures: ReportFailure[] = [];
  const caseFailures: ReportFailure[] = [];

  for (const file of parsed.data.testResults) {
    if (isFileFailure(file)) {
      counters.fileFailures += 1;
      const failure = fileFailure(file, resolved);
      fileFailures.push({
        ...failure,
        origin: 'file',
        file: file.name,
        fullName: null,
        scenarioIds: [],
      });
    }
    for (const result of file.assertionResults) {
      countStatus(counters, result.status);
      const failure = caseFailure(result, resolved);
      const scenarioIds = scenarioIdsFromTitle(result.title);
      cases.push({
        file: file.name,
        fullName: result.fullName,
        title: result.title,
        scenarioIds,
        status: result.status,
        failure,
      });
      if (failure !== null) {
        caseFailures.push({
          ...failure,
          origin: 'case',
          file: file.name,
          fullName: result.fullName,
          scenarioIds,
        });
      }
    }
  }

  const allFailures = [...fileFailures, ...caseFailures];
  const failures = allFailures.slice(0, maxFailures);
  return {
    ok: true,
    report: {
      counters,
      cases: cases.slice(0, maxCases),
      droppedCases: Math.max(0, cases.length - maxCases),
      fileFailures: fileFailures.slice(0, maxFailures),
      failures,
      droppedFailures: allFailures.length - failures.length,
      blocksWave: counters.fileFailures > 0,
    },
  };
}
