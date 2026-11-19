import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LockHeldError } from '../../src/store/lock.js';
import { unlockRepo } from '../../src/store/unlock.js';

const NOW = 1_800_000_000_000;
const directories: string[] = [];

async function createLockPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'agentflow-unlock-test-'));
  directories.push(directory);
  return join(directory, 'lock');
}

async function writeLockAt(lockPath: string, mtime: number, contents: string): Promise<void> {
  await writeFile(lockPath, contents, 'utf8');
  await utimes(lockPath, new Date(mtime), new Date(mtime));
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('unlock repository', () => {
  it('removes a stale lock and returns its former holder', async () => {
    const lockPath = await createLockPath();
    await writeLockAt(lockPath, NOW - 91_000, 'pid: 12345\n');

    await expect(unlockRepo(lockPath, NOW)).resolves.toEqual({ removed: true, holderPid: 12345 });
    await expect(stat(lockPath)).rejects.toThrow();
  });

  it('refuses to remove a fresh lock with E_LOCK_HELD naming the holder', async () => {
    const lockPath = await createLockPath();
    await writeLockAt(lockPath, NOW - 1_000, 'pid: 12345\n');

    const failure = unlockRepo(lockPath, NOW);

    await expect(failure).rejects.toBeInstanceOf(LockHeldError);
    await expect(failure).rejects.toMatchObject({
      code: 'E_LOCK_HELD',
      holderPid: 12345,
      message: expect.stringContaining('process 12345'),
    });
    expect(await readFile(lockPath, 'utf8')).toContain('12345');
  });

  it('treats a lock exactly 90 seconds old as fresh', async () => {
    const lockPath = await createLockPath();
    await writeLockAt(lockPath, NOW - 90_000, 'pid: 12345\n');

    await expect(unlockRepo(lockPath, NOW)).rejects.toMatchObject({ code: 'E_LOCK_HELD' });
  });

  it('removes a stale lock with no pid line and reports no holder', async () => {
    const lockPath = await createLockPath();
    await writeLockAt(lockPath, NOW - 91_000, 'garbage\n');

    await expect(unlockRepo(lockPath, NOW)).resolves.toEqual({ removed: true });
  });

  it('reports an absent lock as not removed', async () => {
    const lockPath = await createLockPath();

    await expect(unlockRepo(lockPath, NOW)).resolves.toEqual({ removed: false });
  });
});
