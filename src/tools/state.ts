import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { decide } from '../engine/decide.js';
import { DEFAULT_GRAPH } from '../engine/stage-graph.js';
import {
  EffectSchema,
  EventSchema,
  RunSchema,
  StateSchema,
  StatusCodeSchema,
  type Effect,
  type ErrorCode,
  type ServerRecord,
  type Run,
  type State,
  type StatusCode,
  type ToolEnvelope,
} from '../engine/schemas.js';
import { appendMemlog, appendToolCall, memlogEntryCount } from '../store/append-log.js';
import { claimBoot, isStaleRun } from '../store/boot.js';
import { createJournal, type JournalEffect } from '../store/journal.js';
import { withTicketMutex } from '../store/mutex.js';
import { createRecordStore, isMissingRecord } from '../store/record.js';
import { getRepoPaths } from '../workspace/paths.js';
import { calculateConfigDigest } from '../workspace/config-digest.js';
import { FAKE_TICKET_KEY, isFakeTicket } from './fake-ticket.js';
import { fail, ok } from './envelope.js';

const GetInputSchema = z.object({ key: z.string().min(1), run_id: z.string().optional() }).strict();
const AdvanceInputSchema = z
  .object({
    key: z.string().min(1),
    run: RunSchema.optional(),
    run_id: z.string().optional(),
    status: StatusCodeSchema,
    summary: z.string().optional(),
    reason: z.string().optional(),
  })
  .strict();

type TicketRecord = ServerRecord;

export interface StateToolsOptions {
  home: string;
  repoId: string;
  bootId: string;
  /** Runs one pending journal effect. Without one, a pending effect is refused, never marked done. */
  executeEffect?: (effect: JournalEffect) => Promise<void>;
  now?: () => string;
  ids?: () => string;
}

export type Directive = Effect;

/** A refusal that carries its own error code, raised inside a Ticket transaction. */
class ToolFailure extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ToolFailure';
  }
}

function errorResult(code: ErrorCode, message: string): ToolEnvelope<never> {
  return fail({ code, message });
}

/** Any failure that is not a refusal is reported as an unreadable record, with its message. */
function failureEnvelope(error: unknown): ToolEnvelope<never> {
  if (error instanceof ToolFailure) return errorResult(error.code, error.message);
  return errorResult('E_RECORD_CORRUPT', error instanceof Error ? error.message : String(error));
}

async function refuseUnregisteredEffect(effect: JournalEffect): Promise<void> {
  throw new Error(`No executor is registered for pending effect "${effect.kind}".`);
}

function initialRecord(bootId: string): TicketRecord {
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
    run_reports: {},
    snapshots: {},
  };
}

function gateForStage(state: State): string | undefined {
  return Object.entries(DEFAULT_GRAPH.gates).find(([, gate]) => gate?.stage === state.stage)?.[0];
}

function completedGateRun(state: State, run: Run, status: StatusCode): State | undefined {
  if (!state.run || state.run.id !== run.id || state.run.stage !== state.stage) return undefined;
  const gateKind = gateForStage(state);
  if (status !== 0 || !gateKind) return undefined;
  return { ...state, run: undefined };
}

export function createStateTools(options: StateToolsOptions) {
  const store = createRecordStore({ home: options.home, repoId: options.repoId });
  const now = options.now ?? (() => new Date().toISOString());
  const ids = options.ids ?? (() => `R-${randomUUID()}`);
  const pathsForTicket = (key: string) => getRepoPaths(options.home, options.repoId, key);
  const lockKey = (key: string) => `${options.repoId}/${key}`;
  // The journal takes the Ticket mutex itself, so it is resumed before a transaction starts.
  const journal = createJournal({
    home: options.home,
    repoId: options.repoId,
    execute: options.executeEffect ?? refuseUnregisteredEffect,
    memlogPath: (key) => pathsForTicket(key).memlog,
  });

  async function commitOrFail(key: string, record: TicketRecord): Promise<TicketRecord> {
    const committed = await store.commit(key, record);
    if (!committed.ok) throw new ToolFailure(committed.error.code, committed.error.message);
    return committed.data;
  }

  /** The stored record; a Ticket with none gets a fresh one under this server's boot. */
  async function loadTicket(key: string): Promise<TicketRecord> {
    const stored = await store.load(key);
    if (stored.ok) return stored.data;
    if (!isMissingRecord(stored.error)) {
      throw new ToolFailure(stored.error.code, stored.error.message);
    }
    const configDigest = await calculateConfigDigest(process.cwd());
    return commitOrFail(key, { ...initialRecord(options.bootId), config_digest: configDigest });
  }

  async function logToolCall(
    key: string,
    tool: string,
    envelope: ToolEnvelope<unknown>,
  ): Promise<void> {
    await appendToolCall(pathsForTicket(key).toolCalls, {
      timestamp: now(),
      tool,
      key,
      ok: envelope.ok,
      ...(!envelope.ok ? { error_code: envelope.error.code } : {}),
    });
  }

  async function getDirective(key: string): Promise<ToolEnvelope<Directive>> {
    await journal.resumePending(key);
    return withTicketMutex(lockKey(key), async () => {
      const stored = await loadTicket(key);
      const record = claimBoot(stored, options.bootId);
      const state = StateSchema.parse(record.state);
      if (state.run) {
        if (record !== stored) await commitOrFail(key, record);
        return ok(EffectSchema.parse({ type: 'run_persona', run: state.run }));
      }
      const decision = decide(
        state,
        EventSchema.parse({ type: 'start_ticket', ticket_key: key }),
        DEFAULT_GRAPH,
        { now: now(), ids },
      );
      if (!decision.error && decision.row_id) {
        const effect = decision.effects[0];
        if (!effect) return errorResult('E_INVALID_TRANSITION', 'Stage Graph produced no effect.');
        const nextState =
          effect.type === 'run_persona' ? { ...decision.state, run: effect.run } : decision.state;
        if (effect.type === 'run_persona') {
          await appendMemlog(pathsForTicket(key).memlog, {
            timestamp: now(),
            row_id: decision.row_id,
            message: `Started ${effect.run.stage} Run ${effect.run.id}.`,
          });
        }
        await commitOrFail(key, {
          ...record,
          state: nextState,
          memlog_entries: await memlogEntryCount(pathsForTicket(key).memlog),
        });
        return ok(effect);
      }
      if (record !== stored) await commitOrFail(key, record);
      const effect = nextEffect(state);
      return effect ? ok(effect) : errorResult('E_INVALID_TRANSITION', 'No effect is available.');
    });
  }

  function nextEffect(state: State): Effect | undefined {
    if (state.run) return EffectSchema.parse({ type: 'run_persona', run: state.run });
    const reason = state.waits[0];
    if (reason === 'ci_running') return EffectSchema.parse({ type: 'wait', reason });
    if (reason) {
      const kind = reason === 'ask_human' ? 'ask_human' : reason.slice(5);
      return EffectSchema.parse({ type: 'open_gate', kind });
    }
    const kind = gateForStage(state);
    if (kind) return EffectSchema.parse({ type: 'open_gate', kind });
    const owner = DEFAULT_GRAPH.stages[state.stage]?.owner;
    if (owner === 'tool' && !DEFAULT_GRAPH.stages[state.stage]?.terminal) {
      return EffectSchema.parse({ type: 'run_tool', tool: state.stage });
    }
    if (DEFAULT_GRAPH.stages[state.stage]?.terminal || state.stage === 'stopped') {
      return EffectSchema.parse({ type: 'end', stage: state.stage });
    }
    return undefined;
  }

  async function advanceState(
    key: string,
    input: z.infer<typeof AdvanceInputSchema>,
  ): Promise<ToolEnvelope<{ state: State }>> {
    await journal.resumePending(key);
    return withTicketMutex(lockKey(key), async () => {
      const record = await loadTicket(key);
      // The record names the boot that issued the outstanding Run; another boot's Run is discarded.
      if (isStaleRun(record, { boot_id: options.bootId })) {
        return errorResult('E_STALE_RUN', 'The Ticket record belongs to another server boot.');
      }
      const { run, status } = input;
      if (!run || status === undefined)
        return errorResult('E_INVALID_TRANSITION', 'state_advance requires a Run and status.');
      if (!record.state.run || record.state.run.id !== run.id) {
        const replay = record.last_advance;
        if (replay?.run_id === run.id && replay.status === status) {
          return replay.envelope as ToolEnvelope<{ state: State }>;
        }
        return errorResult('E_STALE_RUN', 'The Run is not active for this Ticket.');
      }

      const reportState = StateSchema.parse(record.state);
      const event = EventSchema.parse({
        type: 'run_report',
        run_id: run.id,
        status,
        ...(input.summary === undefined ? {} : { summary: input.summary }),
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      });
      const decision = decide(reportState, event, DEFAULT_GRAPH, {
        now: now(),
        ids,
      });
      const completedGate = decision.error ? completedGateRun(reportState, run, status) : undefined;
      if ((!decision.row_id || decision.error) && !completedGate) {
        return errorResult(
          decision.error?.code ?? 'E_INVALID_TRANSITION',
          decision.error?.message ?? 'Cannot advance State.',
        );
      }
      const nextState = completedGate ?? decision.state;
      const success = ok({ state: nextState });
      if (decision.row_id) {
        await appendMemlog(pathsForTicket(key).memlog, {
          timestamp: now(),
          row_id: decision.row_id,
          message: `Reported ${status} for ${run.id}; State is ${nextState.stage}.`,
        });
      }
      await commitOrFail(key, {
        ...record,
        state: nextState,
        last_advance: { run_id: run.id, status, envelope: success },
        memlog_entries: await memlogEntryCount(pathsForTicket(key).memlog),
      });
      return success;
    });
  }

  async function state_get(input: unknown): Promise<ToolEnvelope<Directive>> {
    const parsed = GetInputSchema.safeParse(input);
    const key = parsed.success ? parsed.data.key : FAKE_TICKET_KEY;
    let envelope: ToolEnvelope<Directive>;
    try {
      if (!parsed.success)
        envelope = errorResult('E_INVALID_TRANSITION', 'Invalid state_get input.');
      else if (parsed.data.run_id)
        envelope = errorResult('E_NOT_AUTHORIZED', 'state_get is Conductor-only.');
      else if (!isFakeTicket(key))
        envelope = errorResult('E_INVALID_TRANSITION', `Unknown Ticket ${key}.`);
      else envelope = await getDirective(key);
    } catch (error) {
      envelope = failureEnvelope(error);
    }
    await logToolCall(key, 'state_get', envelope);
    return envelope;
  }

  async function state_advance(input: unknown): Promise<ToolEnvelope<{ state: State }>> {
    const parsed = AdvanceInputSchema.safeParse(input);
    const key = parsed.success ? parsed.data.key : FAKE_TICKET_KEY;
    let envelope: ToolEnvelope<{ state: State }>;
    try {
      if (!parsed.success)
        envelope = errorResult('E_INVALID_TRANSITION', 'Invalid state_advance input.');
      else if (parsed.data.run_id)
        envelope = errorResult('E_NOT_AUTHORIZED', 'state_advance is Conductor-only.');
      else if (!isFakeTicket(key))
        envelope = errorResult('E_INVALID_TRANSITION', `Unknown Ticket ${key}.`);
      else envelope = await advanceState(key, parsed.data);
    } catch (error) {
      envelope = failureEnvelope(error);
    }
    await logToolCall(key, 'state_advance', envelope);
    return envelope;
  }

  return { state_get, state_advance };
}
