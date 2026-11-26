import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { decide } from '../engine/decide.js';
import { raiseAskHuman } from '../engine/ask-human.js';
import { DEFAULT_GRAPH } from '../engine/stage-graph.js';
import {
  EffectSchema,
  EventSchema,
  RunSchema,
  StateSchema,
  StatusCodeSchema,
  type Effect,
  type Run,
  type ServerRecord,
  type Stage,
  type State,
  type StatusCode,
  type ToolEnvelope,
} from '../engine/schemas.js';
import { takeSnapshot, unattributedChanges, type Snapshot } from '../git/snapshot.js';
import type { Repo } from '../git/repo.js';
import { appendMemlog, memlogEntryCount } from '../store/append-log.js';
import { claimBoot, isStaleRun } from '../store/boot.js';
import { createJournal, type JournalEffect } from '../store/journal.js';
import { getRepoPaths } from '../workspace/paths.js';
import { FAKE_TICKET_KEY, isFakeTicket } from './fake-ticket.js';
import { ok } from './envelope.js';
import { checkFrozen, reopenStageForChanges } from './freeze.js';
import {
  ACKNOWLEDGED_SNAPSHOT,
  BASELINE_SNAPSHOT,
  LAST_END_SNAPSHOT,
  createToolSupport,
  errorResult,
  failureEnvelope,
  startSnapshotKey,
  unwrapGit,
} from './tool-support.js';

/** The Memlog row id of an Ask Human raised by the freeze check; no Stage Graph row raises it. */
const FREEZE_ROW_ID = 'freeze';
/** The Memlog row id of an Ask Human raised by the attribution check; no Stage Graph row raises it. */
const ATTRIBUTION_ROW_ID = 'attribution';
/** The Stages whose Gate opens only after the unattributed-change check (FR-41). */
const GATE_CHECKED_STAGES: ReadonlySet<Stage> = new Set<Stage>(['spec', 'plan']);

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

export interface StateToolsOptions {
  home: string;
  repoId: string;
  bootId: string;
  /** Runs one pending journal effect. Without one, a pending effect is refused, never marked done. */
  executeEffect?: (effect: JournalEffect) => Promise<void>;
  /** The Ticket Workspace root whose documents and config are frozen; defaults to the working directory. */
  workspaceRoot?: string;
  /**
   * The repository whose working tree Snapshots are taken of. Without one (FAKE-1) no Snapshot is
   * taken and no attribution check runs.
   */
  repo?: Repo;
  now?: () => string;
  ids?: () => string;
}

export type Directive = Effect;

interface FreezeStop {
  record: ServerRecord;
  effect: Effect;
}

/** The attribution of the working tree now: its Snapshot, and the stop when a change is unattributed. */
interface Attribution {
  snapshot: Snapshot;
  stop?: FreezeStop;
}

async function refuseUnregisteredEffect(effect: JournalEffect): Promise<void> {
  throw new Error(`No executor is registered for pending effect "${effect.kind}".`);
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
  const support = createToolSupport(options);
  const now = options.now ?? (() => new Date().toISOString());
  const ids = options.ids ?? (() => `R-${randomUUID()}`);
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const pathsForTicket = (key: string) => getRepoPaths(options.home, options.repoId, key);
  // The journal takes the Ticket mutex itself, so it is resumed before a transaction starts.
  const journal = createJournal({
    home: options.home,
    repoId: options.repoId,
    execute: options.executeEffect ?? refuseUnregisteredEffect,
    memlogPath: (key) => pathsForTicket(key).memlog,
  });

  const commitOrFail = support.commitRecord;
  const logToolCall = support.logToolCall;

  /**
   * Before a transition, re-checks the Approved Versions and the config digest. A mismatch raises
   * Ask Human (artifact_changed or config_changed) and nothing advances. A Ticket with no Approved
   * Version is not frozen, and a Ticket already waiting on Ask Human is not raised a second time.
   */
  async function freezeStop(key: string, record: ServerRecord): Promise<FreezeStop | undefined> {
    if (Object.keys(record.approved_versions).length === 0) return undefined;
    const check = await checkFrozen(options.home, options.repoId, key, workspaceRoot, record);
    if (check.ok) return undefined;
    const state = StateSchema.parse(record.state);
    if (state.stage === 'ask_human') {
      return {
        record,
        effect: EffectSchema.parse({ type: 'open_gate', kind: 'ask_human', reason: check.reason }),
      };
    }
    const raised = raiseAskHuman(state, check.reason, DEFAULT_GRAPH);
    const reopenStage =
      check.reason === 'artifact_changed'
        ? reopenStageForChanges(check.changed_artifacts)
        : undefined;
    const memlog = pathsForTicket(key).memlog;
    await appendMemlog(memlog, {
      timestamp: now(),
      row_id: FREEZE_ROW_ID,
      message: `Ask Human ${check.reason} raised before a transition; ${check.changed_artifacts.join(', ') || 'configuration'} changed.`,
    });
    const frozenRecord: ServerRecord = {
      ...record,
      state: reopenStage ? { ...raised.state, reopen_stage: reopenStage } : raised.state,
      memlog_entries: await memlogEntryCount(memlog),
    };
    return {
      record: frozenRecord,
      effect: EffectSchema.parse({ type: 'open_gate', kind: 'ask_human', reason: check.reason }),
    };
  }

  /**
   * Compares the working tree with the previous end Snapshot, or the baseline before the first end.
   * A difference that no Run made raises Ask Human unattributed_change. The tree it was raised for is
   * acknowledged, so the Ticket is not asked again about that same tree when it returns to its Stage.
   * Returns undefined when there is no repository (FAKE-1).
   */
  async function attribute(key: string, record: ServerRecord): Promise<Attribution | undefined> {
    const repo = options.repo;
    if (repo === undefined) return undefined;
    const snapshot = unwrapGit(await takeSnapshot(repo, { now }));
    const previous = record.snapshots[LAST_END_SNAPSHOT] ?? record.snapshots[BASELINE_SNAPSHOT];
    if (previous?.id === undefined || snapshot.id === record.snapshots[ACKNOWLEDGED_SNAPSHOT]?.id) {
      return { snapshot };
    }
    const changed = unwrapGit(await unattributedChanges(repo, snapshot.id, previous.id));
    if (changed.length === 0) return { snapshot };
    return { snapshot, stop: await raiseUnattributed(key, record, snapshot, changed) };
  }

  async function raiseUnattributed(
    key: string,
    record: ServerRecord,
    snapshot: Snapshot,
    changed: string[],
  ): Promise<FreezeStop> {
    const raised = raiseAskHuman(record.state, 'unattributed_change', DEFAULT_GRAPH);
    const memlog = pathsForTicket(key).memlog;
    await appendMemlog(memlog, {
      timestamp: now(),
      row_id: ATTRIBUTION_ROW_ID,
      message: `Ask Human unattributed_change raised; changed outside any Run: ${changed.join(', ')}.`,
    });
    return {
      record: {
        ...record,
        state: raised.state,
        snapshots: { ...record.snapshots, [ACKNOWLEDGED_SNAPSHOT]: snapshot },
        memlog_entries: await memlogEntryCount(memlog),
      },
      effect: EffectSchema.parse({
        type: 'open_gate',
        kind: 'ask_human',
        reason: 'unattributed_change',
      }),
    };
  }

  /**
   * State serves a Run once: the first time, its start Snapshot is recorded after the attribution check.
   * An unattributed change raises Ask Human instead, and the Run is not served.
   */
  async function serveRun(
    key: string,
    record: ServerRecord,
    run: Run,
  ): Promise<{ record: ServerRecord; effect: Effect }> {
    const issued = EffectSchema.parse({ type: 'run_persona', run });
    if (record.snapshots[startSnapshotKey(run.id)] !== undefined) {
      return { record, effect: issued };
    }
    const attribution = await attribute(key, record);
    if (attribution === undefined) return { record, effect: issued };
    if (attribution.stop) {
      return { record: attribution.stop.record, effect: attribution.stop.effect };
    }
    return {
      record: {
        ...record,
        snapshots: { ...record.snapshots, [startSnapshotKey(run.id)]: attribution.snapshot },
      },
      effect: issued,
    };
  }

  /**
   * Before the spec or plan Gate opens, an unattributed change raises Ask Human and the Gate stays
   * closed (FR-41). Returns true when it raised.
   */
  async function raiseBeforeGate(key: string): Promise<boolean> {
    return support.withExistingRecord(key, async (record) => {
      if (!GATE_CHECKED_STAGES.has(record.state.stage)) return false;
      const attribution = await attribute(key, record);
      if (attribution?.stop === undefined) return false;
      await commitOrFail(key, attribution.stop.record);
      return true;
    });
  }

  /** FAKE-1 is always served; a real Ticket is served once it has a record (a start_ticket made it). */
  async function isServedTicket(key: string): Promise<boolean> {
    return isFakeTicket(key) || (await support.readRecord(key)) !== undefined;
  }

  async function getDirective(key: string): Promise<ToolEnvelope<Directive>> {
    await journal.resumePending(key);
    return support.withTicketRecord(key, async (stored) => {
      const record = claimBoot(stored, options.bootId);
      const frozen = await freezeStop(key, record);
      if (frozen) {
        if (frozen.record !== stored) await commitOrFail(key, frozen.record);
        return ok(frozen.effect);
      }
      const state = StateSchema.parse(record.state);
      if (state.run) {
        const served = await serveRun(key, record, state.run);
        if (served.record !== stored) await commitOrFail(key, served.record);
        return ok(served.effect);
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
    return support.withTicketRecord(key, async (record) => {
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

      const frozen = await freezeStop(key, record);
      if (frozen) {
        if (frozen.record !== record) await commitOrFail(key, frozen.record);
        return errorResult(
          'E_INVALID_TRANSITION',
          'An approved artifact or the configuration changed; the Run report was not applied. Call state_get for the Ask Human directive.',
        );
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
      else if (!(await isServedTicket(key)))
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
      else if (!(await isServedTicket(key)))
        envelope = errorResult('E_INVALID_TRANSITION', `Unknown Ticket ${key}.`);
      else envelope = await advanceState(key, parsed.data);
    } catch (error) {
      envelope = failureEnvelope(error);
    }
    await logToolCall(key, 'state_advance', envelope);
    return envelope;
  }

  return { state_get, state_advance, raiseBeforeGate };
}
