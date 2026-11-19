import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, stat, unlink, utimes } from 'node:fs/promises';
import { dirname } from 'node:path';
import { errorCode, isMissingFile } from './fs-error.js';

export interface LockClock {
  now(): number;
  setInterval(
    callback: () => void | Promise<void>,
    milliseconds: number,
  ): ReturnType<typeof setInterval>;
  clearInterval(timer: ReturnType<typeof setInterval>): void;
  sleep(milliseconds: number): Promise<void>;
  setMtime(path: string, milliseconds: number): Promise<void>;
}

export interface LockOptions {
  clock?: LockClock;
  retryIntervalMs?: number;
  startupWaitMs?: number;
  /** Receives a heartbeat failure other than a missing lock file. Without it the failure propagates to the clock's timer. */
  onHeartbeatError?(error: unknown): void;
}

export interface RepoLock {
  release(): Promise<void>;
}

export class LockHeldError extends Error {
  readonly code = 'E_LOCK_HELD';

  constructor(
    readonly holderPid: number | undefined,
    lockPath: string,
  ) {
    const holder = holderPid === undefined ? 'unknown process' : `process ${holderPid}`;
    super(`Repository lock at ${lockPath} is held by ${holder}.`);
    this.name = 'LockHeldError';
  }
}

const systemClock: LockClock = {
  now: () => Date.now(),
  setInterval: (callback, milliseconds) => setInterval(() => void callback(), milliseconds),
  clearInterval: (timer) => clearInterval(timer),
  sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  setMtime: async (path, milliseconds) => {
    const timestamp = new Date(milliseconds);
    await utimes(path, timestamp, timestamp);
  },
};

const STALE_LOCK_AFTER_MS = 90_000;
const WAIT_INTERVAL_MS = 100;
const HEARTBEAT_INTERVAL_MS = 30_000;
const STARTUP_WAIT_MS = 10_000;

/** Reads the holder pid from lock contents, if the lock names one. */
export function parseHolderPid(contents: string): number | undefined {
  const match = /^pid:\s*(\d+)\s*$/m.exec(contents);
  return match ? Number(match[1]) : undefined;
}

/** A lock is stale when its mtime is more than 90 seconds old, regardless of pid. */
export function isLockStale(mtimeMs: number, now: number): boolean {
  return now - mtimeMs > STALE_LOCK_AFTER_MS;
}

/** Removes a file; returns false when it was already gone. */
export async function unlinkIfPresent(path: string): Promise<boolean> {
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

/** Reads lock contents; undefined when the lock file is already gone. */
export async function readLockIfPresent(lockPath: string): Promise<string | undefined> {
  try {
    return await readFile(lockPath, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }
}

async function readHolderPid(lockPath: string): Promise<number | undefined> {
  const contents = await readLockIfPresent(lockPath);
  return contents === undefined ? undefined : parseHolderPid(contents);
}

async function removeIfStale(lockPath: string, now: number): Promise<boolean> {
  try {
    const details = await stat(lockPath);
    if (!isLockStale(details.mtimeMs, now)) return false;
    await unlinkIfPresent(lockPath);
    return true;
  } catch (error) {
    if (isMissingFile(error)) return true;
    throw error;
  }
}

async function createLock(lockPath: string, contents: string): Promise<boolean> {
  await mkdir(dirname(lockPath), { recursive: true });
  try {
    const handle = await open(lockPath, 'wx');
    try {
      await handle.writeFile(contents, 'utf8');
    } finally {
      await handle.close();
    }
    return true;
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return false;
    throw error;
  }
}

/** Takes the repo lock, waiting up to startupWaitMs for a fresh holder to go away, and heartbeats it. */
export async function acquireRepoLock(
  lockPath: string,
  options: LockOptions = {},
): Promise<RepoLock> {
  const clock = options.clock ?? systemClock;
  const retryIntervalMs = options.retryIntervalMs ?? WAIT_INTERVAL_MS;
  const startupWaitMs = options.startupWaitMs ?? STARTUP_WAIT_MS;
  const deadline = clock.now() + startupWaitMs;
  // The token tells this holder's lock apart from one a newer holder writes after a takeover.
  const contents = `pid: ${process.pid}\ntoken: ${randomUUID()}\n`;

  for (;;) {
    if (await createLock(lockPath, contents)) break;
    if (await removeIfStale(lockPath, clock.now())) continue;
    if (clock.now() >= deadline) throw new LockHeldError(await readHolderPid(lockPath), lockPath);
    await clock.sleep(Math.min(retryIntervalMs, deadline - clock.now()));
  }

  const heartbeat = clock.setInterval(async () => {
    try {
      await clock.setMtime(lockPath, clock.now());
    } catch (error) {
      if (isMissingFile(error)) return;
      if (!options.onHeartbeatError) throw error;
      options.onHeartbeatError(error);
    }
  }, HEARTBEAT_INTERVAL_MS);
  let released = false;
  return {
    async release(): Promise<void> {
      if (released) return;
      released = true;
      clock.clearInterval(heartbeat);
      await removeLockIfHeld(lockPath, contents);
    },
  };
}

/** Removes the lock only while it still holds this holder's contents; a newer holder's lock stays. */
async function removeLockIfHeld(lockPath: string, contents: string): Promise<void> {
  if ((await readLockIfPresent(lockPath)) !== contents) return;
  await unlinkIfPresent(lockPath);
}
