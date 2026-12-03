import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerRecord } from '../../src/engine/schemas.js';
import { claimBoot, createBootId, isStaleRun, previousBootRuns } from '../../src/store/boot.js';
import { commitRecord, loadRecord } from '../../src/store/record.js';
import { makeRecord } from './record-fixtures.js';

const directories: string[] = [];

async function createHome(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'agentflow-boot-test-'));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('server boot identity', () => {
  it('creates the boot id from the injected id source', () => {
    expect(createBootId(() => 'boot-next')).toBe('boot-next');
  });

  it('creates a different boot id on each server start when no id source is injected', () => {
    expect(createBootId()).not.toBe(createBootId());
  });

  it('refuses an empty boot id instead of starting with one', () => {
    expect(() => createBootId(() => '   ')).toThrow('Server boot id must not be empty.');
  });

  it('stamps a record with the new boot id and keeps its State and pending journal', () => {
    const record: ServerRecord = {
      ...makeRecord({ boot_id: 'boot-before' }),
      state: { stage: 'plan', waits: [], runs: {} },
      pending: [{ kind: 'push', key: 'E-1', done: false }],
    };

    const claimed = claimBoot(record, 'boot-next');

    expect(claimed).toEqual({ ...record, boot_id: 'boot-next' });
  });

  it('returns the same record when it already carries this boot id', () => {
    const record = makeRecord({ boot_id: 'boot-now' });

    expect(claimBoot(record, 'boot-now')).toBe(record);
  });

  it('makes a Run issued before a restart stale once the new boot claims the record', async () => {
    const home = await createHome();
    await commitRecord(home, 'repo-a', 'FAKE-1', makeRecord({ boot_id: 'boot-first' }));
    const run = { boot_id: 'boot-first' };
    const stored = await loadRecord(home, 'repo-a', 'FAKE-1');
    if (!stored.ok) throw new Error(stored.error.message);
    const committed = await commitRecord(
      home,
      'repo-a',
      'FAKE-1',
      claimBoot(stored.data, 'boot-second'),
    );
    if (!committed.ok) throw new Error(committed.error.message);

    expect(isStaleRun(committed.data, run)).toBe(true);
    expect(isStaleRun(committed.data, { boot_id: 'boot-second' })).toBe(false);
  });

  it('marks a Run from an older boot as stale and a current-boot Run as active', () => {
    const record = makeRecord({ boot_id: 'boot-before' });

    expect(isStaleRun(record, { boot_id: 'boot-before' })).toBe(false);
    expect(isStaleRun(record, { boot_id: 'boot-old' })).toBe(true);
  });

  it('lists only the Runs an earlier boot issued, judged by each Run own boot identity', () => {
    const record = makeRecord({
      boot_id: 'boot-now',
      state: {
        stage: 'implement:green',
        waits: [],
        runs: {
          'R-old': {
            id: 'R-old',
            stage: 'implement:green',
            persona: 'implementer',
            boot_id: 'boot-before',
          },
          'R-new': {
            id: 'R-new',
            stage: 'implement:green',
            persona: 'implementer',
            boot_id: 'boot-now',
          },
        },
      },
    });

    expect(previousBootRuns(record).map((run) => run.id)).toEqual(['R-old']);
  });
});
