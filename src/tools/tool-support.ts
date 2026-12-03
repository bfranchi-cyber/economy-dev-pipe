import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  StateSchema,
  TicketKeySchema,
  type ErrorCode,
  type RunReport,
  type ServerRecord,
  type Stage,
  type ToolEnvelope,
} from '../engine/schemas.js';
import { DEFAULT_GRAPH } from '../engine/stage-graph.js';
import type { GitResult } from '../git/git.js';
import { appendToolCall, reconcileMemlog } from '../store/append-log.js';
import { withTicketMutex } from '../store/mutex.js';
import { createRecordStore, isMissingRecord } from '../store/record.js';
import type { FileLayer } from '../store/file-layer.js';
import { getRepoPaths } from '../workspace/paths.js';
import { calculateConfigDigest } from '../workspace/config-digest.js';
import { loadConfig, type AgentflowConfig } from '../workspace/config.js';
import {
  authorizeToolCall,
  loadPersonas,
  type LogicalTool,
  type Persona,
  type PersonaConfig,
} from '../workspace/personas.js';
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

/**
 * The commit fact of a Run, kept as a Snapshot-shaped entry: `head` is the commit sha and `id` is the
 * commit's tree. commit_prepare writes it, so a Run Report takes its commit only from the server.
 */
export function commitSnapshotKey(runId: string): string {
  return `${runId}:commit`;
}

/** A fresh Run id: the server's default when no id source is injected. */
export function newRunId(): string {
  return `R-${randomUUID()}`;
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

/** The fields every Persona tool call names: the Ticket, and the Run that acts. */
export interface RunCallInput {
  readonly key: string;
  readonly run_id: string;
}

/** Who a Persona tool call acts as. It is resolved from the record and personas.yml, never from the call. */
export interface RunAuthority {
  readonly runId: string;
  /** The Stage the Run was issued for, or reported at once it has ended. */
  readonly stage: Stage;
  readonly persona: Persona;
  readonly config: PersonaConfig;
  /** The Run Report stored for this Run, once it has reported. */
  readonly report: RunReport | undefined;
}

/** The workspace and server boot a Persona tool authorizes against. */
export interface RunGuard {
  readonly root: string;
  readonly bootId: string;
}

export interface RunToolSpec<Parsed extends RunCallInput, T> {
  readonly tool: LogicalTool;
  readonly schema: z.ZodType<Parsed>;
  /** A replayable tool also accepts a Run that has ended, so an identical report can be replayed. */
  readonly replayable?: boolean;
  readonly body: (
    parsed: Parsed,
    authority: RunAuthority,
    record: ServerRecord,
  ) => Promise<ToolEnvelope<T>>;
}

/**
 * The one authorization path for Persona tools. A call is refused before its body runs when it names
 * no Run, an unknown, stale or ended Run, or a tool outside the Run Persona's loaded allowlist. Every
 * outcome is logged on the Ticket it names, when that Ticket has a record.
 */
export async function runCall<Parsed extends RunCallInput, T>(
  support: ToolSupport,
  guard: RunGuard,
  input: unknown,
  spec: RunToolSpec<Parsed, T>,
): Promise<ToolEnvelope<T>> {
  const envelope = await runCallEnvelope(support, guard, input, spec);
  await support.logRecordedCall(inputKey(input), spec.tool, envelope);
  return envelope;
}

async function runCallEnvelope<Parsed extends RunCallInput, T>(
  support: ToolSupport,
  guard: RunGuard,
  input: unknown,
  spec: RunToolSpec<Parsed, T>,
): Promise<ToolEnvelope<T>> {
  if (!hasRunId(input)) {
    return errorResult('E_NOT_AUTHORIZED', `${spec.tool} is Persona-only and needs the Run id.`);
  }
  const parsed = spec.schema.safeParse(input);
  if (!parsed.success) return errorResult('E_BAD_INPUT', `Invalid ${spec.tool} input.`);
  try {
    const config = unwrapEnvelope(await loadPersonas(guard.root));
    return await support.withExistingRecord(parsed.data.key, (record) => {
      const authority = resolveRunAuthority(record, {
        runId: parsed.data.run_id,
        tool: spec.tool,
        replayable: spec.replayable === true,
        bootId: guard.bootId,
        config,
      });
      return spec.body(parsed.data, authority, record);
    });
  } catch (error) {
    return failureEnvelope(error);
  }
}

export interface RunRequest {
  readonly runId: string;
  readonly tool: LogicalTool;
  readonly replayable: boolean;
  readonly bootId: string;
  readonly config: PersonaConfig;
}

function ownValue<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/**
 * Resolves the Run a call names against the record, then checks the Run's boot, Stage and Persona
 * allowlist. Throws a ToolFailure for every refusal; a successful resolution is the only path to a body.
 */
export function resolveRunAuthority(record: ServerRecord, request: RunRequest): RunAuthority {
  if (record.boot_id !== request.bootId) {
    throw new ToolFailure('E_STALE_RUN', 'The Ticket record belongs to another server boot.');
  }
  const active = ownValue(record.state.runs, request.runId);
  const report = ownValue(record.run_reports, request.runId);
  if (active !== undefined) {
    if (active.boot_id !== request.bootId) {
      throw new ToolFailure(
        'E_STALE_RUN',
        `Run ${request.runId} was issued by another server boot.`,
      );
    }
    if (active.stage !== record.state.stage) {
      throw new ToolFailure(
        'E_STALE_RUN',
        `Run ${request.runId} does not match the current Stage.`,
      );
    }
    const stageOwner = DEFAULT_GRAPH.stages[active.stage]?.persona;
    if (stageOwner !== undefined && stageOwner !== active.persona) {
      throw new ToolFailure(
        'E_NOT_AUTHORIZED',
        `Persona ${active.persona} does not own Stage ${active.stage}.`,
      );
    }
    return authorize(
      { runId: request.runId, stage: active.stage, persona: active.persona, report },
      request,
    );
  }
  if (report !== undefined) {
    if (!request.replayable) {
      throw new ToolFailure(
        'E_STALE_RUN',
        `Run ${request.runId} has ended; only an identical replay of its report is accepted.`,
      );
    }
    return authorize(
      { runId: request.runId, stage: report.stage, persona: report.persona, report },
      request,
    );
  }
  if (Object.keys(record.state.runs).length === 0) {
    throw new ToolFailure('E_NOT_AUTHORIZED', 'An active Run is required; this Ticket has none.');
  }
  throw new ToolFailure('E_STALE_RUN', `Run ${request.runId} is not active for this Ticket.`);
}

/** The one allowlist check every Persona tool passes through, for active and replayed Runs alike. */
function authorize(
  identity: Pick<RunAuthority, 'runId' | 'stage' | 'report'> & { persona: string },
  request: RunRequest,
): RunAuthority {
  const persona = request.config.personas.get(identity.persona);
  if (persona === undefined) {
    throw new ToolFailure(
      'E_NOT_AUTHORIZED',
      `Persona ${identity.persona} is not in personas.yml.`,
    );
  }
  const allowed = authorizeToolCall(request.config, { persona: identity.persona }, request.tool);
  if (!allowed.ok) throw new ToolFailure(allowed.error.code, allowed.error.message);
  return {
    runId: identity.runId,
    stage: identity.stage,
    persona,
    config: request.config,
    report: identity.report,
  };
}

/** The data of a successful envelope; a failed one throws as a ToolFailure with its code. */
export function unwrapEnvelope<T>(envelope: ToolEnvelope<T>): T {
  if (!envelope.ok) throw new ToolFailure(envelope.error.code, envelope.error.message);
  return envelope.data;
}

/** A Goal a Persona call names must be the Ticket's current Goal: the caller never chooses it. */
export function requireCurrentGoal(record: ServerRecord, goalId: string): void {
  if (record.state.cursor?.goal !== goalId) {
    throw new ToolFailure('E_STALE_RUN', `Goal ${goalId} is not the current Goal of this Ticket.`);
  }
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
    overrides: {},
    review_bundles: {},
    handoffs: {},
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
