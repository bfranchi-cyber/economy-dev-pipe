import { z } from 'zod';
import {
  StateSchema,
  TicketKeySchema,
  type ErrorCode,
  type ServerRecord,
  type ToolEnvelope,
} from '../engine/schemas.js';
import type { GitResult } from '../git/git.js';
import { appendToolCall, reconcileMemlog } from '../store/append-log.js';
import { withTicketMutex } from '../store/mutex.js';
import { createRecordStore, isMissingRecord } from '../store/record.js';
import type { FileLayer } from '../store/file-layer.js';
import { getRepoPaths } from '../workspace/paths.js';
import { calculateConfigDigest } from '../workspace/config-digest.js';
import { loadConfig, type AgentflowConfig } from '../workspace/config.js';
import { fail } from './envelope.js';

/** The record's `snapshots` keys: the baseline, the last end, the acknowledged tree, and each Run's. */
export const BASELINE_SNAPSHOT = 'baseline';
export const LAST_END_SNAPSHOT = 'last_end';
/** The tree an unattributed-change Ask Human was raised for; the Ticket is not asked about it again. */
export const ACKNOWLEDGED_SNAPSHOT = 'acknowledged';

export function startSnapshotKey(runId: string): string {
  return `${runId}:start`;
}

export function endSnapshotKey(runId: string): string {
  return `${runId}:end`;
}

export class ToolFailure extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ToolFailure';
  }
}

export function errorResult(code: ErrorCode, message: string): ToolEnvelope<never> {
  return fail({ code, message });
}

export function failureEnvelope(error: unknown): ToolEnvelope<never> {
  if (error instanceof ToolFailure) return errorResult(error.code, error.message);
  return errorResult('E_RECORD_CORRUPT', error instanceof Error ? error.message : String(error));
}

/** True when a tool input names a Run id; only the Conductor may call the Conductor-only tools. */
export function hasRunId(input: unknown): boolean {
  return (
    typeof input === 'object' && input !== null && 'run_id' in input && input.run_id !== undefined
  );
}

/** A git failure as a ToolFailure, so the tool's envelope carries git's typed code and message. */
export function unwrapGit<T>(result: GitResult<T>): T {
  if (!result.ok) throw new ToolFailure(result.code, result.message);
  return result.value;
}

/** The loaded settings of a workspace; an invalid config is a ToolFailure naming the file and key. */
export async function loadSettings(root: string): Promise<AgentflowConfig> {
  const loaded = await loadConfig(root);
  if (!loaded.ok) throw new ToolFailure(loaded.error.code, loaded.error.message);
  return loaded.data;
}

/** The Ticket key a raw tool input names, when it has one. */
export function inputKey(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null || !('key' in input)) return undefined;
  return typeof input.key === 'string' ? input.key : undefined;
}

/**
 * Runs one tool body behind a check on the caller: a refused call returns `refusal`, otherwise the
 * input is parsed by the tool's strict schema, and any failure of the body is a typed envelope.
 */
async function guardedCall<Parsed, T>(
  name: string,
  input: unknown,
  schema: z.ZodType<Parsed>,
  allowed: boolean,
  refusal: string,
  body: (parsed: Parsed) => Promise<ToolEnvelope<T>>,
): Promise<ToolEnvelope<T>> {
  if (!allowed) return errorResult('E_NOT_AUTHORIZED', refusal);
  const parsed = schema.safeParse(input);
  if (!parsed.success) return errorResult('E_BAD_INPUT', `Invalid ${name} input.`);
  try {
    return await body(parsed.data);
  } catch (error) {
    return failureEnvelope(error);
  }
}

/** Runs one Conductor-only tool: a call that carries a Run id is refused. */
export function conductorCall<Parsed, T>(
  name: string,
  input: unknown,
  schema: z.ZodType<Parsed>,
  body: (parsed: Parsed) => Promise<ToolEnvelope<T>>,
): Promise<ToolEnvelope<T>> {
  return guardedCall(name, input, schema, !hasRunId(input), `${name} is Conductor-only.`, body);
}

/** Runs one Persona tool: a call without a Run id is refused, because only an active Run may call it. */
export function personaCall<Parsed, T>(
  name: string,
  input: unknown,
  schema: z.ZodType<Parsed>,
  body: (parsed: Parsed) => Promise<ToolEnvelope<T>>,
): Promise<ToolEnvelope<T>> {
  return guardedCall(
    name,
    input,
    schema,
    hasRunId(input),
    `${name} is Persona-only and needs the Run id.`,
    body,
  );
}

export interface ToolSupportOptions {
  home: string;
  repoId: string;
  bootId: string;
  now?: () => string;
  fileLayer?: FileLayer;
  /** The workspace whose config digest a new Ticket record carries; defaults to the working directory. */
  workspaceRoot?: string;
}

/** The record a Ticket starts with: State at `start`, no Approved Versions, no Gate, zero counters. */
export function initialRecord(bootId: string): ServerRecord {
  return {
    state: StateSchema.parse({ stage: 'start' }),
    boot_id: bootId,
    counters: { phase: {}, goal: {}, ticket: { patch_loops: 0, ask_human: 0 }, gate: {} },
    next_ids: {},
    pending: [],
    memlog_entries: 0,
    approved_versions: {},
    config_digest: '0'.repeat(64),
    gate_records: [],
    pending_gates: [],
    run_reports: {},
    snapshots: {},
  };
}

/** Shared Ticket persistence, mutex, and Tool-Call Log plumbing for tool handlers. */
export function createToolSupport(options: ToolSupportOptions) {
  const store = createRecordStore({
    home: options.home,
    repoId: options.repoId,
    ...(options.fileLayer === undefined ? {} : { fileLayer: options.fileLayer }),
  });
  const now = options.now ?? (() => new Date().toISOString());
  const pathsForTicket = (key: string) => getRepoPaths(options.home, options.repoId, key);

  /** The Ticket's record, or undefined when it has none. A record that cannot be read throws. */
  async function readRecord(key: string): Promise<ServerRecord | undefined> {
    const stored = await store.load(key);
    if (stored.ok) return stored.data;
    if (isMissingRecord(stored.error)) return undefined;
    throw new ToolFailure(stored.error.code, stored.error.message);
  }

  /** Creates the Ticket's record at `start` when it has none, with the digest of the workspace. */
  async function loadTicket(key: string): Promise<ServerRecord> {
    const existing = await readRecord(key);
    if (existing) return existing;
    const configDigest = await calculateConfigDigest(options.workspaceRoot ?? process.cwd());
    const committed = await store.commit(key, {
      ...initialRecord(options.bootId),
      config_digest: configDigest,
    });
    if (!committed.ok) throw new ToolFailure(committed.error.code, committed.error.message);
    return committed.data;
  }

  /** Cuts the Memlog back to the entries the record counts, so a killed call's entry is never repeated. */
  async function reconcile(key: string, record: ServerRecord): Promise<void> {
    await reconcileMemlog(pathsForTicket(key).memlog, record.memlog_entries, options.fileLayer);
  }

  /** Runs one operation under the Ticket's mutex, without touching the record. */
  function withTicketLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    return withTicketMutex(`${options.repoId}/${key}`, operation);
  }

  /**
   * Runs one operation on the Ticket record under its mutex, creating the record at `start` when the
   * Ticket has none yet. The Memlog is first reconciled with the record.
   */
  async function withTicketRecord<T>(
    key: string,
    operation: (record: ServerRecord) => Promise<T>,
  ): Promise<T> {
    return withTicketLock(key, async () => {
      const record = await loadTicket(key);
      await reconcile(key, record);
      return operation(record);
    });
  }

  /** Like withTicketRecord, but a Ticket with no record is refused with E_INVALID_TRANSITION. */
  async function withExistingRecord<T>(
    key: string,
    operation: (record: ServerRecord) => Promise<T>,
  ): Promise<T> {
    return withTicketLock(key, async () => {
      const record = await readRecord(key);
      if (!record) throw new ToolFailure('E_INVALID_TRANSITION', `Ticket ${key} has no record.`);
      await reconcile(key, record);
      return operation(record);
    });
  }

  async function commitRecord(key: string, record: ServerRecord): Promise<ServerRecord> {
    const committed = await store.commit(key, record);
    if (!committed.ok) throw new ToolFailure(committed.error.code, committed.error.message);
    return committed.data;
  }

  async function logToolCall(
    key: string,
    tool: string,
    envelope: ToolEnvelope<unknown>,
  ): Promise<void> {
    await appendToolCall(
      pathsForTicket(key).toolCalls,
      {
        timestamp: now(),
        tool,
        key,
        ok: envelope.ok,
        ...(!envelope.ok ? { error_code: envelope.error.code } : {}),
      },
      options.fileLayer ?? undefined,
    );
  }

  /**
   * Logs a call on the Ticket it names, but only when that Ticket has a record: a refused call for an
   * unknown key never creates a Ticket folder just to hold its log entry.
   */
  async function logRecordedCall(
    key: string | undefined,
    tool: string,
    envelope: ToolEnvelope<unknown>,
  ): Promise<void> {
    if (key === undefined || !TicketKeySchema.safeParse(key).success) return;
    if ((await readRecord(key)) === undefined) return;
    await logToolCall(key, tool, envelope);
  }

  return {
    readRecord,
    withTicketLock,
    withTicketRecord,
    withExistingRecord,
    commitRecord,
    logToolCall,
    logRecordedCall,
  };
}

export type ToolSupport = ReturnType<typeof createToolSupport>;
