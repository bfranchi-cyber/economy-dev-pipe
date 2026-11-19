import { randomUUID } from 'node:crypto';
import type { ServerRecord } from '../engine/schemas.js';

/**
 * The one place a server boot id is created. `mcp-server` calls it once at startup; every
 * Ticket record it touches is then stamped with that id.
 */
export function createBootId(makeId: () => string = randomUUID): string {
  const bootId = makeId();
  if (!bootId.trim()) throw new Error('Server boot id must not be empty.');
  return bootId;
}

/**
 * Stamps a record with this server's boot id, keeping its State, journal and counters. A record
 * that already carries the id is returned unchanged, so callers can detect a real change.
 */
export function claimBoot(record: ServerRecord, bootId: string): ServerRecord {
  return record.boot_id === bootId ? record : { ...record, boot_id: bootId };
}

/** A Run is stale when it was issued under a different server boot than the record's. */
export function isStaleRun(record: ServerRecord, run: { boot_id: string }): boolean {
  return run.boot_id !== record.boot_id;
}
