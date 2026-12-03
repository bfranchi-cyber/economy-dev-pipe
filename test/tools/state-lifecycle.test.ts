import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { executeGitEffect } from '../../src/git/restore.js';
import { createGitRunner } from '../../src/git/git.js';
import { createRepo, type Repo } from '../../src/git/repo.js';
import { takeSnapshot, type Snapshot } from '../../src/git/snapshot.js';
import { createStateTools } from '../../src/tools/state.js';
import type { JournalEffect } from '../../src/store/journal.js';
import {
  BOOT_ID,
  NOW,
  REPO_ID,
  createTicketHarness,
  disposeTicketHarnesses,
  editRecord,
  memlogFile,
  recordFile,
  recordOf,
  storeRunReport,
  type TicketHarness,
} from '../support/ticket-harness.js';

afterEach(disposeTicketHarnesses);

const KEY = 'PROJ-1';
const OTHER_BOOT = 'boot-b';

function gitRepoOf(harness: TicketHarness): Repo {
  return createRepo(harness.repo.root, createGitRunner({ environment: harness.repo.environment }));
}

async function snapshotOf(harness: TicketHarness): Promise<Snapshot> {
  const taken = await takeSnapshot(gitRepoOf(harness), { now: () => NOW });
  if (!taken.ok) throw new Error(taken.message);
  return taken.value;
}

/** Starts the Ticket (spec Run R-1 under the test boot), then reshapes it to an implement:green Run. */
async function startImplementRun(
  harness: TicketHarness,
  options: { withStartSnapshot: boolean },
): Promise<void> {
  await harness.tools.start_ticket({ key: KEY });
  const start = options.withStartSnapshot ? await snapshotOf(harness) : undefined;
  await editRecord(harness.home, KEY, (record) => {
    const snapshots = Object.fromEntries(
      Object.entries(record.snapshots).filter(([key]) => key !== 'R-1:start'),
    );
    return {
      ...record,
      state: {
        stage: 'implement:green',
        runs: {
          'R-1': { id: 'R-1', stage: 'implement:green', persona: 'implementer', boot_id: BOOT_ID },
        },
        waits: [],
        cursor: {
          wave: 1,
          goal: 'G1',
          phase: 'green',
          goals: { G1: 'in_progress' },
        },
      },
      snapshots: start ? { ...snapshots, 'R-1:start': start } : snapshots,
    };
  });
}

function stateToolsFor(
  harness: TicketHarness,
  bootId: string,
  ids: () => string,
  executeEffect?: (effect: JournalEffect) => Promise<void>,
) {
  return createStateTools({
    home: harness.home,
    repoId: REPO_ID,
    bootId,
    workspaceRoot: harness.repo.root,
    repo: gitRepoOf(harness),
    now: () => NOW,
    ids,
    ...(executeEffect === undefined ? {} : { executeEffect }),
  });
}

/** Stores a Run Report for `runId` as the Persona's run_report tool would, then returns the record. */
async function storeSpecReport(harness: TicketHarness, runId: string, status: 0 | 1 | 2) {
  await editRecord(harness.home, KEY, (record) => ({
    ...record,
    run_reports: {
      ...record.run_reports,
      [runId]: {
        run_id: runId,
        stage: 'spec',
        persona: 'intake',
        status,
        ...(status === 0 ? { result: { kind: 'spec', scenario_ids: [], changed_paths: [] } } : {}),
      },
    },
  }));
}

describe('state_advance reads the stored Run Report', () => {
  it('advances from the stored report by Run id alone', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: KEY });
    await storeSpecReport(harness, 'R-1', 0);

    const advanced = await harness.tools.state_advance({ key: KEY, report_run_id: 'R-1' });
    const next = await harness.tools.state_get({ key: KEY });

    expect(advanced).toMatchObject({ ok: true, data: { state: { stage: 'spec' } } });
    expect(next).toMatchObject({ ok: true, data: { type: 'open_gate', kind: 'spec' } });
    const record = await recordOf(harness.home, KEY);
    expect(record.run_reports['R-1']).toMatchObject({ status: 0, stage: 'spec' });
  });

  it('refuses chat-supplied status and run objects as authority, changing nothing', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: KEY });

    const withStatus = await harness.tools.state_advance({
      key: KEY,
      report_run_id: 'R-1',
      status: 0,
    });
    const withRun = await harness.tools.state_advance({
      key: KEY,
      report_run_id: 'R-1',
      run: { id: 'R-1', stage: 'spec', persona: 'intake', boot_id: BOOT_ID },
    });
    const withRunId = await harness.tools.state_advance({ key: KEY, run_id: 'R-1' });

    expect(withStatus).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
    expect(withRun).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
    expect(withRunId).toMatchObject({ ok: false, error: { code: 'E_NOT_AUTHORIZED' } });
    const record = await recordOf(harness.home, KEY);
    expect(record.state).toMatchObject({ stage: 'spec' });
    expect(Object.keys(record.state.runs)).toEqual(['R-1']);
  });

  it('refuses a Run with no stored report and leaves State at its Stage', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: KEY });

    const result = await harness.tools.state_advance({ key: KEY, report_run_id: 'R-1' });

    expect(result).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
    const record = await recordOf(harness.home, KEY);
    expect(record.state.stage).toBe('spec');
    expect(record.state.runs['R-1']).toBeDefined();
  });

  it('replays an identical advance with the stored envelope and does not advance twice', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: KEY });
    await storeSpecReport(harness, 'R-1', 0);

    const first = await harness.tools.state_advance({ key: KEY, report_run_id: 'R-1' });
    const replay = await harness.tools.state_advance({ key: KEY, report_run_id: 'R-1' });

    expect(replay).toEqual(first);
    expect(replay).toMatchObject({ ok: true, data: { state: { stage: 'spec' } } });
  });
});

describe('state_get over the runs map', () => {
  it('repeats the same active Run and keeps exactly one Run in the map', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: KEY });

    const first = await harness.tools.state_get({ key: KEY });
    const second = await harness.tools.state_get({ key: KEY });

    expect(first).toMatchObject({ ok: true, data: { type: 'run_persona', run: { id: 'R-1' } } });
    expect(second).toEqual(first);
    expect(Object.keys((await recordOf(harness.home, KEY)).state.runs)).toEqual(['R-1']);
  });

  it('migrates a legacy state.run at the load boundary and writes only state.runs', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: KEY });
    const file = recordFile(harness.home, KEY);
    const raw = parse(await readFile(file, 'utf8')) as {
      state: { runs: Record<string, unknown> };
    };
    const [legacy] = Object.values(raw.state.runs) as Record<string, unknown>[];
    const withoutBoot = { ...legacy };
    delete withoutBoot.boot_id;
    const state: Record<string, unknown> = { ...raw.state, run: withoutBoot };
    delete state.runs;
    await writeFile(file, stringify({ ...raw, state }), 'utf8');

    const directive = await harness.tools.state_get({ key: KEY });
    const loaded = await recordOf(harness.home, KEY);

    expect(directive).toMatchObject({
      ok: true,
      data: { type: 'run_persona', run: { id: 'R-1' } },
    });
    expect(loaded.state).not.toHaveProperty('run');
    expect(Object.keys(loaded.state.runs)).toEqual(['R-1']);
    expect(loaded.state.runs['R-1']).toMatchObject({ boot_id: BOOT_ID, stage: 'spec' });
  });
});

describe('continue after an unattributed change', () => {
  it('issues a fresh Persona Run at the saved implement stage without an invalid transition', async () => {
    const harness = await createTicketHarness();
    await startImplementRun(harness, { withStartSnapshot: false });
    await harness.repo.writeFile('stray.txt', 'changed outside any Run\n');

    const raised = await harness.tools.state_get({ key: KEY });
    const gate = await harness.tools.gate_request({ key: KEY, reason: 'unattributed_change' });
    expect(gate).toMatchObject({ ok: true, data: { kind: 'ask_human', pending: true } });
    if (!gate.ok || !('id' in gate.data)) throw new Error('Expected a pending Ask Human Gate');
    const continued = await harness.tools.gate_confirm({
      key: KEY,
      gate_id: gate.data.id,
      decision: 'continue',
    });
    const resumed = await harness.tools.state_get({ key: KEY });

    expect(raised).toMatchObject({
      ok: true,
      data: { type: 'open_gate', kind: 'ask_human', reason: 'unattributed_change' },
    });
    expect(continued.ok).toBe(true);
    expect(resumed).toMatchObject({
      ok: true,
      data: { type: 'run_persona', run: { stage: 'implement:green', persona: 'implementer' } },
    });
    if (!resumed.ok || resumed.data.type !== 'run_persona') throw new Error('Expected a Run');
    expect(resumed.data.run.id).not.toBe('R-1');
    expect(Object.keys((await recordOf(harness.home, KEY)).state.runs)).toEqual([
      resumed.data.run.id,
    ]);
  });
});

describe('a failed Run is restored before the next Run is issued', () => {
  it('restores the failed Run delta, keeps its discard ref, then issues a fresh Run for the Stage', async () => {
    const harness = await createTicketHarness();
    await harness.repo.writeFile('app.txt', 'original\n');
    await harness.repo.git(['add', 'app.txt']);
    await harness.repo.git(['commit', '-m', 'add app']);
    await startImplementRun(harness, { withStartSnapshot: true });
    await harness.repo.writeFile('app.txt', 'changed by the failed Run\n');
    await harness.repo.writeFile('added.txt', 'added by the failed Run\n');
    await storeRunReport(harness.home, KEY, 'R-1', 1, 'implement:green');

    const advanced = await harness.tools.state_advance({ key: KEY, report_run_id: 'R-1' });
    const next = await harness.tools.state_get({ key: KEY });

    expect(advanced).toMatchObject({ ok: true, data: { state: { stage: 'implement:green' } } });
    expect(await readFile(join(harness.repo.root, 'app.txt'), 'utf8')).toBe('original\n');
    expect(existsSync(join(harness.repo.root, 'added.txt'))).toBe(false);
    await expect(
      harness.repo.git(['rev-parse', '--verify', 'refs/agentflow/PROJ-1/R-1']),
    ).resolves.toMatch(/[0-9a-f]{40}/);
    if (!next.ok || next.data.type !== 'run_persona') throw new Error('Expected a fresh Run');
    expect(next.data.run).toMatchObject({
      stage: 'implement:green',
      persona: 'implementer',
      boot_id: BOOT_ID,
    });
    expect(next.data.run.id).not.toBe('R-1');
    const record = await recordOf(harness.home, KEY);
    expect(Object.keys(record.state.runs)).toEqual([next.data.run.id]);
    expect(record.pending.every((effect) => effect.done === true)).toBe(true);
  });

  it('a report the engine refuses restores nothing and keeps the Run and its work', async () => {
    const harness = await createTicketHarness();
    await harness.repo.writeFile('app.txt', 'original\n');
    await harness.repo.git(['add', 'app.txt']);
    await harness.repo.git(['commit', '-m', 'add app']);
    await harness.tools.start_ticket({ key: KEY });
    await harness.repo.writeFile('app.txt', 'changed by the Run\n');
    // A spec status 1 has no Stage Graph row: the engine refuses it, so no work may be restored.
    await storeRunReport(harness.home, KEY, 'R-1', 1, 'spec');

    const refused = await harness.tools.state_advance({ key: KEY, report_run_id: 'R-1' });

    expect(refused).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
    expect(await readFile(join(harness.repo.root, 'app.txt'), 'utf8')).toBe('changed by the Run\n');
    expect(Object.keys((await recordOf(harness.home, KEY)).state.runs)).toEqual(['R-1']);
  });
});

describe('status 2 restores the Run before escalation', () => {
  it('restores the Run delta and pins both refs before the escalation Run is issued', async () => {
    const harness = await createTicketHarness();
    await harness.repo.writeFile('app.txt', 'original\n');
    await harness.repo.git(['add', 'app.txt']);
    await harness.repo.git(['commit', '-m', 'add app']);
    await startImplementRun(harness, { withStartSnapshot: true });
    await harness.repo.writeFile('app.txt', 'changed by the blocked Run\n');
    await storeRunReport(harness.home, KEY, 'R-1', 2, 'implement:green');

    const advanced = await harness.tools.state_advance({ key: KEY, report_run_id: 'R-1' });
    const next = await harness.tools.state_get({ key: KEY });

    expect(advanced).toMatchObject({ ok: true, data: { state: { stage: 'escalation' } } });
    expect(await readFile(join(harness.repo.root, 'app.txt'), 'utf8')).toBe('original\n');
    await expect(
      harness.repo.git(['rev-parse', '--verify', 'refs/agentflow-snapshots/PROJ-1/R-1/start']),
    ).resolves.toMatch(/[0-9a-f]{40}/);
    await expect(
      harness.repo.git(['rev-parse', '--verify', 'refs/agentflow/PROJ-1/R-1']),
    ).resolves.toMatch(/[0-9a-f]{40}/);
    // The escalation Stage opens its own Gate; the Conductor, not a Persona Run, takes the next step.
    expect(next).toMatchObject({ ok: true, data: { type: 'open_gate', kind: 'escalation' } });
    const record = await recordOf(harness.home, KEY);
    expect(record.pending.every((effect) => effect.done === true)).toBe(true);
  });
});

describe('a wait pending across a boot', () => {
  it('discards the old Run work, keeps the wait, and issues no Run while the wait holds', async () => {
    const harness = await createTicketHarness();
    await harness.repo.writeFile('app.txt', 'original\n');
    await harness.repo.git(['add', 'app.txt']);
    await harness.repo.git(['commit', '-m', 'add app']);
    await startImplementRun(harness, { withStartSnapshot: true });
    await editRecord(harness.home, KEY, (record) => ({
      ...record,
      state: { ...record.state, waits: ['ask_human'] },
    }));
    await harness.repo.writeFile('app.txt', 'changed by the old Run\n');

    const directive = await stateToolsFor(harness, OTHER_BOOT, () => 'R-new').state_get({
      key: KEY,
    });

    expect(directive).toMatchObject({ ok: true, data: { type: 'open_gate', kind: 'ask_human' } });
    expect(await readFile(join(harness.repo.root, 'app.txt'), 'utf8')).toBe('original\n');
    const record = await recordOf(harness.home, KEY);
    expect(record.state.runs).toEqual({});
    expect(record.state.waits).toEqual(['ask_human']);
    expect(record.pending.every((effect) => effect.done === true)).toBe(true);
  });
});

describe('a missing report is completed only by the Conductor', () => {
  it('refuses to infer a missing report from state_get and completes it only on an explicit request', async () => {
    const harness = await createTicketHarness();
    await harness.repo.writeFile('app.txt', 'original\n');
    await harness.repo.git(['add', 'app.txt']);
    await harness.repo.git(['commit', '-m', 'add app']);
    await startImplementRun(harness, { withStartSnapshot: true });
    await harness.repo.writeFile('app.txt', 'changed by the silent Run\n');

    const refused = await harness.tools.state_advance({ key: KEY, report_run_id: 'R-1' });
    const repeated = await harness.tools.state_get({ key: KEY });

    expect(refused).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
    expect(repeated).toMatchObject({ ok: true, data: { type: 'run_persona', run: { id: 'R-1' } } });
    expect(await readFile(join(harness.repo.root, 'app.txt'), 'utf8')).toBe(
      'changed by the silent Run\n',
    );

    const completed = await harness.tools.state_advance({
      key: KEY,
      report_run_id: 'R-1',
      missing_report: true,
    });
    const record = await recordOf(harness.home, KEY);

    expect(completed).toMatchObject({ ok: true, data: { state: { stage: 'implement:green' } } });
    // The synthesized report and the recovery facts persist in the same durable commit, and the stored
    // record still validates against the full schema (recordOf goes through loadRecord).
    expect(record.run_reports['R-1']).toEqual({
      run_id: 'R-1',
      stage: 'implement:green',
      persona: 'implementer',
      status: 1,
      reason: 'missing_report',
    });
    expect(record.pending.every((effect) => effect.done === true)).toBe(true);
    expect(await readFile(join(harness.repo.root, 'app.txt'), 'utf8')).toBe('original\n');
    const fresh = Object.values(record.state.runs);
    expect(fresh).toEqual([expect.objectContaining({ stage: 'implement:green' })]);
    expect(fresh[0]?.id).not.toBe('R-1');
  });
});

describe('the record must not change between planning and its journal commit', () => {
  it('fails closed and overwrites nothing when the record changed during planning', async () => {
    const harness = await createTicketHarness();
    await harness.repo.writeFile('app.txt', 'original\n');
    await harness.repo.git(['add', 'app.txt']);
    await harness.repo.git(['commit', '-m', 'add app']);
    await startImplementRun(harness, { withStartSnapshot: true });
    await harness.repo.writeFile('app.txt', 'changed by the Run\n');
    await storeRunReport(harness.home, KEY, 'R-1', 1, 'implement:green');
    const file = recordFile(harness.home, KEY);
    let interleaved = false;
    const tools = createStateTools({
      home: harness.home,
      repoId: REPO_ID,
      bootId: BOOT_ID,
      workspaceRoot: harness.repo.root,
      repo: gitRepoOf(harness),
      now: () => {
        // A second writer changes the stored record once, while the advance is being planned.
        if (!interleaved) {
          interleaved = true;
          const stored = parse(readFileSync(file, 'utf8')) as {
            snapshots: Record<string, unknown>;
          };
          writeFileSync(
            file,
            stringify({ ...stored, snapshots: { ...stored.snapshots, interloper: { paths: [] } } }),
            'utf8',
          );
        }
        return NOW;
      },
      ids: () => 'R-new',
    });

    const advanced = await tools.state_advance({ key: KEY, report_run_id: 'R-1' });
    const record = await recordOf(harness.home, KEY);

    expect(advanced).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
    expect(advanced.ok ? '' : advanced.error.message).toContain('changed since it was read');
    expect(await readFile(join(harness.repo.root, 'app.txt'), 'utf8')).toBe('changed by the Run\n');
    expect(record.pending).toEqual([]);
    expect(Object.keys(record.snapshots)).toContain('interloper');
    // A refused plan writes no Memlog line: the limitation is recorded only at a durable commit.
    expect(await readFile(memlogFile(harness.home, KEY), 'utf8')).not.toContain(
      'no recorded end Snapshot',
    );
    expect(Object.keys(record.state.runs)).toEqual(['R-1']);
  });
});

describe('post-end protection and recovery capture', () => {
  async function seedFailedImplementRun(harness: TicketHarness): Promise<void> {
    await harness.repo.writeFile('app.txt', 'original\n');
    await harness.repo.git(['add', 'app.txt']);
    await harness.repo.git(['commit', '-m', 'add app']);
    await startImplementRun(harness, { withStartSnapshot: true });
  }

  it('restores nothing and raises unattributed_change when changes followed the recorded end', async () => {
    const harness = await createTicketHarness();
    await seedFailedImplementRun(harness);
    await harness.repo.writeFile('app.txt', 'the Run work\n');
    const end = await snapshotOf(harness);
    await editRecord(harness.home, KEY, (record) => ({
      ...record,
      snapshots: { ...record.snapshots, 'R-1:end': end },
    }));
    await harness.repo.writeFile('app.txt', 'edited after the end\n');
    await harness.repo.writeFile('notes.txt', 'a human note\n');
    await storeRunReport(harness.home, KEY, 'R-1', 1, 'implement:green');

    const refused = await harness.tools.state_advance({ key: KEY, report_run_id: 'R-1' });
    const record = await recordOf(harness.home, KEY);

    expect(refused).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
    expect(refused.ok ? '' : refused.error.message).toContain('unattributed_change');
    expect(record.state).toMatchObject({ stage: 'ask_human', waits: ['ask_human'] });
    expect(record.state.runs).toEqual({});
    expect(record.pending).toEqual([]);
    expect(await readFile(join(harness.repo.root, 'app.txt'), 'utf8')).toBe(
      'edited after the end\n',
    );
    expect(existsSync(join(harness.repo.root, 'notes.txt'))).toBe(true);
    await expect(
      harness.repo.git(['rev-parse', '--verify', 'refs/agentflow/PROJ-1/R-1']),
    ).rejects.toThrow();
  });

  it('restores the Run delta and keeps its discard ref when the tree still matches the recorded end', async () => {
    const harness = await createTicketHarness();
    await seedFailedImplementRun(harness);
    await harness.repo.writeFile('app.txt', 'the Run work\n');
    const end = await snapshotOf(harness);
    await editRecord(harness.home, KEY, (record) => ({
      ...record,
      snapshots: { ...record.snapshots, 'R-1:end': end },
    }));
    await storeRunReport(harness.home, KEY, 'R-1', 1, 'implement:green');

    const advanced = await harness.tools.state_advance({ key: KEY, report_run_id: 'R-1' });

    expect(advanced).toMatchObject({ ok: true, data: { state: { stage: 'implement:green' } } });
    expect(await readFile(join(harness.repo.root, 'app.txt'), 'utf8')).toBe('original\n');
    const discardTree = (
      await harness.repo.git(['rev-parse', '--verify', 'refs/agentflow/PROJ-1/R-1^{tree}'])
    ).trim();
    expect(discardTree).toBe(end.id);
  });

  it('captures the whole window under the discard ref and records the limitation when no end was recorded', async () => {
    const harness = await createTicketHarness();
    await seedFailedImplementRun(harness);
    await harness.repo.writeFile('app.txt', 'changed without an end\n');
    await storeRunReport(harness.home, KEY, 'R-1', 1, 'implement:green');

    const advanced = await harness.tools.state_advance({ key: KEY, report_run_id: 'R-1' });
    const memlog = await readFile(memlogFile(harness.home, KEY), 'utf8');

    expect(advanced).toMatchObject({ ok: true, data: { state: { stage: 'implement:green' } } });
    expect(memlog).toContain('has no recorded end Snapshot');
    expect(await readFile(join(harness.repo.root, 'app.txt'), 'utf8')).toBe('original\n');
    await expect(
      harness.repo.git(['rev-parse', '--verify', 'refs/agentflow/PROJ-1/R-1']),
    ).resolves.toMatch(/[0-9a-f]{40}/);
  });

  it('journals the discard ref before the restore runs', async () => {
    const harness = await createTicketHarness();
    await seedFailedImplementRun(harness);
    await harness.repo.writeFile('app.txt', 'changed by the failed Run\n');
    await storeRunReport(harness.home, KEY, 'R-1', 1, 'implement:green');
    const order: string[] = [];
    const tools = stateToolsFor(
      harness,
      BOOT_ID,
      () => 'R-new',
      async (effect) => {
        order.push(effect.kind);
        if (effect.kind === 'restore_snapshot') {
          // The discard ref must already be durable when the restore executes.
          await harness.repo.git(['rev-parse', '--verify', 'refs/agentflow/PROJ-1/R-1']);
        }
        await executeGitEffect(gitRepoOf(harness), effect);
      },
    );

    const advanced = await tools.state_advance({ key: KEY, report_run_id: 'R-1' });

    expect(advanced).toMatchObject({ ok: true });
    expect(order).toEqual(['discard_ref', 'restore_snapshot']);
  });
});

describe('boot recovery of old-boot Runs', () => {
  it('discards the old Run, restores its delta, pins both refs and issues a new Run id', async () => {
    const harness = await createTicketHarness();
    await harness.repo.writeFile('app.txt', 'original\n');
    await harness.repo.git(['add', 'app.txt']);
    await harness.repo.git(['commit', '-m', 'add app']);
    await startImplementRun(harness, { withStartSnapshot: true });
    await harness.repo.writeFile('app.txt', 'changed by the old Run\n');
    await harness.repo.writeFile('added.txt', 'added by the old Run\n');

    const tools = stateToolsFor(harness, OTHER_BOOT, () => 'R-new');
    const directive = await tools.state_get({ key: KEY });

    expect(directive).toMatchObject({
      ok: true,
      data: {
        type: 'run_persona',
        run: { id: 'R-new', stage: 'implement:green', boot_id: OTHER_BOOT },
      },
    });
    expect(await readFile(join(harness.repo.root, 'app.txt'), 'utf8')).toBe('original\n');
    expect(existsSync(join(harness.repo.root, 'added.txt'))).toBe(false);
    await expect(
      harness.repo.git(['rev-parse', '--verify', 'refs/agentflow/PROJ-1/R-1']),
    ).resolves.toMatch(/[0-9a-f]{40}/);
    await expect(
      harness.repo.git(['rev-parse', '--verify', 'refs/agentflow-snapshots/PROJ-1/R-1/end']),
    ).resolves.toMatch(/[0-9a-f]{40}/);
    const record = await recordOf(harness.home, KEY);
    expect(Object.keys(record.state.runs)).toEqual(['R-new']);
    expect(record.pending.every((effect) => effect.done === true)).toBe(true);
  });

  it('a crash between the discard ref and the restore resumes on the next start', async () => {
    const harness = await createTicketHarness();
    await harness.repo.writeFile('app.txt', 'original\n');
    await harness.repo.git(['add', 'app.txt']);
    await harness.repo.git(['commit', '-m', 'add app']);
    await startImplementRun(harness, { withStartSnapshot: true });
    await harness.repo.writeFile('app.txt', 'changed by the old Run\n');

    const crashing = stateToolsFor(
      harness,
      OTHER_BOOT,
      () => 'R-new',
      async (effect) => {
        if (effect.kind === 'restore_snapshot') throw new Error('simulated crash before restore');
        await executeGitEffect(gitRepoOf(harness), effect);
      },
    );
    const crashed = await crashing.state_get({ key: KEY });

    expect(crashed).toMatchObject({ ok: false });
    const midway = await recordOf(harness.home, KEY);
    expect(Object.keys(midway.state.runs)).toEqual(['R-1']);
    expect(midway.pending.find((effect) => effect.kind === 'discard_ref')?.done).toBe(true);
    // The recovery facts are durable in the journal: the restore row names its Run, snapshot and paths.
    expect(midway.pending.find((effect) => effect.kind === 'restore_snapshot')).toMatchObject({
      payload: { run_id: 'R-1', paths: ['app.txt'] },
    });
    expect(midway.pending.find((effect) => effect.kind === 'restore_snapshot')?.done).not.toBe(
      true,
    );
    await expect(
      harness.repo.git(['rev-parse', '--verify', 'refs/agentflow/PROJ-1/R-1']),
    ).resolves.toMatch(/[0-9a-f]{40}/);

    const resumed = stateToolsFor(harness, OTHER_BOOT, () => 'R-new');
    const directive = await resumed.state_get({ key: KEY });

    expect(directive).toMatchObject({
      ok: true,
      data: { type: 'run_persona', run: { id: 'R-new' } },
    });
    expect(await readFile(join(harness.repo.root, 'app.txt'), 'utf8')).toBe('original\n');
    expect(Object.keys((await recordOf(harness.home, KEY)).state.runs)).toEqual(['R-new']);
  });
});
