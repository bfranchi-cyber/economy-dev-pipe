import { z } from 'zod';
import { decide, type Decision } from '../engine/decide.js';
import { DEFAULT_GRAPH } from '../engine/stage-graph.js';
import {
  TicketKeySchema,
  type Event,
  type GateRecord,
  type Run,
  type ServerRecord,
  type Stage,
  type State,
  type ToolEnvelope,
} from '../engine/schemas.js';
import { appendMemlog, memlogEntryCount } from '../store/append-log.js';
import type { Snapshot } from '../git/snapshot.js';
import { getRepoPaths } from '../workspace/paths.js';
import { ok } from './envelope.js';
import type { GateDecisionView, PendingGateView } from './gate.js';
import type { TicketContext } from './ticket.js';
import { archiveTicketFolder, removeTicketFolder } from './ticket-folders.js';
import { ToolFailure, conductorCall, failureEnvelope } from './tool-support.js';

const KeySchema = z.object({ key: TicketKeySchema }).strict();
const STOP_REASON = 'Stopped by approval at the stop_ticket Gate.';

type GateView = PendingGateView | GateDecisionView;

interface PendingAction {
  action: 'stop' | 'skip' | 'restart';
  /** The Stage the Ticket was in before the action was requested. */
  previous: Stage | undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The pending action of a Ticket waiting on its confirm_action Gate, read before a decision lands. */
function pendingActionOf(record: ServerRecord | undefined): PendingAction | undefined {
  if (record?.state.stage !== 'confirm_action' || record.state.pending_action === undefined) {
    return undefined;
  }
  return { action: record.state.pending_action, previous: record.state.previous_stage };
}

function view(record: ServerRecord, gateRecord: GateRecord): GateDecisionView {
  return { state: record.state, gate_record: gateRecord };
}

/** A fresh Run for a persona-owned Stage, issued by this boot; the stop request cleared the old one. */
function reissuedRun(
  stage: Stage,
  ids: () => string,
  now: () => string,
  bootId: string,
): Run | undefined {
  const definition = DEFAULT_GRAPH.stages[stage];
  if (definition.owner !== 'persona' || !definition.persona) return undefined;
  return { id: ids(), stage, persona: definition.persona, started_at: now(), boot_id: bootId };
}

function keyOf(input: unknown): string | undefined {
  return typeof input === 'object' &&
    input !== null &&
    'key' in input &&
    typeof input.key === 'string'
    ? input.key
    : undefined;
}

/**
 * The Conductor-only lifecycle tools. Each applies its graph event through decide, then opens the
 * confirm_action Gate through B4's gate tools; the action happens only when the human approves. The
 * gate tools returned here wrap B4's, so the decision's side effects run right after it is committed.
 */
export function createLifecycleTools(context: TicketContext) {
  const { home, repoId, bootId, support, gate, now, ids, fileLayer } = context;
  const memlogOf = (key: string) => getRepoPaths(home, repoId, key).memlog;

  /** Commits a State, appending one Memlog entry first when given, and records the Memlog count. */
  async function commitState(
    key: string,
    record: ServerRecord,
    state: State,
    entry?: { row_id: string; message: string },
  ): Promise<ServerRecord> {
    if (entry) {
      await appendMemlog(memlogOf(key), { timestamp: now(), ...entry }, fileLayer);
    }
    return support.commitRecord(key, {
      ...record,
      state,
      memlog_entries: await memlogEntryCount(memlogOf(key), fileLayer),
    });
  }

  /** Applies one graph event; a refused event throws its typed error and changes nothing. */
  function transition(
    record: ServerRecord,
    event: Event,
    label: string,
  ): { state: State; rowId: string } {
    const decision: Decision = decide(record.state, event, DEFAULT_GRAPH, {
      now: now(),
      ids,
      boot_id: bootId,
    });
    if (decision.error || !decision.row_id) {
      throw new ToolFailure(
        decision.error?.code ?? 'E_INVALID_TRANSITION',
        decision.error?.message ?? `No Stage Graph row matches ${label}.`,
      );
    }
    return { state: decision.state, rowId: decision.row_id };
  }

  type RecordLock = typeof support.withExistingRecord;

  /**
   * Moves the Ticket to confirm_action through the event, then opens its Gate. Nothing else happens
   * until the human decides. A Ticket already waiting on a Gate is refused.
   */
  async function requestAction(
    key: string,
    event: Event,
    lock: RecordLock,
  ): Promise<ToolEnvelope<GateView>> {
    await lock(key, async (record) => {
      if (record.state.stage === 'confirm_action') {
        throw new ToolFailure('E_INVALID_TRANSITION', `Ticket ${key} already has a Gate pending.`);
      }
      const { state, rowId } = transition(record, event, `${event.type} for ${key}`);
      await commitState(key, record, state, {
        row_id: rowId,
        message: `${event.type} of ${key} waits for the confirm_action Gate.`,
      });
    });
    return gateRequest({ key });
  }

  async function settleStop(
    key: string,
    record: ServerRecord,
    gateRecord: GateRecord,
  ): Promise<GateDecisionView> {
    const reason = gateRecord.note ?? STOP_REASON;
    const stopped = await commitState(
      key,
      record,
      { ...record.state, stopped_reason: reason },
      { row_id: 'G-53', message: `Ticket ${key} stopped: ${reason}` },
    );
    return view(stopped, gateRecord);
  }

  /**
   * A rejected stop returns the Ticket to its Stage. A persona Stage gets a fresh Run, as the old one was
   * cleared; when the rejected decision already issued that Run, it is kept and nothing is issued twice.
   */
  async function settleStopRejected(
    key: string,
    record: ServerRecord,
    gateRecord: GateRecord,
  ): Promise<GateDecisionView> {
    const stageHasRun = Object.values(record.state.runs).some(
      (active) => active.stage === record.state.stage,
    );
    if (stageHasRun) return view(record, gateRecord);
    const run = reissuedRun(record.state.stage, ids, now, bootId);
    if (!run) return view(record, gateRecord);
    const resumed = await commitState(
      key,
      record,
      { ...record.state, runs: { ...record.state.runs, [run.id]: run } },
      { row_id: 'G-56', message: `Stop of ${key} rejected; Run ${run.id} re-issued.` },
    );
    return view(resumed, gateRecord);
  }

  /** A rejected skip of a never-started Ticket takes back its minimal record, so the Ticket is listed again. */
  async function settleSkipRejected(
    key: string,
    record: ServerRecord,
    gateRecord: GateRecord,
    previous: Stage | undefined,
  ): Promise<GateDecisionView> {
    if (previous === 'start') await removeTicketFolder(home, repoId, key);
    return view(record, gateRecord);
  }

  /**
   * An approved restart archives the old record, kept as the stopped Ticket it was, and starts a new
   * record at spec with the same Ticket snapshot. If the branch or the checks fail first, the Ticket
   * returns to stopped and nothing is archived.
   */
  async function settleRestart(
    key: string,
    record: ServerRecord,
    gateRecord: GateRecord,
  ): Promise<GateDecisionView> {
    let baseline: Snapshot;
    try {
      await context.checkCanStart(key);
      baseline = await context.openBranchAndBaseline(key);
    } catch (error) {
      await commitState(
        key,
        record,
        { ...record.state, stage: 'stopped' },
        { row_id: 'G-55', message: `Restart of ${key} not applied: ${messageOf(error)}` },
      );
      throw error;
    }
    await commitState(key, record, { ...record.state, stage: 'stopped' });
    await archiveTicketFolder(home, repoId, key, now());
    const { record: created } = await context.createRecord(key, baseline);
    return view(created, gateRecord);
  }

  async function settleDecision(
    key: string,
    pending: PendingAction,
    gateRecord: GateRecord,
    record: ServerRecord,
  ): Promise<GateDecisionView> {
    const approved = gateRecord.decision === 'approve';
    if (pending.action === 'stop') {
      return approved
        ? settleStop(key, record, gateRecord)
        : settleStopRejected(key, record, gateRecord);
    }
    if (pending.action === 'skip') {
      return approved
        ? view(record, gateRecord)
        : settleSkipRejected(key, record, gateRecord, pending.previous);
    }
    return approved ? settleRestart(key, record, gateRecord) : view(record, gateRecord);
  }

  /** Runs a lifecycle decision under the Ticket's mutex; a failure becomes the tool's typed error. */
  async function settle(
    key: string,
    pending: PendingAction,
    gateRecord: GateRecord,
  ): Promise<ToolEnvelope<GateView>> {
    try {
      const decided = await support.withTicketLock(key, async () => {
        const record = await support.readRecord(key);
        if (!record) {
          throw new ToolFailure(
            'E_RECORD_CORRUPT',
            `Ticket ${key} lost its record during a decision.`,
          );
        }
        return settleDecision(key, pending, gateRecord, record);
      });
      return ok(decided);
    } catch (error) {
      return failureEnvelope(error);
    }
  }

  /** Wraps a B4 gate call: when a confirm_action decision lands for a lifecycle action, it is settled. */
  async function settled(
    key: string | undefined,
    call: () => Promise<ToolEnvelope<GateView>>,
  ): Promise<ToolEnvelope<GateView>> {
    if (key === undefined) return call();
    let pending: PendingAction | undefined;
    try {
      pending = pendingActionOf(await support.readRecord(key));
    } catch (error) {
      return failureEnvelope(error);
    }
    const envelope = await call();
    if (
      pending === undefined ||
      !envelope.ok ||
      !('gate_record' in envelope.data) ||
      envelope.data.gate_record.kind !== 'confirm_action'
    ) {
      return envelope;
    }
    return settle(key, pending, envelope.data.gate_record);
  }

  async function gateRequest(input: unknown): Promise<ToolEnvelope<GateView>> {
    return settled(keyOf(input), () => gate.gate_request(input));
  }

  async function gateConfirm(input: unknown): Promise<ToolEnvelope<GateView>> {
    return settled(keyOf(input), () => gate.gate_confirm(input));
  }

  return {
    stop_ticket: (input: unknown) =>
      conductorCall('stop_ticket', input, KeySchema, ({ key }) =>
        requestAction(key, { type: 'stop_ticket' }, support.withExistingRecord),
      ),
    skip_ticket: (input: unknown) =>
      conductorCall('skip_ticket', input, KeySchema, ({ key }) =>
        requestAction(key, { type: 'skip_ticket' }, support.withTicketRecord),
      ),
    requestRestart: (key: string) =>
      requestAction(
        key,
        { type: 'start_ticket', ticket_key: key, restart: true },
        support.withExistingRecord,
      ),
    gate_request: gateRequest,
    gate_confirm: gateConfirm,
  };
}
