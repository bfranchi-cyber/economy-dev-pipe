import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Plan, ServerRecord } from '../../src/engine/schemas.js';
import { createCommitTools } from '../../src/tools/commit.js';
import { createHandoffTools } from '../../src/tools/handoff.js';
import { createRunTools } from '../../src/tools/run.js';
import {
  GOAL_CURSOR,
  RUN_KEY,
  createRunHarness,
  disposeRunHarnesses,
  persist,
  recordOf,
  runOf,
  runToolOptions,
  seedGreenRun,
  seedRecord,
  startSnapshotFor,
  toolCallLog,
  writePlan,
  type RunHarness,
} from '../support/run-fixtures.js';

afterEach(disposeRunHarnesses);

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const VITEST_ENTRY = join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs');
const VITEST_FIXTURE = fileURLToPath(
  new URL('../run/fixtures/vitest-5.1.0/project/', import.meta.url),
);
const VITEST_FIXTURE_CONFIG = join(VITEST_FIXTURE, 'vitest.config.mjs');

const GREEN_RESULT = {
  kind: 'green',
  goal: 'G1',
  scenario_ids: ['S1.1.1'],
  changed_paths: ['src/feature.ts'],
} as const;
const RED_RESULT = {
  kind: 'red',
  goal: 'G1',
  scenario_ids: ['S1.1.1'],
  changed_paths: ['src/feature.test.ts'],
} as const;

const ITEM_SCENARIO = {
  tag: 'new',
  given: 'a reader',
  when: 'the feature runs',
  then: 'it answers',
  assertion: 'the answer is 42',
} as const;

/** Two Goals, so a bundle proves it carries only the current Goal section. */
const TWO_GOALS: Plan = {
  goals: [
    {
      id: 'G1',
      acs: ['AC-1'],
      depends_on: [],
      parallel_group: 'main',
      files: ['src/feature.ts'],
      items: [
        {
          id: '1',
          description: 'Answer the question token=abc123secret',
          scenarios: [{ id: 'S1.1.1', ...ITEM_SCENARIO }],
        },
      ],
      status: 'in_progress',
    },
    {
      id: 'G2',
      acs: ['AC-2'],
      depends_on: [],
      parallel_group: 'main',
      files: ['src/second.ts'],
      items: [
        {
          id: '1',
          description: 'Second goal unrelated work',
          scenarios: [{ id: 'S2.1.1', ...ITEM_SCENARIO }],
        },
      ],
      status: 'pending',
    },
  ],
};

/** The `run_report` input for the Run the seed issued, with the caller's own fields only. */
function report(fields: Record<string, unknown>) {
  return { key: RUN_KEY, run_id: 'R-1', ...fields };
}

async function storedReports(harness: RunHarness): Promise<ServerRecord['run_reports']> {
  return (await recordOf(harness, RUN_KEY)).run_reports;
}

async function head(harness: RunHarness): Promise<string> {
  return (await harness.repo.git(['rev-parse', 'HEAD'])).trim();
}

describe('shared Run authorization', () => {
  it('refuses a Persona call without a Run id before any effect, and logs the refusal', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);

    const result = await createRunTools(runToolOptions(harness)).run_report({
      key: RUN_KEY,
      status: 1,
      summary: 'no Run id',
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'E_NOT_AUTHORIZED' } });
    expect(await storedReports(harness)).toEqual({});
    expect(await toolCallLog(harness, RUN_KEY)).toContain('E_NOT_AUTHORIZED');
  });

  it('refuses an unknown Run, a Run from an earlier boot and a Run at another Stage, and logs each refusal', async () => {
    const harness = await createRunHarness();
    const tools = createRunTools(runToolOptions(harness));

    await seedGreenRun(harness);
    expect(await tools.run_report(report({ run_id: 'R-9', status: 1 }))).toMatchObject({
      ok: false,
      error: { code: 'E_STALE_RUN' },
    });

    await seedRecord(harness, RUN_KEY, {
      stage: 'implement:green',
      runs: [
        runOf({ id: 'R-1', stage: 'implement:green', persona: 'implementer', boot_id: 'boot-old' }),
      ],
      cursor: GOAL_CURSOR,
    });
    expect(await tools.run_report(report({ status: 1 }))).toMatchObject({
      ok: false,
      error: { code: 'E_STALE_RUN' },
    });

    await seedRecord(harness, RUN_KEY, {
      stage: 'implement:red',
      runs: [runOf({ id: 'R-1', stage: 'implement:green', persona: 'implementer' })],
      cursor: GOAL_CURSOR,
    });
    expect(await tools.run_report(report({ status: 1 }))).toMatchObject({
      ok: false,
      error: { code: 'E_STALE_RUN' },
    });

    expect(await toolCallLog(harness, RUN_KEY)).toMatch(
      /E_STALE_RUN[\s\S]*E_STALE_RUN[\s\S]*E_STALE_RUN/,
    );
  });

  it('refuses a tool outside the Persona allowlist before the handler reads any configuration', async () => {
    const harness = await createRunHarness();
    await seedRecord(harness, RUN_KEY, {
      stage: 'spec',
      runs: [runOf({ id: 'R-1', stage: 'spec', persona: 'intake' })],
    });

    const result = await createRunTools(runToolOptions(harness)).run_tests({
      key: RUN_KEY,
      run_id: 'R-1',
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'E_NOT_AUTHORIZED', message: expect.stringContaining('run_tests') },
    });
  });

  it('never lets a caller-supplied Persona change the Run it names', async () => {
    const harness = await createRunHarness();
    await seedRecord(harness, RUN_KEY, {
      stage: 'spec',
      runs: [runOf({ id: 'R-1', stage: 'spec', persona: 'intake' })],
    });

    const smuggled = await createRunTools(runToolOptions(harness)).run_tests({
      key: RUN_KEY,
      run_id: 'R-1',
      persona: 'implementer',
    });

    expect(smuggled).toMatchObject({ ok: false, error: { code: 'E_BAD_INPUT' } });
  });

  it('treats an inherited object property name as an unknown Run', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);

    const result = await createRunTools(runToolOptions(harness)).run_report(
      report({ run_id: 'constructor', status: 1 }),
    );

    expect(result).toMatchObject({ ok: false, error: { code: 'E_STALE_RUN' } });
  });

  it('fails closed with E_CONFIG_INVALID when personas.yml is missing, and runs nothing', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    await rm(join(harness.root, '.agentflow', 'personas.yml'));

    const result = await createRunTools(runToolOptions(harness)).run_report(report({ status: 1 }));

    expect(result).toMatchObject({ ok: false, error: { code: 'E_CONFIG_INVALID' } });
    expect(await storedReports(harness)).toEqual({});
  });
});

describe('run_report', () => {
  it('stores a successful Red report that commits failing Scenario tests, with its commit and end Snapshot facts', async () => {
    const harness = await createRunHarness();
    await seedRecord(harness, RUN_KEY, {
      stage: 'implement:red',
      runs: [runOf({ id: 'R-1', stage: 'implement:red', persona: 'implementer' })],
      cursor: { ...GOAL_CURSOR, phase: 'red' },
      snapshots: await startSnapshotFor(harness, 'R-1'),
    });
    await harness.repo.writeFile(
      'src/feature.test.ts',
      "it('S1.1.1 answers', () => { expect(1).toBe(2); });\n",
    );
    const committed = await createCommitTools(runToolOptions(harness)).commit_prepare({
      key: RUN_KEY,
      run_id: 'R-1',
      goal_id: 'G1',
      phase: 'red',
      summary: 'Add failing test',
    });
    const sha = await head(harness);

    const result = await createRunTools(runToolOptions(harness)).run_report(
      report({ status: 0, summary: 'Red written', result: RED_RESULT }),
    );

    expect(committed).toMatchObject({ ok: true, data: { status: 'committed' } });
    expect(result).toMatchObject({
      ok: true,
      data: {
        report: {
          run_id: 'R-1',
          stage: 'implement:red',
          persona: 'implementer',
          status: 0,
          commit: { sha },
        },
      },
    });
    const stored = (await storedReports(harness))['R-1'];
    expect(stored?.commit?.tree).toBe(stored?.end_snapshot?.id);
  });

  it('refuses a successful report that has no commit_prepare result, and stores nothing', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 1;\n');

    const result = await createRunTools(runToolOptions(harness)).run_report(
      report({ status: 0, result: GREEN_RESULT }),
    );

    expect(result).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
    expect(await storedReports(harness)).toEqual({});
  });

  it('refuses a successful report after an edit made after its commit, with E_TREE_DIRTY', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 1;\n');
    await createCommitTools(runToolOptions(harness)).commit_prepare({
      key: RUN_KEY,
      run_id: 'R-1',
      goal_id: 'G1',
      phase: 'green',
      summary: 'Add feature',
    });
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 2;\n');

    const result = await createRunTools(runToolOptions(harness)).run_report(
      report({ status: 0, result: GREEN_RESULT }),
    );

    expect(result).toMatchObject({ ok: false, error: { code: 'E_TREE_DIRTY' } });
    expect(await storedReports(harness)).toEqual({});
  });

  it('replays an identical report after the Run has ended with the stored outcome, and refuses a conflicting repeat', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    const tools = createRunTools(runToolOptions(harness));
    const first = await tools.run_report(report({ status: 1, summary: 'tests failed' }));

    const record = await recordOf(harness, RUN_KEY);
    await persist(harness, RUN_KEY, {
      ...record,
      state: { ...record.state, stage: 'checks', runs: {} },
    });
    const replay = await tools.run_report(report({ status: 1, summary: 'tests failed' }));
    const conflict = await tools.run_report(report({ status: 2, summary: 'tests failed' }));

    expect(first.ok).toBe(true);
    expect(replay).toEqual(first);
    expect(conflict).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
    expect((await storedReports(harness))['R-1']).toMatchObject({
      status: 1,
      summary: 'tests failed',
    });
  });

  it.each([
    ['a result kind that does not fit the Stage', { status: 1, result: RED_RESULT }, 'E_BAD_INPUT'],
    [
      'a result for a Goal that is not current',
      { status: 0, result: { ...GREEN_RESULT, goal: 'G9' } },
      'E_STALE_RUN',
    ],
    ['a successful report with no result', { status: 0 }, 'E_BAD_INPUT'],
  ])('rejects %s before storing anything', async (_label, fields, code) => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);

    const result = await createRunTools(runToolOptions(harness)).run_report(report(fields));

    expect(result).toMatchObject({ ok: false, error: { code } });
    expect(await storedReports(harness)).toEqual({});
  });

  it('refuses commit or end-Snapshot facts supplied by the caller', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);

    const result = await createRunTools(runToolOptions(harness)).run_report(
      report({
        status: 0,
        result: GREEN_RESULT,
        commit: { sha: 'a'.repeat(40), tree: 'b'.repeat(40) },
      }),
    );

    expect(result).toMatchObject({ ok: false, error: { code: 'E_BAD_INPUT' } });
    expect(await storedReports(harness)).toEqual({});
  });
});

describe('run_report status 2 needs a stored Handoff', () => {
  it('refuses a stuck report from a Persona that can hand off when the Run has no stored Handoff', async () => {
    const harness = await createRunHarness();
    await writePlan(harness, RUN_KEY, TWO_GOALS);
    await seedGreenRun(harness);

    const result = await createRunTools(runToolOptions(harness)).run_report(
      report({ status: 2, summary: 'stuck' }),
    );

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'E_INVALID_TRANSITION', message: expect.stringContaining('Handoff') },
    });
    expect(await storedReports(harness)).toEqual({});
  });

  it('accepts the same stuck report once a Handoff is stored for the Run', async () => {
    const harness = await createRunHarness();
    await writePlan(harness, RUN_KEY, TWO_GOALS);
    await seedGreenRun(harness);
    await createHandoffTools(runToolOptions(harness)).handoff_create({
      key: RUN_KEY,
      run_id: 'R-1',
      reason: 'stuck',
      attempts: ['tried the fix'],
      ask: 'Which module owns this?',
      constraints: [],
    });

    const result = await createRunTools(runToolOptions(harness)).run_report(
      report({ status: 2, summary: 'stuck' }),
    );

    expect(result).toMatchObject({ ok: true, data: { report: { run_id: 'R-1', status: 2 } } });
  });

  it('refuses Status Code 2 from a Persona that cannot write a Handoff', async () => {
    const harness = await createRunHarness();
    await seedRecord(harness, RUN_KEY, {
      stage: 'validate',
      runs: [runOf({ id: 'R-1', stage: 'validate', persona: 'reviewer' })],
    });

    const result = await createRunTools(runToolOptions(harness)).run_report(
      report({ status: 2, summary: 'cannot review' }),
    );

    expect(result).toMatchObject({ ok: false, error: { code: 'E_BAD_INPUT' } });
  });
});

describe('bundle_get', () => {
  it('returns the active Run bundle with only the current Goal section, delimited work data and redacted secrets', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    await writePlan(harness, RUN_KEY, TWO_GOALS);

    const result = await createRunTools(runToolOptions(harness)).bundle_get({
      key: RUN_KEY,
      run_id: 'R-1',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.message);
    const { text } = result.data;
    expect(text).toContain('## Framework');
    expect(text).toContain('Goal G1');
    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain('abc123secret');
    expect(text).not.toContain('Second goal unrelated');
    expect(text).toContain('commit_prepare (on success)');
  });

  it('refuses a bundle for a Run that has ended, and for a Ticket with no current Goal', async () => {
    const harness = await createRunHarness();
    const tools = createRunTools(runToolOptions(harness));
    await seedRecord(harness, RUN_KEY, { stage: 'checks', runs: [] });
    const ended = await tools.bundle_get({ key: RUN_KEY, run_id: 'R-1' });

    await seedRecord(harness, RUN_KEY, {
      stage: 'implement:green',
      runs: [runOf({ id: 'R-1', stage: 'implement:green', persona: 'implementer' })],
    });
    await writePlan(harness, RUN_KEY, TWO_GOALS);
    const noGoal = await tools.bundle_get({ key: RUN_KEY, run_id: 'R-1' });

    expect(ended).toMatchObject({ ok: false, error: { code: 'E_NOT_AUTHORIZED' } });
    expect(noGoal).toMatchObject({ ok: false, error: { code: 'E_BAD_INPUT' } });
  });
});

describe('run_checks and run_tests', () => {
  it('runs each configured check as argv with no shell and returns counters with redacted, delimited output', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    await writeFile(
      join(harness.root, '.agentflow', 'config.yml'),
      JSON.stringify({
        checks: [
          { id: 'lint', kind: 'lint', argv: [process.execPath, '-e', 'process.exit(0)'] },
          {
            id: 'typecheck',
            kind: 'typecheck',
            argv: [
              process.execPath,
              '-e',
              "console.log('Authorization: Bearer abc.def.ghi'); process.exit(2)",
            ],
          },
        ],
      }),
      'utf8',
    );

    const result = await createRunTools(runToolOptions(harness)).run_checks({
      key: RUN_KEY,
      run_id: 'R-1',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.data).toMatchObject({
      outcome: 'failed',
      counters: { total: 2, passed: 1, failed: 1 },
      checks: [
        { id: 'lint', outcome: 'passed' },
        { id: 'typecheck', outcome: 'failed' },
      ],
    });
    const failing = result.data.checks[1]?.output ?? '';
    expect(failing).not.toContain('abc.def.ghi');
    expect(failing).toContain('<untrusted-data source="check typecheck">');
  });

  it('refuses run_tests and run_checks with E_CONFIG_INVALID when their configuration is missing', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    const tools = createRunTools(runToolOptions(harness));

    const tests = await tools.run_tests({ key: RUN_KEY, run_id: 'R-1' });
    const checks = await tools.run_checks({ key: RUN_KEY, run_id: 'R-1' });

    expect(tests).toMatchObject({ ok: false, error: { code: 'E_CONFIG_INVALID' } });
    expect(checks).toMatchObject({ ok: false, error: { code: 'E_CONFIG_INVALID' } });
  });

  it('returns Vitest counters and Scenario-tagged failures from a real Vitest run, each message bounded', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    await writeFile(
      join(harness.root, '.agentflow', 'config.yml'),
      JSON.stringify({
        runner: {
          kind: 'vitest',
          version: '5.1.0',
          argv: [
            process.execPath,
            VITEST_ENTRY,
            'run',
            '--root',
            VITEST_FIXTURE,
            '--config',
            VITEST_FIXTURE_CONFIG,
          ],
          timeout_seconds: 60,
        },
      }),
      'utf8',
    );

    const result = await createRunTools(runToolOptions(harness)).run_tests({
      key: RUN_KEY,
      run_id: 'R-1',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.data.outcome).toBe('failed');
    expect(result.data.counters).toMatchObject({ passed: 1, failed: 3, skipped: 1 });
    const failures = result.data.failures;
    expect(failures.map((failure) => failure.scenario_ids[0])).toEqual(
      expect.arrayContaining(['S1.1.2', 'S1.1.4', 'S1.1.5']),
    );
    expect(failures.find((failure) => failure.scenario_ids[0] === 'S1.1.2')?.class).toBe(
      'expected',
    );
    expect(failures.find((failure) => failure.scenario_ids[0] === 'S1.1.4')?.class).toBe(
      'wrong_reason',
    );
    for (const failure of failures) {
      expect(failure.message.split('\n').length).toBeLessThanOrEqual(18);
      expect(failure.signature).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});
