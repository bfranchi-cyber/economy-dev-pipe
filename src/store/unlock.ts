import { readFile, stat } from 'node:fs/promises';
import { isMissingFile } from './fs-error.js';
import { isLockStale, LockHeldError, parseHolderPid, unlinkIfPresent } from './lock.js';

export interface UnlockResult {
  removed: boolean;
  holderPid?: number;
}

/** Removes a stale repo lock and names its former holder; refuses a fresh lock with E_LOCK_HELD. */
export async function unlockRepo(
  lockPath: string,
  now: number = Date.now(),
): Promise<UnlockResult> {
  let mtimeMs: number;
  let contents: string;
  try {
    mtimeMs = (await stat(lockPath)).mtimeMs;
    contents = await readFile(lockPath, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return { removed: false };
    throw error;
  }

  const holderPid = parseHolderPid(contents);
  if (!isLockStale(mtimeMs, now)) throw new LockHeldError(holderPid, lockPath);

  const removed = await unlinkIfPresent(lockPath);
  return { removed, ...(removed && holderPid !== undefined ? { holderPid } : {}) };
}
