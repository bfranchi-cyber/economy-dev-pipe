import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import type { ServerRecord } from '../../src/engine/schemas.js';
import { commitRecord, loadRecord, normalizeLegacyRecord } from '../../src/store/record.js';
import { getRepoPaths } from '../../src/workspace/paths.js';
import { nodeFileLayer, type FileLayer } from '../../src/store/file-layer.js';
import { putBlob } from '../../src/store/blobs.js';
import { withTicketMutex } from '../../src/store/mutex.js';
import { makeRecord } from './record-fixtures.js';

const homeDirectories: string[] = [];

async function createHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'agentflow-record-test-'));
  homeDirectories.push(home);
  return home;
}

afterEach(async () => {
  await Promise.all(
    homeDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('record store', () => {
  it('atomically commits a validated record.yml and reloads the committed value', async () => {
    const home = await createHome();
    const record = makeRecord();

    const committed = await commitRecord(home, 'repo-a', 'FAKE-1', record);
    const loaded = await loadRecord(home, 'repo-a', 'FAKE-1');

    expect(getRepoPaths(home, 'repo-a', 'FAKE-1').ticketDirectory).toBe(
      join(home, 'repo-a', 'FAKE-1'),
    );
    expect(committed).toEqual({ ok: true, data: record });
    expect(loaded).toEqual({ ok: true, data: record });
  });

  it('retries a transient EPERM rename failure before committing', async () => {
    const home = await createHome();
    let renameAttempts = 0;
    const fileLayer: FileLayer = {
      ...nodeFileLayer,
      rename: async (source, destination) => {
        renameAttempts += 1;
        if (renameAttempts === 1) {
          throw Object.assign(new Error('file is temporarily busy'), { code: 'EPERM' });
        }
        return nodeFileLayer.rename(source, destination);
      },
    };

    const result = await commitRecord(home, 'repo-a', 'FAKE-1', makeRecord(), { fileLayer });

    expect(renameAttempts).toBe(2);
    expect(result.ok).toBe(true);
  });

  it('returns E_RECORD_CORRUPT naming record.yml for an unparsable record', async () => {
    const home = await createHome();
    const directory = getRepoPaths(home, 'repo-a', 'FAKE-1').ticketDirectory;
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'record.yml'), 'state: [\n', 'utf8');

    const result = await loadRecord(home, 'repo-a', 'FAKE-1');

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'E_RECORD_CORRUPT', message: expect.stringContaining('record.yml') },
    });
  });

  it('returns E_RECORD_CORRUPT naming record.yml for schema-invalid YAML', async () => {
    const home = await createHome();
    const directory = getRepoPaths(home, 'repo-a', 'FAKE-1').ticketDirectory;
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'record.yml'), "state:\n  stage: spec\nboot_id: ''\n", 'utf8');

    const result = await loadRecord(home, 'repo-a', 'FAKE-1');

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'E_RECORD_CORRUPT', message: expect.stringContaining('record.yml') },
    });
  });

  it('refuses a record that references a missing blob and names record.yml', async () => {
    const home = await createHome();
    await commitRecord(
      home,
      'repo-a',
      'FAKE-1',
      makeRecord({ approved_versions: { spec: 'c'.repeat(64) } }),
    );

    const result = await loadRecord(home, 'repo-a', 'FAKE-1');

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'E_RECORD_CORRUPT', message: expect.stringContaining('record.yml') },
    });
  });

  it('refuses a record whose blob content was tampered with, naming record.yml', async () => {
    const home = await createHome();
    const hash = await putBlob(home, 'repo-a', 'FAKE-1', Buffer.from('approved spec'));
    await commitRecord(home, 'repo-a', 'FAKE-1', makeRecord({ approved_versions: { spec: hash } }));
    await writeFile(getRepoPaths(home, 'repo-a', 'FAKE-1').blob(hash), 'tampered', 'utf8');

    const result = await loadRecord(home, 'repo-a', 'FAKE-1');

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'E_RECORD_CORRUPT', message: expect.stringContaining('record.yml') },
    });
  });

  it('rethrows a blob read failure that is not corruption instead of calling the record corrupt', async () => {
    const home = await createHome();
    const hash = await putBlob(home, 'repo-a', 'FAKE-1', Buffer.from('approved spec'));
    await commitRecord(home, 'repo-a', 'FAKE-1', makeRecord({ approved_versions: { spec: hash } }));
    const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    const unreadableBlobs: FileLayer = {
      ...nodeFileLayer,
      readBytes: async () => {
        throw denied;
      },
    };

    await expect(loadRecord(home, 'repo-a', 'FAKE-1', unreadableBlobs)).rejects.toBe(denied);
  });

  it('allows record commit after writing the Approved Version blob first', async () => {
    const home = await createHome();
    const hash = await putBlob(home, 'repo-a', 'FAKE-1', Buffer.from('approved spec'));
    const record = makeRecord({ approved_versions: { spec: hash } });

    expect(await commitRecord(home, 'repo-a', 'FAKE-1', record)).toEqual({
      ok: true,
      data: record,
    });
  });

  it('refuses to commit a record that fails schema validation without replacing the prior record', async () => {
    const home = await createHome();
    const valid = makeRecord();
    await commitRecord(home, 'repo-a', 'FAKE-1', valid);

    const invalid = makeRecord({ boot_id: '' });
    const result = await commitRecord(home, 'repo-a', 'FAKE-1', invalid);
    const contents = await readFile(
      join(getRepoPaths(home, 'repo-a', 'FAKE-1').ticketDirectory, 'record.yml'),
      'utf8',
    );

    expect(result).toMatchObject({ ok: false, error: { code: 'E_RECORD_CORRUPT' } });
    expect(contents).toContain('boot_id: boot-1');
  });

  it('serializes concurrent read-modify-write operations for one Ticket', async () => {
    const home = await createHome();
    const initial = makeRecord({ state: { stage: 'spec', waits: [], runs: {} } });
    await commitRecord(home, 'repo-a', 'FAKE-1', initial);
    let releaseFirst: (() => void) | undefined;
    const firstMayFinish = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstEntered = false;
    let secondEntered = false;

    const update = (isFirst: boolean) =>
      withTicketMutex('repo-a/FAKE-1', async () => {
        if (isFirst) firstEntered = true;
        else secondEntered = true;
        const loaded = await loadRecord(home, 'repo-a', 'FAKE-1');
        if (!loaded.ok) throw new Error(loaded.error.message);
        if (isFirst) await firstMayFinish;
        const next = { ...loaded.data, memlog_entries: loaded.data.memlog_entries + 1 };
        await commitRecord(home, 'repo-a', 'FAKE-1', next);
      });

    const first = update(true);
    while (!firstEntered) await Promise.resolve();
    const second = update(false);
    await Promise.resolve();
    expect(secondEntered).toBe(false);
    releaseFirst?.();
    await Promise.all([first, second]);

    const finalRecord = await loadRecord(home, 'repo-a', 'FAKE-1');
    expect(secondEntered).toBe(true);
    expect(finalRecord).toMatchObject({ ok: true, data: { memlog_entries: 2 } });
  });
});

const legacyRun = {
  id: 'R-1',
  stage: 'implement:green',
  persona: 'implementer',
  started_at: '2026-11-19T00:00:00.000Z',
};

function legacyRecord(state: Record<string, unknown>): Record<string, unknown> {
  return { ...makeRecord(), state: { stage: 'implement:green', waits: [], ...state } };
}

async function writeRawRecord(home: string, raw: unknown): Promise<void> {
  const directory = getRepoPaths(home, 'repo-a', 'FAKE-1').ticketDirectory;
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'record.yml'), stringify(raw), 'utf8');
}

describe('legacy state.run migration at the load boundary', () => {
  it('moves a legacy state.run into state.runs, keeps every other field, and stamps the owning record boot on it', () => {
    const raw = { ...legacyRecord({ run: legacyRun }), memlog_entries: 3 };

    expect(normalizeLegacyRecord(raw)).toEqual({
      ...raw,
      state: {
        stage: 'implement:green',
        waits: [],
        runs: { 'R-1': { ...legacyRun, boot_id: 'boot-1' } },
      },
    });
  });

  it('keeps the boot identity a legacy Run already carries instead of the record boot', () => {
    const migrated = normalizeLegacyRecord(
      legacyRecord({ run: { ...legacyRun, boot_id: 'boot-old' } }),
    );

    expect(migrated).toMatchObject({
      state: { runs: { 'R-1': { boot_id: 'boot-old' } } },
    });
  });

  it('loads a legacy record file as state.runs and commits it back with no state.run field', async () => {
    const home = await createHome();
    await writeRawRecord(home, legacyRecord({ run: legacyRun }));

    const loaded = await loadRecord(home, 'repo-a', 'FAKE-1');
    if (!loaded.ok) throw new Error(loaded.error.message);
    expect(loaded.data.state.runs).toEqual({ 'R-1': { ...legacyRun, boot_id: 'boot-1' } });
    const committed = await commitRecord(home, 'repo-a', 'FAKE-1', loaded.data);
    const contents = await readFile(
      join(getRepoPaths(home, 'repo-a', 'FAKE-1').ticketDirectory, 'record.yml'),
      'utf8',
    );

    expect(committed.ok).toBe(true);
    expect(contents).toContain('runs:');
    expect(contents).not.toMatch(/^ {2}run:/m);
  });

  it('refuses a record that carries both state.run and state.runs with E_RECORD_CORRUPT', async () => {
    const home = await createHome();
    await writeRawRecord(
      home,
      legacyRecord({ run: legacyRun, runs: { 'R-1': { ...legacyRun, boot_id: 'boot-1' } } }),
    );

    expect(await loadRecord(home, 'repo-a', 'FAKE-1')).toMatchObject({
      ok: false,
      error: { code: 'E_RECORD_CORRUPT', message: expect.stringContaining('record.yml') },
    });
  });

  it.each([
    ['a bare string', 'R-1'],
    ['a Run without an id', { stage: 'implement:green', persona: 'implementer' }],
  ])('refuses a legacy state.run that is %s with E_RECORD_CORRUPT', async (_label, malformed) => {
    const home = await createHome();
    await writeRawRecord(home, legacyRecord({ run: malformed }));

    expect(await loadRecord(home, 'repo-a', 'FAKE-1')).toMatchObject({
      ok: false,
      error: { code: 'E_RECORD_CORRUPT' },
    });
  });

  it('refuses a legacy discard or restore journal row without its payload', async () => {
    const home = await createHome();
    await writeRawRecord(home, {
      ...makeRecord(),
      pending: [{ kind: 'discard_ref', key: 'E-1', done: false }],
    });

    expect(await loadRecord(home, 'repo-a', 'FAKE-1')).toMatchObject({
      ok: false,
      error: { code: 'E_RECORD_CORRUPT' },
    });
  });

  it('refuses to commit a state that still carries state.run, so every new write uses state.runs', async () => {
    const home = await createHome();
    const stale = {
      ...makeRecord(),
      state: { stage: 'implement:green', waits: [], run: legacyRun },
    } as unknown as ServerRecord;

    expect(await commitRecord(home, 'repo-a', 'FAKE-1', stale)).toMatchObject({
      ok: false,
      error: { code: 'E_RECORD_CORRUPT' },
    });
    await expect(
      readFile(join(getRepoPaths(home, 'repo-a', 'FAKE-1').ticketDirectory, 'record.yml'), 'utf8'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
