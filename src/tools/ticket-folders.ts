import { access, readdir, rename, rm } from 'node:fs/promises';
import { isMissingFile } from '../store/fs-error.js';
import {
  archivedTicketDirectory,
  getRepoPaths,
  repoFolder,
  ticketKeyOfFolder,
} from '../workspace/paths.js';

/**
 * The Ticket key of every folder in the repo folder, active or archived, sorted. A Ticket with any
 * folder has a record, so it is never listed as new (FR-2, FR-46).
 */
export async function listTicketKeys(home: string, repoId: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(repoFolder(home, repoId));
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }
  const keys = new Set<string>();
  for (const name of names) {
    const key = ticketKeyOfFolder(name);
    if (key !== undefined) keys.add(key);
  }
  return [...keys].toSorted();
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

/**
 * Renames a Ticket's whole folder to its archived name, keeping the old record and Memlog on disk.
 * A second archive in the same instant takes the next free `-<copy>` name.
 */
export async function archiveTicketFolder(
  home: string,
  repoId: string,
  key: string,
  timestamp: string,
): Promise<string> {
  let target = archivedTicketDirectory(home, repoId, key, timestamp);
  let copy = 1;
  while (await pathExists(target)) {
    copy += 1;
    target = archivedTicketDirectory(home, repoId, key, timestamp, copy);
  }
  await rename(getRepoPaths(home, repoId, key).ticketDirectory, target);
  return target;
}

/** Removes a Ticket's folder; used only to take back the minimal record of a rejected skip. */
export function removeTicketFolder(home: string, repoId: string, key: string): Promise<void> {
  return rm(getRepoPaths(home, repoId, key).ticketDirectory, { recursive: true, force: true });
}
