import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { runChecks, runTests, type TestRunInput } from '../../src/run/test-runner.js';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const VITEST_ENTRY = join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs');
const FIXTURE_PROJECT = fileURLToPath(new URL('./fixtures/vitest-5.1.0/project/', import.meta.url));
const FIXTURE_CONFIG = join(FIXTURE_PROJECT, 'vitest.config.mjs');

const vitestRun = (overrides: Partial<TestRunInput> = {}): Promise<unknown> =>
  runTests({
    cwd: FIXTURE_PROJECT,
    runner: { kind: 'vitest', version: '5.1.0' },
    argv: [
      process.execPath,
      VITEST_ENTRY,
      'run',
      '--root',
      FIXTURE_PROJECT,
      '--config',
      FIXTURE_CONFIG,
    ],
    timeoutMs: 60_000,
    ...overrides,
  });

const nodeScript = (script: string, extra: readonly string[] = ['run']): string[] => [
  process.execPath,
  '-e',
  script,
  ...extra,
];

afterAll(async () => {
  // Vitest writes its result cache into the fixture; the fixture stays pristine in git.
  await rm(join(FIXTURE_PROJECT, 'node_modules'), { recursive: true, force: true });
});

describe('run.test-runner', () => {
  it('runs the real Vitest 5.1.0 fixture and returns counters, scenarios and classified failures', async () => {
    const result = (await vitestRun({
      argv: [
        process.execPath,
        VITEST_ENTRY,
        'run',
        '--root',
        FIXTURE_PROJECT,
        '--config',
        FIXTURE_CONFIG,
        'mixed.test.mjs',
      ],
    })) as {
      outcome: string;
      exitCode: number | null;
      timedOut: boolean;
      report?: {
        counters: { total: number; passed: number; failed: number; skipped: number };
        cases: { scenarioIds: string[]; failure?: { kind: string } }[];
      };
    };

    expect(result).toMatchObject({ outcome: 'failed', exitCode: 1, timedOut: false });
    expect(result.report?.counters).toMatchObject({ total: 5, passed: 1, failed: 3, skipped: 1 });
    expect(result.report?.cases.map((testCase) => testCase.failure?.kind)).toEqual([
      undefined,
      'assertion',
      undefined,
      'timeout',
      'runtime_error',
    ]);
  }, 60_000);

  it('runs the default npx command for an installed bin without a shell and normalizes its report', async () => {
    const result = (await vitestRun({
      cwd: FIXTURE_PROJECT,
      argv: [
        'npx',
        'vitest',
        'run',
        '--root',
        FIXTURE_PROJECT,
        '--config',
        FIXTURE_CONFIG,
        'mixed.test.mjs',
      ],
    })) as { outcome: string; report?: { counters: { total: number } } };

    expect(result).toMatchObject({ outcome: 'failed' });
    expect(result.report?.counters.total).toBe(5);
  }, 60_000);

  it('reports a timeout as runner_error after terminating the process and ignores any partial report', async () => {
    const result = await vitestRun({
      argv: nodeScript('setTimeout(() => {}, 30000)'),
      timeoutMs: 300,
    });

    expect(result).toMatchObject({
      outcome: 'runner_error',
      timedOut: true,
      runnerFailure: { kind: 'timeout' },
    });
  });

  it('reports missing_report when the runner exits nonzero without writing a report file', async () => {
    const result = await vitestRun({ argv: nodeScript('process.exit(3)') });

    expect(result).toMatchObject({
      outcome: 'runner_error',
      exitCode: 3,
      runnerFailure: { kind: 'missing_report' },
    });
  });

  it('reports malformed_report when the report file is not JSON, rather than guessing a result', async () => {
    const script =
      "const f = process.argv.find((a) => a.startsWith('--outputFile=')).slice(13);" +
      "require('node:fs').writeFileSync(f, '{not json');";

    const result = await vitestRun({ argv: nodeScript(script) });

    expect(result).toMatchObject({
      outcome: 'runner_error',
      runnerFailure: { kind: 'malformed_report' },
    });
  });

  it('refuses Jest and unverified Vitest versions as unsupported_runner, including Jest without a run argument', async () => {
    const jest = await runTests({
      cwd: FIXTURE_PROJECT,
      runner: { kind: 'jest', version: '29.7.0' },
      argv: nodeScript('process.exit(0)', []),
      timeoutMs: 5_000,
    });
    const unverified = await vitestRun({ runner: { kind: 'vitest', version: '5.2.0' } });

    expect(jest).toMatchObject({
      outcome: 'runner_error',
      runnerFailure: { kind: 'unsupported_runner' },
    });
    expect(unverified).toMatchObject({
      outcome: 'runner_error',
      runnerFailure: { kind: 'unsupported_runner' },
    });
  });

  it('throws for reserved reporter flags and for a Vitest command that does not run once without watch mode', async () => {
    await expect(
      vitestRun({ argv: [process.execPath, VITEST_ENTRY, 'run', '--reporter=dot'] }),
    ).rejects.toThrow(/E_INVALID_ARGV/);
    await expect(
      vitestRun({ argv: [process.execPath, VITEST_ENTRY, '--root', FIXTURE_PROJECT] }),
    ).rejects.toThrow(/E_INVALID_ARGV/);
  });

  it('runs each check in order, classifies its outcome and redacts configured secret values from output', async () => {
    const secret = 'configured-check-secret-value';
    const result = (await runChecks({
      cwd: FIXTURE_PROJECT,
      checks: [
        { id: 'lint', kind: 'lint', argv: nodeScript('process.exit(0)', []) },
        {
          id: 'typecheck',
          kind: 'typecheck',
          argv: nodeScript(
            'process.stdout.write("saw " + process.env.FEATURE_TOKEN); process.exit(2)',
            [],
          ),
        },
      ],
      timeoutMs: 20_000,
      configuredEnv: { FEATURE_TOKEN: secret },
      configuredSecretKeys: ['FEATURE_TOKEN'],
    })) as {
      outcome: string;
      counters: { total: number; passed: number; failed: number };
      checks: { id: string; outcome: string; output: string }[];
    };

    expect(result.outcome).toBe('failed');
    expect(result.counters).toEqual({ total: 2, passed: 1, failed: 1 });
    expect(result.checks.map((check) => [check.id, check.outcome])).toEqual([
      ['lint', 'passed'],
      ['typecheck', 'failed'],
    ]);
    expect(result.checks[1]?.output).not.toContain(secret);
    expect(result.checks[1]?.output).toContain('[REDACTED]');
  });

  it('resolves npx checks to their entry points and refuses an unresolvable or ambiguous npx bin', async () => {
    const passed = await runChecks({
      cwd: REPO_ROOT,
      checks: [{ id: 'vitest-version', kind: 'test', argv: ['npx', 'vitest', '--version'] }],
      timeoutMs: 60_000,
    });

    expect(passed).toMatchObject({
      outcome: 'passed',
      counters: { total: 1, passed: 1, failed: 0 },
    });
    await expect(
      runChecks({
        cwd: REPO_ROOT,
        checks: [{ id: 'typecheck', kind: 'typecheck', argv: ['npx', 'tsc', '--noEmit'] }],
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow(/E_UNRESOLVED_COMMAND/);
  }, 60_000);

  it('refuses an unsupported Windows package manager check before any check starts', async () => {
    await expect(
      runChecks({
        cwd: REPO_ROOT,
        checks: [
          { id: 'marker', kind: 'test', argv: nodeScript('process.exit(0)', []) },
          { id: 'manager', kind: 'lint', argv: ['pnpm', '--version'] },
        ],
        timeoutMs: 5_000,
        platform: 'win32',
      }),
    ).rejects.toThrow(/E_UNRESOLVED_COMMAND/);
  });

  it('runs npm through the installed npm CLI with Node, so the check passes without a shell', async () => {
    const result = await runChecks({
      cwd: REPO_ROOT,
      checks: [{ id: 'npm-version', kind: 'test', argv: ['npm', '--version'] }],
      timeoutMs: 60_000,
    });

    expect(result).toMatchObject({
      outcome: 'passed',
      counters: { total: 1, passed: 1, failed: 0 },
    });
  }, 60_000);

  it('classifies a timed-out check as timeout and still runs the remaining checks', async () => {
    const result = (await runChecks({
      cwd: FIXTURE_PROJECT,
      checks: [
        { id: 'format', kind: 'format', argv: nodeScript('setTimeout(() => {}, 30000)', []) },
        { id: 'lint', kind: 'lint', argv: nodeScript('process.exit(0)', []) },
      ],
      timeoutMs: 300,
    })) as { outcome: string; checks: { id: string; outcome: string }[] };

    expect(result.outcome).toBe('failed');
    expect(result.checks.map((check) => [check.id, check.outcome])).toEqual([
      ['format', 'timeout'],
      ['lint', 'passed'],
    ]);
  });
});
