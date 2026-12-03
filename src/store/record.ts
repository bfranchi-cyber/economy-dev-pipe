import { randomUUID } from 'node:crypto';
import { parse, stringify } from 'yaml';
import { RecordSchema, type ErrorCode, type ServerRecord } from '../engine/schemas.js';
import { getRepoPaths } from '../workspace/paths.js';
import { getBlob } from './blobs.js';
import { nodeFileLayer, type FileLayer } from './file-layer.js';
import { errorCode, isMissingFile } from './fs-error.js';

export type StoreResult<T> =
  { ok: true; data: T } | { ok: false; error: { code: ErrorCode; message: string } };

export interface CommitRecordOptions {
  fileLayer?: FileLayer;
  retryDelayMs?: number;
  retryLimit?: number;
}

export interface RecordStoreOptions extends CommitRecordOptions {
  home: string;
  repoId: string;
}

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY']);
const DEFAULT_RENAME_RETRIES = 5;
const DEFAULT_RENAME_RETRY_DELAY_MS = 10;
const MISSING_RECORD_MESSAGE = 'Record does not exist';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function storeError<T>(code: ErrorCode, message: string): StoreResult<T> {
  return { ok: false, error: { code, message } };
}

/** True for the store error that a Ticket without a record yet produces on load. */
export function isMissingRecord(error: { message: string }): boolean {
  return error.message.startsWith(MISSING_RECORD_MESSAGE);
}

export async function loadRecord(
  home: string,
  repoId: string,
  ticketKey: string,
  fileLayer: FileLayer = nodeFileLayer,
): Promise<StoreResult<ServerRecord>> {
  const path = getRepoPaths(home, repoId, ticketKey).record;
  let contents: string;
  try {
    contents = await fileLayer.readFile(path, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) {
      return storeError('E_RECORD_CORRUPT', `${MISSING_RECORD_MESSAGE} at ${path}.`);
    }
    throw error;
  }

  let record: ServerRecord;
  try {
    record = RecordSchema.parse(normalizeLegacyRecord(parse(contents)));
  } catch (error) {
    return corruptRecord(path, error);
  }
  for (const hash of Object.values(record.approved_versions)) {
    try {
      await getBlob(home, repoId, ticketKey, hash, { fileLayer });
    } catch (error) {
      if (errorCode(error) === 'E_RECORD_CORRUPT') return corruptRecord(path, error);
      throw error;
    }
  }
  return { ok: true, data: record };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Input-only compatibility at the load boundary: a legacy `state.run` moves into `state.runs` keyed
 * by its id. A legacy Run without boot identity takes the owning record's boot id. Ambiguous or
 * malformed representations throw, and the caller reports them as E_RECORD_CORRUPT. Nothing else in
 * the record changes, and new writes never carry `state.run`.
 */
export function normalizeLegacyRecord(raw: unknown): unknown {
  if (!isPlainObject(raw) || !isPlainObject(raw.state)) return raw;
  const { run: legacy, ...state } = raw.state;
  if (legacy === undefined) return raw;
  if ('runs' in state) {
    throw new Error('Record carries both state.run and state.runs; only state.runs is allowed.');
  }
  if (!isPlainObject(legacy) || typeof legacy.id !== 'string' || legacy.id.length === 0) {
    throw new Error('Legacy state.run is malformed: it must be a Run with a non-empty id.');
  }
  const run = legacy.boot_id === undefined ? { ...legacy, boot_id: raw.boot_id } : legacy;
  return { ...raw, state: { ...state, runs: { [legacy.id]: run } } };
}

function corruptRecord(path: string, error: unknown): StoreResult<never> {
  return storeError(
    'E_RECORD_CORRUPT',
    `Cannot validate record at ${path}: ${errorMessage(error)}`,
  );
}

async function renameWithRetry(
  fileLayer: FileLayer,
  source: string,
  destination: string,
  retryDelayMs: number,
  retryLimit: number,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fileLayer.rename(source, destination);
      return;
    } catch (error) {
      if (!RETRYABLE_RENAME_CODES.has(errorCode(error) ?? '') || attempt >= retryLimit) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}

export async function commitRecord(
  home: string,
  repoId: string,
  ticketKey: string,
  record: ServerRecord,
  options: CommitRecordOptions = {},
): Promise<StoreResult<ServerRecord>> {
  const validatedRecord = RecordSchema.safeParse(record);
  const paths = getRepoPaths(home, repoId, ticketKey);
  if (!validatedRecord.success) {
    return storeError(
      'E_RECORD_CORRUPT',
      `Cannot commit invalid record at ${paths.record}: ${validatedRecord.error.message}`,
    );
  }
  const fileLayer = options.fileLayer ?? nodeFileLayer;
  const temporary = paths.temporaryRecord(randomUUID());

  await fileLayer.mkdir(paths.ticketDirectory, { recursive: true });
  await fileLayer.writeFile(temporary, stringify(validatedRecord.data), 'utf8');
  try {
    await renameWithRetry(
      fileLayer,
      temporary,
      paths.record,
      options.retryDelayMs ?? DEFAULT_RENAME_RETRY_DELAY_MS,
      options.retryLimit ?? DEFAULT_RENAME_RETRIES,
    );
  } catch (error) {
    await fileLayer.rm(temporary, { force: true });
    throw error;
  }
  return loadRecord(home, repoId, ticketKey, fileLayer);
}

export function createRecordStore(options: RecordStoreOptions) {
  const fileLayer = options.fileLayer ?? nodeFileLayer;
  const commitOptions: CommitRecordOptions = {
    fileLayer,
    retryDelayMs: options.retryDelayMs,
    retryLimit: options.retryLimit,
  };
  return {
    load(ticketKey: string): Promise<StoreResult<ServerRecord>> {
      return loadRecord(options.home, options.repoId, ticketKey, fileLayer);
    },
    commit(ticketKey: string, record: ServerRecord): Promise<StoreResult<ServerRecord>> {
      return commitRecord(options.home, options.repoId, ticketKey, record, commitOptions);
    },
  };
}
