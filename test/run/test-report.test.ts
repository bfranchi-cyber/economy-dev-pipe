import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FAILURE_CLASS,
  parseVitestReport,
  scenarioIdsFromTitle,
  type NormalizedCase,
} from '../../src/run/test-report.js';

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/vitest-5.1.0/project/', import.meta.url));

async function loadFixture(name: string): Promise<unknown> {
  return JSON.parse(await readFile(join(FIXTURE_DIR, name), 'utf8')) as unknown;
}

function cloneWithFileMessage(report: unknown, fileIndex: number, message: string): unknown {
  const copy = structuredClone(report) as { testResults: { message: string }[] };
  const file = copy.testResults[fileIndex];
  if (file === undefined) throw new Error('fixture has no such file entry');
  file.message = message;
  return copy;
}

function caseNamed(cases: readonly NormalizedCase[], scenarioId: string) {
  return cases.find((testCase) => testCase.scenarioIds[0] === scenarioId);
}

describe('run.test-report (Vitest 5.1.0 JSON reporter)', () => {
  it('counts files, tests and file-level failures from the captured combined run', async () => {
    const parsed = parseVitestReport(await loadFixture('combined-run.json'));

    expect(parsed).toMatchObject({
      ok: true,
      report: {
        counters: {
          files: 2,
          total: 5,
          passed: 1,
          failed: 3,
          skipped: 1,
          pending: 0,
          todo: 0,
          fileFailures: 1,
        },
      },
    });
  });

  it('extracts the PRD Scenario ID from each captured title that starts with one', async () => {
    const parsed = parseVitestReport(await loadFixture('mixed-only-run.json'));
    if (!parsed.ok) throw new Error(parsed.reason);

    expect(parsed.report.cases.map((testCase) => testCase.scenarioIds)).toEqual([
      ['S1.1.1'],
      ['S1.1.2'],
      ['S1.1.3'],
      ['S1.1.4'],
      ['S1.1.5'],
    ]);
  });

  it('accepts only S<goal>.<item>.<n> followed by whitespace at the start of a title', () => {
    expect(scenarioIdsFromTitle('S1.1.1 passes the scenario')).toEqual(['S1.1.1']);
    expect(scenarioIdsFromTitle('S1.1.10 has a two-digit ordinal')).toEqual(['S1.1.10']);
    expect(scenarioIdsFromTitle('S1.1 has no ordinal')).toEqual([]);
    expect(scenarioIdsFromTitle('S1.1.1suffix runs without a space')).toEqual([]);
    expect(scenarioIdsFromTitle('S1.1.1: colon instead of a space')).toEqual([]);
    expect(scenarioIdsFromTitle('S1.1.1')).toEqual([]);
    expect(scenarioIdsFromTitle('FR1 is another prefix entirely')).toEqual([]);
    expect(scenarioIdsFromTitle('XS1.1.1 has an arbitrary prefix')).toEqual([]);
    expect(scenarioIdsFromTitle('passes the plain scenario')).toEqual([]);
  });

  it('classifies a thrown AssertionError as an expected assertion failure', async () => {
    const parsed = parseVitestReport(await loadFixture('mixed-only-run.json'));
    if (!parsed.ok) throw new Error(parsed.reason);

    const assertion = caseNamed(parsed.report.cases, 'S1.1.2');
    expect(assertion?.failure?.kind).toBe('assertion');
    expect(assertion?.failure?.message.startsWith('AssertionError: expected')).toBe(true);
  });

  it('classifies a test that exceeded its timeout as timeout, not assertion', async () => {
    const parsed = parseVitestReport(await loadFixture('mixed-only-run.json'));
    if (!parsed.ok) throw new Error(parsed.reason);

    expect(caseNamed(parsed.report.cases, 'S1.1.4')?.failure?.kind).toBe('timeout');
  });

  it('classifies a real runtime TypeError as runtime_error, which is a wrong reason rather than an expected assertion', async () => {
    const parsed = parseVitestReport(await loadFixture('mixed-only-run.json'));
    if (!parsed.ok) throw new Error(parsed.reason);

    const runtime = caseNamed(parsed.report.cases, 'S1.1.5');
    expect(runtime?.failure?.kind).toBe('runtime_error');
    expect(FAILURE_CLASS[runtime?.failure?.kind ?? 'assertion']).toBe('wrong_reason');
    expect(FAILURE_CLASS.assertion).toBe('expected');
  });

  it('reports a file-level module resolution failure as import_or_compile with no cases and blocks the wave', async () => {
    const parsed = parseVitestReport(await loadFixture('combined-run.json'));
    if (!parsed.ok) throw new Error(parsed.reason);

    const fileFailure = parsed.report.fileFailures[0];
    expect(fileFailure?.kind).toBe('import_or_compile');
    expect(fileFailure?.file.endsWith('import-failure.test.mjs')).toBe(true);
    expect(
      parsed.report.cases.some((testCase) => testCase.file.endsWith('import-failure.test.mjs')),
    ).toBe(false);
    expect(parsed.report.blocksWave).toBe(true);
  });

  it('does not block the wave when no file-level failure exists', async () => {
    const parsed = parseVitestReport(await loadFixture('mixed-only-run.json'));
    if (!parsed.ok) throw new Error(parsed.reason);

    expect(parsed.report.blocksWave).toBe(false);
  });

  it('classifies an unrecognised file-level failure as setup, not import_or_compile', async () => {
    const report = cloneWithFileMessage(
      await loadFixture('combined-run.json'),
      0,
      'Error: database fixture could not be created',
    );

    const parsed = parseVitestReport(report);
    if (!parsed.ok) throw new Error(parsed.reason);

    expect(parsed.report.fileFailures[0]?.kind).toBe('setup');
  });

  it('rejects a payload whose shape is not the Vitest report, without guessing', () => {
    expect(parseVitestReport(null)).toMatchObject({ ok: false, reason: 'malformed' });
    expect(parseVitestReport({ numTotalTests: 1 })).toMatchObject({
      ok: false,
      reason: 'malformed',
    });
    expect(
      parseVitestReport({
        testResults: [
          { name: 'a.test.mjs', status: 'exploded', message: '', assertionResults: [] },
        ],
      }),
    ).toMatchObject({ ok: false, reason: 'malformed' });
  });

  it('caps stored cases and failures, counts what was dropped, and bounds and redacts messages', () => {
    const longToken = `ghp_${'a'.repeat(36)}`;
    const failingCase = (index: number) => ({
      ancestorTitles: [],
      fullName: `S3.1.${index} case`,
      status: 'failed',
      title: `S3.1.${index} case`,
      failureMessages: [`AssertionError: leaked ${longToken} ${'x'.repeat(5000)}`],
    });
    const report = {
      testResults: [
        {
          name: '/project/many.test.mjs',
          status: 'failed',
          message: '',
          assertionResults: Array.from({ length: 5 }, (_, index) => failingCase(index)),
        },
      ],
    };

    const parsed = parseVitestReport(report, { maxCases: 3, maxFailures: 2, maxMessageChars: 200 });
    if (!parsed.ok) throw new Error(parsed.reason);

    expect(parsed.report.counters.failed).toBe(5);
    expect(parsed.report.cases).toHaveLength(3);
    expect(parsed.report.droppedCases).toBe(2);
    expect(parsed.report.failures).toHaveLength(2);
    expect(parsed.report.droppedFailures).toBe(3);
    const [first] = parsed.report.failures;
    expect(first?.message.length).toBeLessThanOrEqual(200);
    expect(first?.truncated).toBe(true);
    expect(first?.message).not.toContain(longToken);
  });
});
