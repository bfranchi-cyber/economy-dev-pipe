import { mkdtemp, readFile, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireRepoLock, type LockClock } from '../../src/store/lock.js';

class FakeClock implements LockClock {
  private currentTime = Date.now();
  private readonly timers = new Set<() => void | Promise<void>>();
  failMtimeWrites = false;

  now(): number {
    return this.currentTime;
  }

  setInterval(
    callback: () => void | Promise<void>,
    milliseconds: number,
  ): ReturnType<typeof setInterval> {
    expect(milliseconds).toBe(30_000);
    this.timers.add(callback);
    return callback as unknown as ReturnType<typeof setInterval>;
  }

  clearInterval(timer: ReturnType<typeof setInterval>): void {
    this.timers.delete(timer as unknown as () => void | Promise<void>);
  }

  async sleep(milliseconds: number): Promise<void> {
    await this.advance(milliseconds);
  }

  async setMtime(path: string, milliseconds: number): Promise<void> {
    if (this.failMtimeWrites) throw new Error('simulated heartbeat storage failure');
    const timestamp = new Date(milliseconds);
    await utimes(path, timestamp, timestamp);
  }

  /** Moves the fake clock forward and fires every live heartbeat timer, as a real interval would. */
  async advance(milliseconds: number): Promise<void> {
    this.currentTime += milliseconds;
    await Promise.all([...this.timers].map((callback) => callback()));
  }
}

const directories: string[] = [];

async function createLockPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'agentflow-lock-test-'));
  directories.push(directory);
  return join(directory, 'lock');
}

/** Writes a lock file as a holder left it, with its mtime set to the given time. */
async function writeLockAt(lockPath: string, mtime: number, pid: number): Promise<void> {
  await writeFile(lockPath, `pid: ${pid}\n`, 'utf8');
  await utimes(lockPath, new Date(mtime), new Date(mtime));
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('repo lock acquisition', () => {
  it('creates the lock exclusively, records the holder pid, and reports a fresh holder', async () => {
    const lockPath = await createLockPath();
    const clock = new FakeClock();
    const lock = await acquireRepoLock(lockPath, { clock });

    try {
      expect(await readFile(lockPath, 'utf8')).toContain(`pid: ${process.pid}`);
      await expect(acquireRepoLock(lockPath, { clock, startupWaitMs: 0 })).rejects.toMatchObject({
        code: 'E_LOCK_HELD',
        holderPid: process.pid,
      });
    } finally {
      await lock.release();
    }
  });

  it('replaces a lock whose mtime is more than 90 seconds old', async () => {
    const lockPath = await createLockPath();
    const clock = new FakeClock();
    await writeLockAt(lockPath, clock.now() - 90_001, 12345);

    const lock = await acquireRepoLock(lockPath, { clock, startupWaitMs: 0 });

    try {
      expect(await readFile(lockPath, 'utf8')).toContain(`pid: ${process.pid}`);
    } finally {
      await lock.release();
    }
  });

  it('keeps a lock that is exactly 90 seconds old', async () => {
    const lockPath = await createLockPath();
    const clock = new FakeClock();
    await writeLockAt(lockPath, clock.now() - 90_000, 12345);

    await expect(acquireRepoLock(lockPath, { clock, startupWaitMs: 0 })).rejects.toMatchObject({
      code: 'E_LOCK_HELD',
      holderPid: 12345,
    });
  });

  it('retries a fresh lock for at most ten seconds at startup', async () => {
    const lockPath = await createLockPath();
    const clock = new FakeClock();
    const startTime = clock.now();
    await writeLockAt(lockPath, clock.now(), 12345);

    await expect(
      acquireRepoLock(lockPath, { clock, retryIntervalMs: 2_000 }),
    ).rejects.toMatchObject({ code: 'E_LOCK_HELD' });
    expect(clock.now()).toBe(startTime + 10_000);
  });
});

describe('repo lock heartbeat', () => {
  it('touches the lock to the injected clock time on every 30 second beat', async () => {
    const lockPath = await createLockPath();
    const clock = new FakeClock();
    const lock = await acquireRepoLock(lockPath, { clock });

    try {
      await writeLockAt(lockPath, clock.now() - 20_000, process.pid);
      await clock.advance(30_000);

      expect(Math.abs((await stat(lockPath)).mtimeMs - clock.now())).toBeLessThan(1);
    } finally {
      await lock.release();
    }
  });

  it('keeps a held lock fresh for longer than 90 seconds', async () => {
    const lockPath = await createLockPath();
    const clock = new FakeClock();
    const lock = await acquireRepoLock(lockPath, { clock });

    try {
      for (let beat = 0; beat < 4; beat += 1) await clock.advance(30_000);

      await expect(acquireRepoLock(lockPath, { clock, startupWaitMs: 0 })).rejects.toMatchObject({
        code: 'E_LOCK_HELD',
        holderPid: process.pid,
      });
    } finally {
      await lock.release();
    }
  });

  it('surfaces heartbeat failures other than a missing lock file', async () => {
    const lockPath = await createLockPath();
    const clock = new FakeClock();
    const lock = await acquireRepoLock(lockPath, { clock });
    clock.failMtimeWrites = true;

    try {
      await expect(clock.advance(30_000)).rejects.toThrow('simulated heartbeat storage failure');
    } finally {
      clock.failMtimeWrites = false;
      await lock.release();
    }
  });

  it('hands a heartbeat failure to the error handler instead of rejecting, and keeps beating', async () => {
    const lockPath = await createLockPath();
    const clock = new FakeClock();
    const failures: unknown[] = [];
    const lock = await acquireRepoLock(lockPath, {
      clock,
      onHeartbeatError: (error) => failures.push(error),
    });

    try {
      clock.failMtimeWrites = true;
      await expect(clock.advance(30_000)).resolves.toBeUndefined();
      expect(failures).toHaveLength(1);
      expect(failures[0]).toEqual(new Error('simulated heartbeat storage failure'));

      clock.failMtimeWrites = false;
      await writeLockAt(lockPath, clock.now() - 20_000, process.pid);
      await clock.advance(30_000);
      expect(Math.abs((await stat(lockPath)).mtimeMs - clock.now())).toBeLessThan(1);
      expect(failures).toHaveLength(1);
    } finally {
      clock.failMtimeWrites = false;
      await lock.release();
    }
  });

  it('does not call the error handler when the lock file was removed by someone else', async () => {
    const lockPath = await createLockPath();
    const clock = new FakeClock();
    const failures: unknown[] = [];
    const lock = await acquireRepoLock(lockPath, {
      clock,
      onHeartbeatError: (error) => failures.push(error),
    });

    try {
      await unlink(lockPath);
      await clock.advance(30_000);

      expect(failures).toEqual([]);
    } finally {
      await lock.release();
    }
  });

  it('ignores a heartbeat when the lock file was removed by someone else', async () => {
    const lockPath = await createLockPath();
    const clock = new FakeClock();
    const lock = await acquireRepoLock(lockPath, { clock });

    try {
      await unlink(lockPath);

      await expect(clock.advance(30_000)).resolves.toBeUndefined();
    } finally {
      await lock.release();
    }
  });
});

describe('repo lock release', () => {
  it('releases quietly when the lock file has already gone', async () => {
    const lockPath = await createLockPath();
    const lock = await acquireRepoLock(lockPath, { clock: new FakeClock() });
    await unlink(lockPath);

    await expect(lock.release()).resolves.toBeUndefined();
  });

  it('leaves a lock alone when a newer holder took it over after this one went stale', async () => {
    const lockPath = await createLockPath();
    const lock = await acquireRepoLock(lockPath, { clock: new FakeClock() });
    await writeFile(lockPath, 'pid: 999\ntoken: newer-holder\n', 'utf8');

    await lock.release();

    expect(await readFile(lockPath, 'utf8')).toBe('pid: 999\ntoken: newer-holder\n');
  });
});

describe('repo lock after a crashed holder', () => {
  it('fails a start within 90 seconds of the crash and succeeds afterwards', async () => {
    const lockPath = await createLockPath();
    const clock = new FakeClock();
    // The holder crashed at this instant: its lock is left behind and nothing heartbeats it.
    await writeLockAt(lockPath, clock.now(), 4242);

    await clock.advance(89_000);
    await expect(acquireRepoLock(lockPath, { clock, startupWaitMs: 0 })).rejects.toMatchObject({
      code: 'E_LOCK_HELD',
      holderPid: 4242,
    });

    await clock.advance(2_000);
    const lock = await acquireRepoLock(lockPath, { clock, startupWaitMs: 0 });
    await lock.release();
  });
});
