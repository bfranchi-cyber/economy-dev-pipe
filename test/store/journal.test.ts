import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerRecord } from '../../src/engine/schemas.js';
import { appendMemlog, countMemlogEntries } from '../../src/store/append-log.js';
import { nodeFileLayer, type FileLayer } from '../../src/store/file-layer.js';
import { createJournal, type JournalEffectRequest } from '../../src/store/journal.js';
import { commitRecord, loadRecord } from '../../src/store/record.js';

const REPO = 'repo-a';
const TICKET = 'FAKE-1';
const directories: string[] = [];

async function createHome(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'agentflow-journal-test-'));
  directories.push(directory);
  return directory;
}

function makeRecord(): ServerRecord {
  return {
    state: { stage: 'spec', waits: [], runs: {} },
    boot_id: 'boot-1',
    counters: { phase: {}, goal: {}, ticket: { patch_loops: 0, ask_human: 0 }, gate: {} },
    next_ids: {},
    pending: [],
    memlog_entries: 0,
    approved_versions: {},
    config_digest: 'a'.repeat(64),
    gate_records: [],
    pending_gates: [],
    run_reports: {},
    snapshots: {},
    overrides: {},
    review_bundles: {},
    handoffs: {},
  };
}

function sequentialKeys(): () => string {
  let key = 0;
  return () => `E-${++key}`;
}

/** Records every rename that lands on record.yml into a shared timeline. */
function timelineLayer(timeline: string[]): FileLayer {
  return {
    ...nodeFileLayer,
    rename: async (source, destination) => {
      if (destination.endsWith('record.yml')) timeline.push('record');
      return nodeFileLayer.rename(source, destination);
    },
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('ordered effect journal', () => {
  it('commits the state and the whole ordered pending list in one record rename before any effect runs', async () => {
    const home = await createHome();
    const timeline: string[] = [];
    const pendingSeenByEffects: string[][] = [];
    const journal = createJournal({
      home,
      repoId: REPO,
      fileLayer: timelineLayer(timeline),
      makeKey: sequentialKeys(),
      execute: async (effect) => {
        const saved = await loadRecord(home, REPO, TICKET);
        if (!saved.ok) throw new Error(saved.error.message);
        pendingSeenByEffects.push(saved.data.pending.map((entry) => entry.kind));
        timeline.push(`effect:${effect.kind}`);
      },
    });

    await journal.commitTransition(TICKET, makeRecord(), [{ kind: 'push' }, { kind: 'commit' }]);

    expect(timeline).toEqual(['record', 'effect:push', 'record', 'effect:commit', 'record']);
    expect(pendingSeenByEffects).toEqual([
      ['push', 'commit'],
      ['push', 'commit'],
    ]);
  });

  it('runs each effect in order and marks it done with its own commit', async () => {
    const home = await createHome();
    const executed: string[] = [];
    const journal = createJournal({
      home,
      repoId: REPO,
      makeKey: sequentialKeys(),
      execute: async (effect) => {
        executed.push(effect.key);
      },
    });

    await journal.commitTransition(TICKET, makeRecord(), [{ kind: 'push' }, { kind: 'commit' }]);

    expect(executed).toEqual(['E-1', 'E-2']);
    expect(await loadRecord(home, REPO, TICKET)).toMatchObject({
      ok: true,
      data: { pending: [{ done: true }, { done: true }] },
    });
  });

  it('resumes only the unfinished entries, in order', async () => {
    const home = await createHome();
    await commitRecord(home, REPO, TICKET, {
      ...makeRecord(),
      pending: [
        { kind: 'a', key: 'E-1', done: true },
        { kind: 'b', key: 'E-2', done: false },
        { kind: 'c', key: 'E-3', done: false },
      ],
    });
    const executed: string[] = [];
    const journal = createJournal({
      home,
      repoId: REPO,
      execute: async (effect) => {
        executed.push(effect.kind);
      },
    });

    await journal.resumePending(TICKET);

    expect(executed).toEqual(['b', 'c']);
    expect(await loadRecord(home, REPO, TICKET)).toMatchObject({
      ok: true,
      data: { pending: [{ done: true }, { done: true }, { done: true }] },
    });
  });

  it('is a no-op on an empty journal and makes no record commit', async () => {
    const home = await createHome();
    await commitRecord(home, REPO, TICKET, makeRecord());
    const timeline: string[] = [];
    const executed: string[] = [];
    const journal = createJournal({
      home,
      repoId: REPO,
      fileLayer: timelineLayer(timeline),
      execute: async (effect) => {
        executed.push(effect.kind);
      },
    });

    await journal.resumePending(TICKET);

    expect(executed).toEqual([]);
    expect(timeline).toEqual([]);
  });

  it('keeps a failing effect pending, stops the run, and propagates the original error', async () => {
    const home = await createHome();
    const error = new Error('remote unavailable');
    const executed: string[] = [];
    const journal = createJournal({
      home,
      repoId: REPO,
      makeKey: sequentialKeys(),
      execute: async (effect) => {
        executed.push(effect.kind);
        if (effect.kind === 'push') throw error;
      },
    });

    await expect(
      journal.commitTransition(TICKET, makeRecord(), [{ kind: 'push' }, { kind: 'commit' }]),
    ).rejects.toBe(error);
    await expect(journal.resumePending(TICKET)).rejects.toBe(error);

    expect(executed).toEqual(['push', 'push']);
    expect(await loadRecord(home, REPO, TICKET)).toMatchObject({
      ok: true,
      data: {
        pending: [
          { kind: 'push', done: false },
          { kind: 'commit', done: false },
        ],
      },
    });
  });

  it('runs nothing on a repeated resume after success', async () => {
    const home = await createHome();
    const executed: string[] = [];
    const journal = createJournal({
      home,
      repoId: REPO,
      execute: async (effect) => {
        executed.push(effect.kind);
      },
    });
    await journal.commitTransition(TICKET, makeRecord(), [{ kind: 'push' }, { kind: 'commit' }]);

    await journal.resumePending(TICKET);
    await journal.resumePending(TICKET);

    expect(executed).toEqual(['push', 'commit']);
  });

  it('holds the per-Ticket mutex: a commit waits for a resume already running on the same Ticket', async () => {
    const home = await createHome();
    const started = deferred();
    const release = deferred();
    const journal = createJournal({
      home,
      repoId: REPO,
      execute: async () => {
        started.resolve();
        await release.promise;
      },
    });
    await commitRecord(home, REPO, TICKET, {
      ...makeRecord(),
      pending: [{ kind: 'push', key: 'E-1', done: false }],
    });
    const resume = journal.resumePending(TICKET);
    await started.promise;

    let committed = false;
    const commit = journal
      .commitTransition(
        TICKET,
        { ...makeRecord(), state: { stage: 'plan', waits: [], runs: {} } },
        [],
      )
      .then(() => {
        committed = true;
      });
    try {
      await new Promise((done) => setTimeout(done, 20));
      expect(committed).toBe(false);
      expect(await loadRecord(home, REPO, TICKET)).toMatchObject({
        ok: true,
        data: { state: { stage: 'spec' } },
      });
    } finally {
      release.resolve();
      await Promise.all([resume, commit]);
    }
    expect(await loadRecord(home, REPO, TICKET)).toMatchObject({
      ok: true,
      data: { state: { stage: 'plan' } },
    });
  });
});

describe('Memlog line count and resume (journal)', () => {
  it('records the Memlog line count in the record at each commit', async () => {
    const home = await createHome();
    const memlog = join(home, 'memlog.md');
    await appendMemlog(memlog, {
      timestamp: '2026-11-18T00:00:00.000Z',
      row_id: 'G-1',
      message: 'one',
    });
    await appendMemlog(memlog, {
      timestamp: '2026-11-18T00:00:01.000Z',
      row_id: 'G-2',
      message: 'two',
    });
    const journal = createJournal({
      home,
      repoId: REPO,
      memlogPath: () => memlog,
      execute: async () => {},
    });

    await journal.commitTransition(TICKET, makeRecord(), []);

    expect(await loadRecord(home, REPO, TICKET)).toMatchObject({
      ok: true,
      data: { memlog_entries: 2 },
    });
  });

  it('truncates a Memlog longer than the recorded count before any effect runs on resume', async () => {
    const home = await createHome();
    const memlog = join(home, 'memlog.md');
    await appendMemlog(memlog, {
      timestamp: '2026-11-18T00:00:00.000Z',
      row_id: 'G-1',
      message: 'one',
    });
    let failOnce = true;
    const journal = createJournal({
      home,
      repoId: REPO,
      memlogPath: () => memlog,
      execute: async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error('boom');
        }
      },
    });
    await expect(
      journal.commitTransition(TICKET, makeRecord(), [{ kind: 'push' }]),
    ).rejects.toThrow('boom');
    // A crash after the Memlog append and before the next commit leaves an uncommitted entry behind.
    await appendMemlog(memlog, {
      timestamp: '2026-11-18T00:00:01.000Z',
      row_id: 'G-2',
      message: 'two',
    });
    const linesSeenByEffect: number[] = [];
    const resumed = createJournal({
      home,
      repoId: REPO,
      memlogPath: () => memlog,
      execute: async () => {
        linesSeenByEffect.push(countMemlogEntries(await readFile(memlog, 'utf8')));
      },
    });

    await resumed.resumePending(TICKET);

    expect(linesSeenByEffect).toEqual([1]);
    expect(countMemlogEntries(await readFile(memlog, 'utf8'))).toBe(1);
  });

  it('refuses on resume a Memlog shorter than the recorded count with E_RECORD_CORRUPT', async () => {
    const home = await createHome();
    const memlog = join(home, 'memlog.md');
    await appendMemlog(memlog, {
      timestamp: '2026-11-18T00:00:00.000Z',
      row_id: 'G-1',
      message: 'one',
    });
    const journal = createJournal({
      home,
      repoId: REPO,
      memlogPath: () => memlog,
      execute: async () => {},
    });
    await journal.commitTransition(TICKET, makeRecord(), []);
    await rm(memlog);

    await expect(journal.resumePending(TICKET)).rejects.toMatchObject({ code: 'E_RECORD_CORRUPT' });
  });
});

describe('typed effect payloads (journal)', () => {
  const discardPayload = { run_id: 'R-2', tree: 'b'.repeat(40), ref: 'refs/agentflow/discard/R-2' };

  it('persists a discard_ref payload with its row and hands the same payload to a fresh journal after a crash', async () => {
    const home = await createHome();
    const crashing = createJournal({
      home,
      repoId: REPO,
      makeKey: sequentialKeys(),
      execute: async () => {
        throw new Error('crash after ref creation');
      },
    });

    await expect(
      crashing.commitTransition(TICKET, makeRecord(), [
        { kind: 'discard_ref', payload: discardPayload },
      ]),
    ).rejects.toThrow('crash after ref creation');
    expect(await loadRecord(home, REPO, TICKET)).toMatchObject({
      ok: true,
      data: {
        pending: [{ kind: 'discard_ref', key: 'E-1', done: false, payload: discardPayload }],
      },
    });

    const executed: unknown[] = [];
    const fresh = createJournal({
      home,
      repoId: REPO,
      execute: async (effect) => {
        executed.push(effect);
      },
    });
    await fresh.resumePending(TICKET);

    expect(executed).toEqual([
      { kind: 'discard_ref', key: 'E-1', done: false, payload: discardPayload },
    ]);
  });

  it('refuses a restore_snapshot request without a payload before anything is written', async () => {
    const home = await createHome();
    const journal = createJournal({ home, repoId: REPO, execute: async () => {} });
    const bare = [{ kind: 'restore_snapshot' }] as unknown as JournalEffectRequest[];

    await expect(journal.commitTransition(TICKET, makeRecord(), bare)).rejects.toThrow();
    expect(await loadRecord(home, REPO, TICKET)).toMatchObject({ ok: false });
  });
});

async function loadedData(home: string): Promise<ServerRecord> {
  const loaded = await loadRecord(home, REPO, TICKET);
  if (!loaded.ok) throw new Error(loaded.error.message);
  return loaded.data;
}

describe('compare-and-set commit (journal)', () => {
  it('refuses a commit whose expected record was overwritten, keeping the intervening record and running no effect', async () => {
    const home = await createHome();
    const memlog = join(home, 'memlog.md');
    await appendMemlog(memlog, {
      timestamp: '2026-11-18T00:00:00.000Z',
      row_id: 'G-1',
      message: 'one',
    });
    await commitRecord(home, REPO, TICKET, makeRecord());
    const expected = await loadedData(home);
    await commitRecord(home, REPO, TICKET, { ...expected, next_ids: { run: 7 } });
    const executed: string[] = [];
    const journal = createJournal({
      home,
      repoId: REPO,
      memlogPath: () => memlog,
      execute: async (effect) => {
        executed.push(effect.kind);
      },
    });

    await expect(
      journal.commitTransition(
        TICKET,
        { ...expected, state: { stage: 'plan', waits: [], runs: {} } },
        [{ kind: 'push' }],
        expected,
      ),
    ).rejects.toMatchObject({ code: 'E_INVALID_TRANSITION' });

    expect(executed).toEqual([]);
    expect(await loadedData(home)).toMatchObject({
      next_ids: { run: 7 },
      state: { stage: 'spec' },
      pending: [],
    });
    expect(countMemlogEntries(await readFile(memlog, 'utf8'))).toBe(1);
  });

  it('keeps an unfinished journal row in order before the new effects instead of dropping it', async () => {
    const home = await createHome();
    await commitRecord(home, REPO, TICKET, {
      ...makeRecord(),
      pending: [{ kind: 'legacy', key: 'L-1', done: false }],
    });
    const expected = await loadedData(home);
    const executed: string[] = [];
    const journal = createJournal({
      home,
      repoId: REPO,
      makeKey: sequentialKeys(),
      execute: async (effect) => {
        executed.push(effect.kind);
      },
    });

    await journal.commitTransition(TICKET, expected, [{ kind: 'push' }], expected);

    expect(executed).toEqual(['legacy', 'push']);
    expect(await loadedData(home)).toMatchObject({
      pending: [
        { kind: 'legacy', key: 'L-1', done: true },
        { kind: 'push', key: 'E-1', done: true },
      ],
    });
  });

  it('applies a commit whose expected record matches and runs its effects in order', async () => {
    const home = await createHome();
    await commitRecord(home, REPO, TICKET, makeRecord());
    const expected = await loadedData(home);
    const executed: string[] = [];
    const journal = createJournal({
      home,
      repoId: REPO,
      execute: async (effect) => {
        executed.push(effect.kind);
      },
    });

    await journal.commitTransition(
      TICKET,
      { ...expected, state: { stage: 'plan', waits: [], runs: {} } },
      [{ kind: 'push' }, { kind: 'commit' }],
      expected,
    );

    expect(executed).toEqual(['push', 'commit']);
    expect(await loadedData(home)).toMatchObject({
      state: { stage: 'plan' },
      pending: [{ done: true }, { done: true }],
    });
  });
});
