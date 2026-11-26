import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createTicketHarness,
  disposeTicketHarnesses,
  issueSpecRun,
  recordOf,
  toolCallsFile,
  type TicketHarness,
} from '../support/ticket-harness.js';

afterEach(disposeTicketHarnesses);

const KEY = 'PROJ-1';

/** The commit_prepare input for the Run R-1 that start_ticket issued. */
const FIRST_RUN_COMMIT = {
  key: KEY,
  run_id: 'R-1',
  goal_id: 'G1',
  phase: 'implement',
  summary: 'Add the feature',
} as const;

async function startedHarness(): Promise<TicketHarness> {
  const harness = await createTicketHarness();
  const started = await harness.tools.start_ticket({ key: KEY });
  expect(started).toMatchObject({ ok: true, data: { type: 'run_persona', run: { id: 'R-1' } } });
  return harness;
}

async function head(harness: TicketHarness): Promise<string> {
  return (await harness.repo.git(['rev-parse', 'HEAD'])).trim();
}

describe('commit_prepare', () => {
  it('commits only the Run diff, with the subject line, the Run trailer and a warning for files outside the Goal', async () => {
    const harness = await startedHarness();
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 1;\n');

    const result = await harness.tools.commit_prepare(FIRST_RUN_COMMIT);

    expect(result).toMatchObject({
      ok: true,
      data: {
        status: 'committed',
        paths: ['src/feature.ts'],
        warnings: [expect.stringContaining('src/feature.ts is outside the files of Goal G1')],
      },
    });
    expect((await harness.repo.git(['log', '-1', '--format=%s'])).trim()).toBe(
      'PROJ-1 G1 implement: Add the feature',
    );
    expect(await harness.repo.git(['log', '-1', '--format=%B'])).toContain('Agentflow-Run: R-1');
    expect((await harness.repo.git(['show', '--name-only', '--format=', 'HEAD'])).trim()).toBe(
      'src/feature.ts',
    );
  });

  it('records the Run end Snapshot and moves the last end pointer to it', async () => {
    const harness = await startedHarness();
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 1;\n');

    await harness.tools.commit_prepare(FIRST_RUN_COMMIT);
    const record = await recordOf(harness.home, KEY);

    expect(record.snapshots['R-1:end']).toMatchObject({ paths: ['src/feature.ts'] });
    expect(record.snapshots.last_end).toEqual(record.snapshots['R-1:end']);
  });

  it('refuses a Run that is not active with E_STALE_RUN and commits nothing', async () => {
    const harness = await startedHarness();
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 1;\n');
    const before = await head(harness);

    const result = await harness.tools.commit_prepare({ ...FIRST_RUN_COMMIT, run_id: 'R-9' });

    expect(result).toMatchObject({ ok: false, error: { code: 'E_STALE_RUN' } });
    expect(await head(harness)).toBe(before);
  });

  it('refuses a protected branch with E_PROTECTED_BRANCH and commits nothing', async () => {
    const harness = await startedHarness();
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 1;\n');
    await harness.repo.git(['switch', 'main']);
    const before = await head(harness);

    const result = await harness.tools.commit_prepare(FIRST_RUN_COMMIT);

    expect(result).toMatchObject({ ok: false, error: { code: 'E_PROTECTED_BRANCH' } });
    expect(await head(harness)).toBe(before);
  });

  it('is repeatable for the same Run and returns the commit already made', async () => {
    const harness = await startedHarness();
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 1;\n');
    const first = await harness.tools.commit_prepare(FIRST_RUN_COMMIT);
    const sha = await head(harness);

    const repeat = await harness.tools.commit_prepare(FIRST_RUN_COMMIT);

    expect(first).toMatchObject({ ok: true, data: { status: 'committed', sha } });
    expect(repeat).toEqual({ ok: true, data: { status: 'already-committed', sha } });
    expect(await head(harness)).toBe(sha);
  });

  it('refuses a call without a Run id as Persona-only and logs the refusal on the Ticket', async () => {
    const harness = await startedHarness();
    const conductorInput = {
      key: KEY,
      goal_id: 'G1',
      phase: 'implement',
      summary: 'Add the feature',
    };

    const result = await harness.tools.commit_prepare(conductorInput);
    const log = await readFile(toolCallsFile(harness.home, KEY), 'utf8');

    expect(result).toMatchObject({ ok: false, error: { code: 'E_NOT_AUTHORIZED' } });
    expect(log).toContain('commit_prepare');
    expect(log).toContain('E_NOT_AUTHORIZED');
  });

  it('never commits a change under .agentflow/, which no Snapshot includes', async () => {
    const harness = await startedHarness();
    await harness.repo.writeFile('.agentflow/tickets/PROJ-1/notes.md', 'pipeline note\n');
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 1;\n');

    const result = await harness.tools.commit_prepare(FIRST_RUN_COMMIT);

    expect(result).toMatchObject({
      ok: true,
      data: { status: 'committed', paths: ['src/feature.ts'] },
    });
    expect((await harness.repo.git(['show', '--name-only', '--format=', 'HEAD'])).trim()).toBe(
      'src/feature.ts',
    );
  });

  it('reports no-changes, and commits nothing, when the Run changed no file', async () => {
    const harness = await startedHarness();
    const before = await head(harness);

    const result = await harness.tools.commit_prepare(FIRST_RUN_COMMIT);

    expect(result).toMatchObject({ ok: true, data: { status: 'no-changes' } });
    expect(await head(harness)).toBe(before);
  });
});

describe('attribution across Runs', () => {
  it('a hand edit made between Runs is not committed by the next Run and is reported at its start', async () => {
    const harness = await startedHarness();
    await harness.repo.writeFile('src/feature.ts', 'export const feature = 1;\n');
    await harness.tools.commit_prepare(FIRST_RUN_COMMIT);

    await harness.repo.writeFile('notes.txt', 'hand edit between Runs\n');
    await issueSpecRun(harness.home, KEY, 'R-2');
    const reported = await harness.tools.state_get({ key: KEY });

    expect(reported).toMatchObject({
      ok: true,
      data: { type: 'open_gate', kind: 'ask_human', reason: 'unattributed_change' },
    });

    // The human answers the Ask Human and the Ticket returns to spec, where the next Run is issued.
    await issueSpecRun(harness.home, KEY, 'R-3');
    expect(await harness.tools.state_get({ key: KEY })).toMatchObject({
      ok: true,
      data: { type: 'run_persona', run: { id: 'R-3' } },
    });

    await harness.repo.writeFile('src/second.ts', 'export const second = 2;\n');
    const committed = await harness.tools.commit_prepare({
      ...FIRST_RUN_COMMIT,
      run_id: 'R-3',
      summary: 'Add the second file',
    });

    expect(committed).toMatchObject({
      ok: true,
      data: { status: 'committed', paths: ['src/second.ts'] },
    });
    expect((await harness.repo.git(['show', '--name-only', '--format=', 'HEAD'])).trim()).toBe(
      'src/second.ts',
    );
    expect(await harness.repo.git(['status', '--porcelain'])).toContain('?? notes.txt');
  });
});
