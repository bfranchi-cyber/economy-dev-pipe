import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { getRepoPaths } from '../../src/workspace/paths.js';
import { createCommitTools } from '../../src/tools/commit.js';
import {
  GOAL_CURSOR,
  RUN_KEY,
  RUN_REPO_ID,
  createRunHarness,
  disposeRunHarnesses,
  persist,
  recordOf,
  runOf,
  runToolOptions,
  seedGreenRun,
  seedRecord,
  startSnapshotFor,
  type RunHarness,
} from '../support/run-fixtures.js';

afterEach(disposeRunHarnesses);

const COMMIT_INPUT = {
  key: RUN_KEY,
  run_id: 'R-1',
  goal_id: 'G1',
  phase: 'green',
  summary: 'Add the feature',
} as const;

async function head(harness: RunHarness): Promise<string> {
  return (await harness.repo.git(['rev-parse', 'HEAD'])).trim();
}

async function committedPaths(harness: RunHarness): Promise<string> {
  return (await harness.repo.git(['show', '--name-only', '--format=', 'HEAD'])).trim();
}

function commitTools(harness: RunHarness) {
  return createCommitTools(runToolOptions(harness));
}

describe('commit_prepare', () => {
  it('commits only the Run diff with its subject and trailer, and records the commit and end Snapshot facts', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 1;\n');

    const result = await commitTools(harness).commit_prepare(COMMIT_INPUT);

    expect(result).toMatchObject({
      ok: true,
      data: {
        status: 'committed',
        paths: ['src/feature.ts'],
        warnings: [expect.stringContaining('src/feature.ts is outside the files of Goal G1')],
      },
    });
    expect((await harness.repo.git(['log', '-1', '--format=%s'])).trim()).toBe(
      'PROJ-1 G1 green: Add the feature',
    );
    expect(await harness.repo.git(['log', '-1', '--format=%B'])).toContain('Agentflow-Run: R-1');
    const record = await recordOf(harness, RUN_KEY);
    expect(record.snapshots['R-1:end']).toMatchObject({ paths: ['src/feature.ts'] });
    expect(record.snapshots.last_end).toEqual(record.snapshots['R-1:end']);
    expect(record.snapshots['R-1:commit']).toMatchObject({
      head: await head(harness),
      id: record.snapshots['R-1:end']?.id,
    });
  });

  it('refuses a Persona without commit_prepare, before any commit is made', async () => {
    const harness = await createRunHarness();
    await seedRecord(harness, RUN_KEY, {
      stage: 'spec',
      runs: [runOf({ id: 'R-1', stage: 'spec', persona: 'intake' })],
      snapshots: await startSnapshotFor(harness, 'R-1'),
    });
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 1;\n');
    const before = await head(harness);

    const result = await commitTools(harness).commit_prepare(COMMIT_INPUT);

    expect(result).toMatchObject({ ok: false, error: { code: 'E_NOT_AUTHORIZED' } });
    expect(await head(harness)).toBe(before);
  });

  it('refuses an unknown Run, or a Goal that is not the current one, with E_STALE_RUN and commits nothing', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 1;\n');
    const before = await head(harness);
    const tools = commitTools(harness);

    const unknownRun = await tools.commit_prepare({ ...COMMIT_INPUT, run_id: 'R-9' });
    const otherGoal = await tools.commit_prepare({ ...COMMIT_INPUT, goal_id: 'G9' });

    expect(unknownRun).toMatchObject({ ok: false, error: { code: 'E_STALE_RUN' } });
    expect(otherGoal).toMatchObject({ ok: false, error: { code: 'E_STALE_RUN' } });
    expect(await head(harness)).toBe(before);
  });

  it('refuses a protected branch with E_PROTECTED_BRANCH and commits nothing', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 1;\n');
    await harness.repo.git(['switch', 'main']);
    const before = await head(harness);

    const result = await commitTools(harness).commit_prepare(COMMIT_INPUT);

    expect(result).toMatchObject({ ok: false, error: { code: 'E_PROTECTED_BRANCH' } });
    expect(await head(harness)).toBe(before);
  });

  it('is repeatable for the same Run, returns the commit already made and keeps the same recorded facts', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 1;\n');
    const tools = commitTools(harness);
    const first = await tools.commit_prepare(COMMIT_INPUT);
    const sha = await head(harness);
    const factsAfterFirst = (await recordOf(harness, RUN_KEY)).snapshots['R-1:commit'];

    const repeat = await tools.commit_prepare(COMMIT_INPUT);

    expect(first).toMatchObject({ ok: true, data: { status: 'committed', sha } });
    expect(repeat).toEqual({ ok: true, data: { status: 'already-committed', sha } });
    expect(await head(harness)).toBe(sha);
    expect((await recordOf(harness, RUN_KEY)).snapshots['R-1:commit']).toEqual(factsAfterFirst);
  });

  it('does not commit a hand edit made between Runs, which the next Run leaves uncommitted', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 1;\n');
    await commitTools(harness).commit_prepare(COMMIT_INPUT);

    await harness.repo.writeFile('notes.txt', 'hand edit between Runs\n');
    const record = await recordOf(harness, RUN_KEY);
    await persist(harness, RUN_KEY, {
      ...record,
      state: {
        stage: 'implement:green',
        runs: { 'R-2': runOf({ id: 'R-2', stage: 'implement:green', persona: 'implementer' }) },
        waits: [],
        cursor: GOAL_CURSOR,
      },
      snapshots: { ...record.snapshots, ...(await startSnapshotFor(harness, 'R-2')) },
    });
    await harness.repo.writeFile('src/second.ts', 'export const second = 2;\n');

    const committed = await commitTools(harness).commit_prepare({
      ...COMMIT_INPUT,
      run_id: 'R-2',
      summary: 'Add the second file',
    });

    expect(committed).toMatchObject({
      ok: true,
      data: { status: 'committed', paths: ['src/second.ts'] },
    });
    expect(await committedPaths(harness)).toBe('src/second.ts');
    expect(await harness.repo.git(['status', '--porcelain'])).toContain('?? notes.txt');
  });

  it('reports no-changes, and commits nothing, when the Run changed no file', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    const before = await head(harness);

    const result = await commitTools(harness).commit_prepare(COMMIT_INPUT);

    expect(result).toMatchObject({ ok: true, data: { status: 'no-changes' } });
    expect(await head(harness)).toBe(before);
    expect((await recordOf(harness, RUN_KEY)).snapshots['R-1:commit']).toBeUndefined();
  });

  it('never commits a change under .agentflow/, and logs a refused call on the Ticket', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    await harness.repo.writeFile('.agentflow/tickets/PROJ-1/notes.md', 'pipeline note\n');
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 1;\n');

    const result = await commitTools(harness).commit_prepare(COMMIT_INPUT);
    const refused = await commitTools(harness).commit_prepare({ ...COMMIT_INPUT, run_id: 'R-9' });
    const log = await readFile(getRepoPaths(harness.home, RUN_REPO_ID, RUN_KEY).toolCalls, 'utf8');

    expect(result).toMatchObject({
      ok: true,
      data: { status: 'committed', paths: ['src/feature.ts'] },
    });
    expect(await committedPaths(harness)).toBe('src/feature.ts');
    expect(refused).toMatchObject({ ok: false, error: { code: 'E_STALE_RUN' } });
    expect(log).toContain('E_STALE_RUN');
  });
});
