import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerRecord } from '../../src/engine/schemas.js';
import { appendMemlog } from '../../src/store/append-log.js';
import { getBlob, putBlob } from '../../src/store/blobs.js';
import { nodeFileLayer, type FileLayer } from '../../src/store/file-layer.js';
import { createJournal, type Journal } from '../../src/store/journal.js';
import { commitRecord, loadRecord } from '../../src/store/record.js';
import { getRepoPaths } from '../../src/workspace/paths.js';
import { makeRecord } from './record-fixtures.js';

const REPO = 'repo-a';
const TICKET = 'FAKE-1';
const SETUP_TIME = '2026-11-18T00:00:01.000Z';
const TRANSITION_TIME = '2026-11-18T00:00:02.000Z';
const TEMPORARY_RECORD = 'temporary record';
const RECORD_RENAME = `rename ${TEMPORARY_RECORD} -> record.yml`;

const directories: string[] = [];

/** The simulated power cut: thrown by the fault layer, never by the code under test. */
class SimulatedCrash extends Error {
  constructor(readonly point: string) {
    super(`simulated crash ${point}`);
    this.name = 'SimulatedCrash';
  }
}

interface CrashPlan {
  crashAt: number;
  when: 'before' | 'after';
  operations: string[];
}

function label(path: string): string {
  return path.endsWith('.tmp') ? TEMPORARY_RECORD : basename(path);
}

/** Performs every file operation through the real file system, crashing at the planned one. */
function faultyLayer(plan: CrashPlan): FileLayer {
  async function run<T>(name: string, perform: () => Promise<T>): Promise<T> {
    plan.operations.push(name);
    const hit = plan.operations.length === plan.crashAt;
    const point = `${plan.when} ${name} (operation ${plan.crashAt})`;
    if (hit && plan.when === 'before') throw new SimulatedCrash(point);
    const result = await perform();
    if (hit && plan.when === 'after') throw new SimulatedCrash(point);
    return result;
  }
  return {
    appendFile: (path, contents, encoding) =>
      run(`appendFile ${label(path)}`, () => nodeFileLayer.appendFile(path, contents, encoding)),
    mkdir: (path, options) => run('mkdir', () => nodeFileLayer.mkdir(path, options)),
    truncate: (path, length) =>
      run(`truncate ${label(path)}`, () => nodeFileLayer.truncate(path, length)),
    readFile: (path, encoding) =>
      run(`readFile ${label(path)}`, () => nodeFileLayer.readFile(path, encoding)),
    readBytes: (path) => run(`readBytes ${label(path)}`, () => nodeFileLayer.readBytes(path)),
    rename: (source, destination) =>
      run(`rename ${label(source)} -> ${label(destination)}`, () =>
        nodeFileLayer.rename(source, destination),
      ),
    rm: (path, options) => run(`rm ${label(path)}`, () => nodeFileLayer.rm(path, options)),
    writeFile: (path, contents, encoding) =>
      run(`writeFile ${label(path)}`, () => nodeFileLayer.writeFile(path, contents, encoding)),
    writeBytes: (path, bytes) =>
      run(`writeBytes ${label(path)}`, () => nodeFileLayer.writeBytes(path, bytes)),
  };
}

function sequentialKeys(): () => string {
  let key = 0;
  return () => `E-${++key}`;
}

interface Execution {
  key: string;
  kind: string;
}

function journalFor(home: string, fileLayer: FileLayer, executions: Execution[]): Journal {
  return createJournal({
    home,
    repoId: REPO,
    fileLayer,
    makeKey: sequentialKeys(),
    memlogPath: (key) => getRepoPaths(home, REPO, key).memlog,
    execute: async (effect) => {
      executions.push({ key: effect.key, kind: effect.kind });
    },
  });
}

/** One Ticket with one Memlog entry and a committed record, written by the real store. */
async function setupHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'agentflow-crash-test-'));
  directories.push(home);
  await appendMemlog(getRepoPaths(home, REPO, TICKET).memlog, {
    timestamp: SETUP_TIME,
    row_id: 'G-1',
    message: 'spec',
  });
  await commitRecord(home, REPO, TICKET, {
    ...makeRecord({ boot_id: 'boot-1' }),
    memlog_entries: 1,
  });
  return home;
}

async function readRecord(home: string): Promise<ServerRecord> {
  const loaded = await loadRecord(home, REPO, TICKET);
  if (!loaded.ok) throw new Error(loaded.error.message);
  return loaded.data;
}

/** The transition under test: one Memlog entry, then the record commit, then two effects. */
async function transition(
  home: string,
  fileLayer: FileLayer,
  executions: Execution[],
): Promise<void> {
  const current = await readRecord(home);
  await appendMemlog(
    getRepoPaths(home, REPO, TICKET).memlog,
    { timestamp: TRANSITION_TIME, row_id: 'G-2', message: 'plan' },
    fileLayer,
  );
  await journalFor(home, fileLayer, executions).commitTransition(
    TICKET,
    { ...current, state: { stage: 'plan', waits: [], runs: {} } },
    [{ kind: 'push' }, { kind: 'commit' }],
  );
}

function doneKeys(record: ServerRecord): string[] {
  return record.pending.filter((effect) => effect.done).map((effect) => effect.key);
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('record-store crash injection', () => {
  it('reaches every crash point of the transition: temp write, rename, Memlog append and between effects', async () => {
    const home = await setupHome();
    const plan: CrashPlan = { crashAt: Number.POSITIVE_INFINITY, when: 'after', operations: [] };
    await transition(home, faultyLayer(plan), []);

    expect(plan.operations).toEqual(
      expect.arrayContaining([
        'appendFile memlog.md',
        `writeFile ${TEMPORARY_RECORD}`,
        RECORD_RENAME,
      ]),
    );
    expect(plan.operations.filter((name) => name === RECORD_RENAME)).toHaveLength(3);
  }, 60_000);

  it('after a crash at every file operation a fresh start loads a valid record, resumes each completed-or-pending effect once, and ends where an uninterrupted run ends', async () => {
    const reference = await setupHome();
    const referenceExecutions: Execution[] = [];
    await transition(reference, nodeFileLayer, referenceExecutions);
    const expectedRecord = await readRecord(reference);
    const expectedMemlog = await nodeFileLayer.readFile(
      getRepoPaths(reference, REPO, TICKET).memlog,
      'utf8',
    );
    expect(expectedRecord).toMatchObject({
      state: { stage: 'plan' },
      memlog_entries: 2,
      pending: [{ done: true }, { done: true }],
    });
    const probe: CrashPlan = { crashAt: Number.POSITIVE_INFINITY, when: 'after', operations: [] };
    await transition(await setupHome(), faultyLayer(probe), []);
    const operationCount = probe.operations.length;

    for (const when of ['before', 'after'] as const) {
      for (let crashAt = 1; crashAt <= operationCount; crashAt += 1) {
        const home = await setupHome();
        const crashed: CrashPlan = { crashAt, when, operations: [] };
        const crashedExecutions: Execution[] = [];
        await expect(
          transition(home, faultyLayer(crashed), crashedExecutions),
        ).rejects.toBeInstanceOf(SimulatedCrash);
        const point = `${when} ${crashed.operations[crashAt - 1]}`;

        const afterCrash = await loadRecord(home, REPO, TICKET);
        expect(afterCrash.ok, `valid record after crash ${point}`).toBe(true);
        const alreadyDone = afterCrash.ok ? doneKeys(afterCrash.data) : [];

        const freshExecutions: Execution[] = [];
        await journalFor(home, nodeFileLayer, freshExecutions).resumePending(TICKET);
        const durable = (await readRecord(home)).state.stage === 'plan';
        if (!durable) await transition(home, nodeFileLayer, freshExecutions);

        const final = await readRecord(home);
        expect(final, `final record after crash ${point}`).toEqual(expectedRecord);
        expect(
          await nodeFileLayer.readFile(getRepoPaths(home, REPO, TICKET).memlog, 'utf8'),
          `final Memlog after crash ${point}`,
        ).toBe(expectedMemlog);
        for (const key of alreadyDone) {
          expect(
            freshExecutions.map((execution) => execution.key),
            `effect ${key} is not re-run after its done mark is durable (${point})`,
          ).not.toContain(key);
        }
        const everyKey = [...crashedExecutions, ...freshExecutions].map((run) => run.key);
        expect(new Set(everyKey), `every effect runs at least once (${point})`).toEqual(
          new Set(['E-1', 'E-2']),
        );
      }
    }
  }, 120_000);

  it('leaves no blob when the blob write is killed before its first byte, and a later putBlob succeeds', async () => {
    const home = await setupHome();
    const bytes = Buffer.from('approved spec bytes');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const crashed: CrashPlan = { crashAt: 1, when: 'before', operations: [] };

    await expect(
      putBlob(home, REPO, TICKET, bytes, { fileLayer: faultyLayer(crashed) }),
    ).rejects.toBeInstanceOf(SimulatedCrash);

    expect(await putBlob(home, REPO, TICKET, bytes)).toBe(hash);
    expect(await getBlob(home, REPO, TICKET, hash)).toEqual(bytes);
  });

  it('never leaves partial bytes under the blob hash when the write is killed halfway, and a later putBlob succeeds', async () => {
    const home = await setupHome();
    const bytes = Buffer.from('approved spec bytes, long enough to be cut in half');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const halfWriter: FileLayer = {
      ...nodeFileLayer,
      writeBytes: async (path, contents) => {
        await nodeFileLayer.writeBytes(path, contents.subarray(0, Math.floor(contents.length / 2)));
        throw new SimulatedCrash(`after writeBytes ${label(path)}`);
      },
    };

    await expect(
      putBlob(home, REPO, TICKET, bytes, { fileLayer: halfWriter }),
    ).rejects.toBeInstanceOf(SimulatedCrash);

    await expect(stat(getRepoPaths(home, REPO, TICKET).blob(hash))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await putBlob(home, REPO, TICKET, bytes)).toBe(hash);
    expect(await getBlob(home, REPO, TICKET, hash)).toEqual(bytes);
  });

  it('leaves no blob under its hash when the blob rename is killed, and a later putBlob succeeds', async () => {
    const home = await setupHome();
    const bytes = Buffer.from('approved spec bytes for the rename crash');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const renameKiller: FileLayer = {
      ...nodeFileLayer,
      rename: async (source) => {
        throw new SimulatedCrash(`before rename ${label(source)}`);
      },
    };

    await expect(
      putBlob(home, REPO, TICKET, bytes, { fileLayer: renameKiller }),
    ).rejects.toBeInstanceOf(SimulatedCrash);

    await expect(stat(getRepoPaths(home, REPO, TICKET).blob(hash))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await putBlob(home, REPO, TICKET, bytes)).toBe(hash);
    expect(await getBlob(home, REPO, TICKET, hash)).toEqual(bytes);
  });
});
