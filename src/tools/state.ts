import { z } from 'zod';
import { decide } from '../engine/decide.js';
import { raiseAskHuman } from '../engine/ask-human.js';
import { withoutRuns } from '../engine/runs.js';
import { resumeTicket } from '../engine/waits.js';
import { DEFAULT_GRAPH } from '../engine/stage-graph.js';
import {
  EffectSchema,
  EventSchema,
  StateSchema,
  type Effect,
  type Run,
  type RunReport,
  type ServerRecord,
  type Stage,
  type State,
  type StatusCode,
  type ToolEnvelope,
} from '../engine/schemas.js';
import {
  discardRefName,
  executeGitEffect,
  GitEffectError,
  pinCapture,
  pinSnapshot,
  pinStartSnapshot,
} from '../git/restore.js';
import type { Repo } from '../git/repo.js';
import {
  diffSnapshots,
  takeSnapshot,
  unattributedChanges,
  type Snapshot,
} from '../git/snapshot.js';
import { appendMemlog, memlogEntryCount } from '../store/append-log.js';
import { claimBoot } from '../store/boot.js';
import {
  JournalRefusedError,
  createJournal,
  type JournalEffect,
  type JournalEffectRequest,
} from '../store/journal.js';
import { getRepoPaths } from '../workspace/paths.js';
import { FAKE_TICKET_KEY, isFakeTicket } from './fake-ticket.js';
import { ok } from './envelope.js';
import { isChainedStage, runChainedStage, type StageRunners } from './chain.js';
import { checkFrozen, reopenStageForChanges } from './freeze.js';
import { validateStep, type ValidateContext } from './validate.js';
import {
  ACKNOWLEDGED_SNAPSHOT,
  BASELINE_SNAPSHOT,
  LAST_END_SNAPSHOT,
  ToolFailure,
  createToolSupport,
  errorResult,
  endSnapshotKey,
  failureEnvelope,
  hasRunId,
  loadSettings,
  newRunId,
  startSnapshotKey,
  unwrapGit,
} from './tool-support.js';

/** Upper bound on tool Stages run in one settle, so a cycle of returned Goals fails closed instead of looping. */
const CHAIN_STEP_LIMIT = 50;

/** The Memlog row id of an Ask Human raised by the freeze check; no Stage Graph row raises it. */
const FREEZE_ROW_ID = 'freeze';
/** The Memlog row id of an Ask Human raised by the attribution check; no Stage Graph row raises it. */
const ATTRIBUTION_ROW_ID = 'attribution';
/** The Memlog row id of a Run an earlier boot issued, discarded and restored at the next start. */
const RECOVERY_ROW_ID = 'boot_recovery';
/** The Stages whose Gate opens only after the unattributed-change check (FR-41). */
const GATE_CHECKED_STAGES: ReadonlySet<Stage> = new Set<Stage>(['spec', 'plan']);

const GetInputSchema = z.object({ key: z.string().min(1), run_id: z.string().optional() }).strict();
/**
 * The Conductor's state_advance names the stored Run Report it applies by `report_run_id`. Status,
 * summary and reason are read from that stored report, so a caller-supplied one is refused by the
 * strict schema. `missing_report` is the Conductor's explicit completion of a Run that stored no
 * report; it is the only way a missing report is ever synthesized, never inferred from state_get.
 * A call that carries `run_id` is a Persona-shaped call and is refused as Conductor-only.
 */
const AdvanceInputSchema = z
  .object({
    key: z.string().min(1),
    report_run_id: z.string().min(1),
    missing_report: z.literal(true).optional(),
  })
  .strict();
/** The reason a synthesized report carries when the Conductor completes a Run without a report. */
const MISSING_REPORT_REASON = 'missing_report';

export interface StateToolsOptions {
  home: string;
  /** The runner calls the server stages make; the real runners when absent. */
  stageRunners?: StageRunners;
  repoId: string;
  bootId: string;
  /**
   * Runs one pending journal effect. Without one, a repository-backed server runs its git effects
   * through `executeGitEffect`; without a repository a pending effect is refused, never marked done.
   */
  executeEffect?: (effect: JournalEffect) => Promise<void>;
  /** Internal test seam: runs after a plan is made and before its journal compare-and-set (never set in production). */
  beforeJournal?: (key: string) => Promise<void>;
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

/** A plan the journal commits under compare-and-set against `base`, the record it was planned on. */
/** A Run's end Snapshot tree, pinned only once the transition that names it is durable. */
interface RunPin {
  readonly runId: string;
  readonly tree: string;
}

interface JournalPlan {
  base: ServerRecord;
  record: ServerRecord;
  requests: JournalEffectRequest[];
  pins: readonly RunPin[];
}

/**
 * The rows a Run's recovery journals, or the post-end stop: when changes landed after the Run's
 * recorded end, nothing is restored and the edits are kept for the human.
 */
interface RecoveryPlan {
  requests: JournalEffectRequest[];
  pins: RunPin[];
  unattributed?: { snapshot: Snapshot; changed: string[] };
}

/** An advance either finishes here, or first journals a Run's discard and restore and then decides again. */
type AdvancePlan =
  | { kind: 'done'; envelope: ToolEnvelope<{ state: State }> }
  /** A Run report was applied now; the tool Stages it reaches are then run by the server. */
  | { kind: 'advanced'; envelope: ToolEnvelope<{ state: State }> }
  | {
      kind: 'recover';
      /** The record as read under the mutex; the commit fails closed if it changed by then. */
      base: ServerRecord;
      /** The record to journal: `base`, plus a Conductor-completed report when one was synthesized. */
      record: ServerRecord;
      requests: JournalEffectRequest[];
      pins: readonly RunPin[];
    };

async function refuseUnregisteredEffect(effect: JournalEffect): Promise<void> {
  throw new Error(`No executor is registered for pending effect "${effect.kind}".`);
}

/** Runs one journaled git effect; a git failure keeps its typed code, and the row stays pending. */
async function executeRecovery(repo: Repo, effect: JournalEffect): Promise<void> {
  try {
    await executeGitEffect(repo, effect);
  } catch (error) {
    if (error instanceof GitEffectError) throw new ToolFailure(error.code, error.message);
    throw error;
  }
}

function gateForStage(state: State): string | undefined {
  return Object.entries(DEFAULT_GRAPH.gates).find(([, gate]) => gate?.stage === state.stage)?.[0];
}

/** The Run the current Stage waits on: its active Run in the runs map, if one is active. */
function activeRunOf(state: State): Run | undefined {
  return Object.values(state.runs).find((run) => run.stage === state.stage);
}

/** Whether a journaled row already plans the discard and restore of this Run's work. */
function isPlanned(record: ServerRecord, runId: string): boolean {
  return record.pending.some((effect) => 'payload' in effect && effect.payload.run_id === runId);
}

/** A completed gate Run leaves the map when its status 0 opens the Stage's Gate (the Stage stays). */
function completedGateRun(state: State, runId: string, status: StatusCode): State | undefined {
  const run = Object.hasOwn(state.runs, runId) ? state.runs[runId] : undefined;
  if (run === undefined || run.stage !== state.stage) return undefined;
  if (status !== 0 || !gateForStage(state)) return undefined;
  return { ...state, runs: withoutRuns(state.runs, (candidate) => candidate.id === runId) };
}

export function createStateTools(options: StateToolsOptions) {
  const support = createToolSupport(options);
  const now = options.now ?? (() => new Date().toISOString());
  const ids = options.ids ?? newRunId;
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const repo = options.repo;
  const pathsForTicket = (key: string) => getRepoPaths(options.home, options.repoId, key);
  // The journal takes the Ticket mutex itself, so it is always called outside a Ticket transaction.
  const journal = createJournal({
    home: options.home,
    repoId: options.repoId,
    execute:
      options.executeEffect ??
      (repo === undefined
        ? refuseUnregisteredEffect
        : (effect: JournalEffect) => executeRecovery(repo, effect)),
    memlogPath: (key) => pathsForTicket(key).memlog,
  });

  const commitOrFail = support.commitRecord;
  const logToolCall = support.logToolCall;
  /** The validate Stage's context; without a repository (FAKE-1) the Stage is never reached. */
  const validateContext: ValidateContext | undefined =
    repo === undefined
      ? undefined
      : {
          root: workspaceRoot,
          home: options.home,
          repoId: options.repoId,
          repo,
          bootId: options.bootId,
          now,
          ids,
        };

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
    const raised = raiseAskHuman(
      StateSchema.parse(record.state),
      'unattributed_change',
      DEFAULT_GRAPH,
    );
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
   * A Run is served once: its start Snapshot is taken after the attribution check, then pinned under
   * its Run id before the Persona receives the directive. An unattributed change raises Ask Human
   * instead, and the Run is not served.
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
    if (repo !== undefined) {
      unwrapGit(await pinStartSnapshot(repo, key, run.id, attribution.snapshot.id));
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
   * Serves the Runs a validate step hands out: each is served (its start Snapshot pinned) in order, and one
   * directive names them all. An unattributed change stops the step with its Ask Human directive instead.
   */
  async function serveValidateRuns(
    key: string,
    record: ServerRecord,
    runs: readonly Run[],
  ): Promise<{ record: ServerRecord; effect: Effect }> {
    let current = record;
    for (const run of runs) {
      const served = await serveRun(key, current, run);
      if (served.effect.type !== 'run_persona') return served;
      current = served.record;
    }
    const [only] = runs;
    const effect = EffectSchema.parse(
      runs.length === 1 && only !== undefined
        ? { type: 'run_persona', run: only }
        : { type: 'run_personas', runs },
    );
    return { record: current, effect };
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

  /** The Runs an earlier server boot issued, each judged by its own boot identity (AD-19). */
  function staleRunsOf(record: ServerRecord): Run[] {
    return Object.values(record.state.runs).filter((run) => run.boot_id !== options.bootId);
  }

  /**
   * The discard and restore a Run's work needs: its end Snapshot is pinned before any row is journaled,
   * the discard ref names that tree, and the restore names only the Run's own Snapshot delta.
   * Without a repository there is no work to journal.
   */
  async function recoveryPlan(
    key: string,
    record: ServerRecord,
    runs: readonly Run[],
  ): Promise<RecoveryPlan> {
    if (repo === undefined || runs.length === 0) return { requests: [], pins: [] };
    const current = unwrapGit(await takeSnapshot(repo, { now }));
    const requests: JournalEffectRequest[] = [];
    const pins: RunPin[] = [];
    for (const run of runs) {
      const start = record.snapshots[startSnapshotKey(run.id)];
      if (start?.id === undefined) {
        throw new ToolFailure(
          'E_RECORD_CORRUPT',
          `Run ${run.id} has no start Snapshot, so its work cannot be restored.`,
        );
      }
      // Post-end guard: changes after the Run's recorded end are not the Run's; nothing is restored.
      const recordedEnd = record.snapshots[endSnapshotKey(run.id)];
      if (recordedEnd?.id !== undefined && recordedEnd.id !== current.id) {
        const changed = unwrapGit(await unattributedChanges(repo, current.id, recordedEnd.id));
        return { requests: [], pins: [], unattributed: { snapshot: current, changed } };
      }
      // A Run with no recorded end has its whole window captured; the limitation line is written at the
      // durable commit that follows, never during planning, so a refused plan leaves the Memlog as it was.
      // The capture pin is written now, before the journal commit and before any effect: the tree is durable
      // and reachable through a crash. It is named by its tree, so a refused plan's capture never blocks a retry
      // on a changed tree. The canonical end pin follows the durable commit (journalPlan).
      unwrapGit(await pinCapture(repo, key, run.id, current.id));
      pins.push({ runId: run.id, tree: current.id });
      const paths = unwrapGit(await diffSnapshots(repo, start.id, current.id));
      requests.push({
        kind: 'discard_ref',
        payload: { run_id: run.id, tree: current.id, ref: discardRefName(key, run.id) },
      });
      requests.push({
        kind: 'restore_snapshot',
        payload: { run_id: run.id, snapshot: start.id, paths },
      });
    }
    return { requests, pins };
  }

  /** Raises unattributed_change for changes made after a Run's recorded end, keeping every edit. */
  async function stopAfterEnd(
    key: string,
    record: ServerRecord,
    found: { snapshot: Snapshot; changed: string[] },
  ): Promise<void> {
    const stop = await raiseUnattributed(key, record, found.snapshot, found.changed);
    await commitOrFail(key, stop.record);
  }

  /**
   * Applies the engine's resume decision once the discard and restore of the earlier boot's Runs are
   * durable. The engine (resumeTicket) owns the rule: it removes only the old boot's Runs, keeps a
   * pending wait with no fresh Run, and issues one fresh Run when the Stage needs it. The fresh Run id
   * is drawn exactly once, here.
   */
  /**
   * The limitation line for a Run whose window has no recorded end: all of its window was captured under
   * its Discard Ref before the restore. Written only at a durable commit that follows the restore.
   */
  async function recordNoEndLimitation(
    key: string,
    record: ServerRecord,
    runId: string,
  ): Promise<void> {
    if (repo === undefined || record.snapshots[endSnapshotKey(runId)] !== undefined) return;
    await appendMemlog(pathsForTicket(key).memlog, {
      timestamp: now(),
      row_id: RECOVERY_ROW_ID,
      message: `Run ${runId} has no recorded end Snapshot: its whole window, including changes made outside the Run, was captured under its Discard Ref before the restore.`,
    });
  }

  async function finalizeRecovery(key: string, record: ServerRecord): Promise<void> {
    const resumed = resumeTicket(StateSchema.parse(record.state), {
      boot_id: options.bootId,
      fresh_run_id: ids(),
    });
    const memlog = pathsForTicket(key).memlog;
    for (const runId of resumed.discarded_run_ids ?? []) {
      await appendMemlog(memlog, {
        timestamp: now(),
        row_id: RECOVERY_ROW_ID,
        message: `Discarded Run ${runId} of an earlier boot; its work is restored.`,
      });
      await recordNoEndLimitation(key, record, runId);
    }
    await commitOrFail(key, {
      ...record,
      boot_id: options.bootId,
      state: resumed.state,
      memlog_entries: await memlogEntryCount(memlog),
    });
  }

  /**
   * Settles the Runs an earlier boot issued before anything else is decided. Their discard and restore
   * are pinned and journaled first, and only after the journal has executed them are the old Runs
   * removed and one fresh Run issued. A crash at any point leaves the old Runs in the record, so the
   * next start repeats the same steps.
   */
  async function recoverPreviousBoot(key: string): Promise<void> {
    const planned = await support.withTicketRecord(key, async (record) => {
      const stale = staleRunsOf(record);
      if (stale.length === 0) return undefined;
      const unplanned = stale.filter((run) => !isPlanned(record, run.id));
      const recovery = await recoveryPlan(key, record, unplanned);
      if (recovery.unattributed) {
        // Stale Runs leave with the stop; no restore runs and no fresh Run is issued until a human decides.
        const withoutStale: ServerRecord = {
          ...record,
          state: {
            ...StateSchema.parse(record.state),
            runs: withoutRuns(record.state.runs, (run) => run.boot_id !== options.bootId),
          },
        };
        await stopAfterEnd(key, withoutStale, recovery.unattributed);
        return undefined;
      }
      if (recovery.requests.length > 0) {
        return { record, base: record, requests: recovery.requests, pins: recovery.pins };
      }
      await finalizeRecovery(key, record);
      return undefined;
    });
    if (planned === undefined) return;
    await journalPlan(key, planned);
    await recoverPreviousBoot(key);
  }

  /**
   * Journals a plan under compare-and-set: the stored record must still be the one it was planned on.
   * A changed record is refused by the journal with nothing written and nothing executed.
   */
  async function journalPlan(key: string, plan: JournalPlan): Promise<void> {
    await options.beforeJournal?.(key);
    try {
      await journal.commitTransition(key, plan.record, plan.requests, plan.base);
    } catch (error) {
      if (error instanceof JournalRefusedError) throw new ToolFailure(error.code, error.message);
      throw error;
    }
    // The canonical end pin follows the durable commit and the effects it ran. Protection before the effects is
    // the capture pin written at planning; this pin only records the Run's end tree after the fact.
    if (repo !== undefined) {
      for (const pin of plan.pins) {
        unwrapGit(await pinSnapshot(repo, key, pin.runId, 'end', pin.tree));
      }
    }
  }

  /**
   * Stores the settled envelope as the advance's response, so an identical replay answers with the State the
   * first call returned (after the tool Stages), not the State before them. Only the response changes.
   */
  async function recordSettledAdvance(
    key: string,
    runId: string,
    envelope: ToolEnvelope<{ state: State }>,
  ): Promise<void> {
    await support.withTicketRecord(key, async (record) => {
      const last = record.last_advance;
      if (last?.run_id !== runId) return;
      await commitOrFail(key, { ...record, last_advance: { ...last, envelope } });
    });
  }

  /** The State after the tool Stages have run: a fresh advance answers with where the Ticket now stands. */
  async function settledState(
    key: string,
    fallback: ToolEnvelope<{ state: State }>,
  ): Promise<ToolEnvelope<{ state: State }>> {
    const record = await support.readRecord(key);
    return record === undefined ? fallback : ok({ state: StateSchema.parse(record.state) });
  }

  async function getDirective(key: string): Promise<ToolEnvelope<Directive>> {
    await journal.resumePending(key);
    await recoverPreviousBoot(key);
    await settleTools(key);
    return support.withTicketRecord(key, async (stored) => {
      const record = claimBoot(stored, options.bootId);
      const frozen = await freezeStop(key, record);
      if (frozen) {
        if (frozen.record !== stored) await commitOrFail(key, frozen.record);
        return ok(frozen.effect);
      }
      const state = StateSchema.parse(record.state);
      // The validate Stage dispatches and hands out its parallel Runs itself, so a Ticket there never falls through.
      if (state.stage === 'validate' && validateContext !== undefined) {
        const step = await validateStep(validateContext, key, record);
        const issued: ServerRecord = {
          ...record,
          state: step.state,
          review_bundles: step.review_bundles ?? record.review_bundles,
          ...(step.synthesizer_attempts === undefined
            ? {}
            : { synthesizer_attempts: step.synthesizer_attempts }),
        };
        if (step.runs.length === 0) {
          // A checkpoint raised Ask Human and no Run is left to serve: the Ticket's directive is that Gate.
          await commitOrFail(key, {
            ...issued,
            memlog_entries: await memlogEntryCount(pathsForTicket(key).memlog),
          });
          const gate = nextEffect(step.state);
          return gate ? ok(gate) : errorResult('E_INVALID_TRANSITION', 'No effect is available.');
        }
        const served = await serveValidateRuns(key, issued, step.runs);
        await commitOrFail(key, {
          ...served.record,
          memlog_entries: await memlogEntryCount(pathsForTicket(key).memlog),
        });
        return ok(served.effect);
      }
      const active = activeRunOf(state);
      if (active) {
        const served = await serveRun(key, record, active);
        if (served.record !== stored) await commitOrFail(key, served.record);
        return ok(served.effect);
      }
      const decision = decide(
        state,
        EventSchema.parse({ type: 'start_ticket', ticket_key: key }),
        DEFAULT_GRAPH,
        { now: now(), ids, boot_id: options.bootId },
      );
      if (!decision.error && decision.row_id) {
        const effect = decision.effects[0];
        if (!effect) return errorResult('E_INVALID_TRANSITION', 'Stage Graph produced no effect.');
        if (effect.type === 'run_persona') {
          await appendMemlog(pathsForTicket(key).memlog, {
            timestamp: now(),
            row_id: decision.row_id,
            message: `Started ${effect.run.stage} Run ${effect.run.id}.`,
          });
        }
        // A Run is served, with its start Snapshot pinned, before its directive leaves the server.
        const issued: ServerRecord = { ...record, state: decision.state };
        const served =
          effect.type === 'run_persona'
            ? await serveRun(key, issued, effect.run)
            : { record: issued, effect };
        await commitOrFail(key, {
          ...served.record,
          memlog_entries: await memlogEntryCount(pathsForTicket(key).memlog),
        });
        return ok(served.effect);
      }
      if (record !== stored) await commitOrFail(key, record);
      const effect = nextEffect(state);
      return effect ? ok(effect) : errorResult('E_INVALID_TRANSITION', 'No effect is available.');
    });
  }

  function nextEffect(state: State): Effect | undefined {
    const active = activeRunOf(state);
    if (active) return EffectSchema.parse({ type: 'run_persona', run: active });
    const reason = state.waits[0];
    if (reason === 'ci_running') return EffectSchema.parse({ type: 'wait', reason });
    if (reason === 'ask_human') {
      // The Ask Human names its reason, so its Gate can be requested with it.
      return EffectSchema.parse({
        type: 'open_gate',
        kind: 'ask_human',
        ...(state.ask_reason === undefined ? {} : { reason: state.ask_reason }),
      });
    }
    if (reason) {
      return EffectSchema.parse({ type: 'open_gate', kind: reason.slice(5) });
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

  /**
   * Plans one advance under the Ticket mutex. A Run that is not active is answered from the last
   * advance (an identical replay) or refused. A failed or blocked Run with a start Snapshot first
   * journals its discard and restore; otherwise the stored report is applied through the engine.
   */
  async function planAdvance(
    key: string,
    record: ServerRecord,
    runId: string,
    missingReport: boolean,
  ): Promise<AdvancePlan> {
    if (record.boot_id !== options.bootId) {
      return {
        kind: 'done',
        envelope: errorResult('E_STALE_RUN', 'The Ticket record belongs to another server boot.'),
      };
    }
    const run = Object.hasOwn(record.state.runs, runId) ? record.state.runs[runId] : undefined;
    if (run === undefined) {
      const replay = record.last_advance;
      if (replay?.run_id === runId) {
        return { kind: 'done', envelope: replay.envelope as ToolEnvelope<{ state: State }> };
      }
      return {
        kind: 'done',
        envelope: errorResult('E_STALE_RUN', 'The Run is not active for this Ticket.'),
      };
    }
    const stored = Object.hasOwn(record.run_reports, runId) ? record.run_reports[runId] : undefined;
    // A Conductor completion may name only a Run with no report, or one already completed this way.
    if (missingReport && stored !== undefined && stored.reason !== MISSING_REPORT_REASON) {
      return {
        kind: 'done',
        envelope: errorResult(
          'E_INVALID_TRANSITION',
          `Run ${runId} already has a stored Run Report; missing_report does not apply.`,
        ),
      };
    }
    if (stored === undefined && !missingReport) {
      return {
        kind: 'done',
        envelope: errorResult(
          'E_INVALID_TRANSITION',
          `Run ${runId} has no stored Run Report; its Persona must report it first, or the Conductor must complete it with missing_report.`,
        ),
      };
    }
    // The Conductor's completion is recorded as the Run's status 1 report, so the engine routes it as
    // a failed Goal Phase (FR45); it is stored with the recovery so a refused report leaves no trace.
    const report: RunReport = stored ?? {
      run_id: runId,
      stage: run.stage,
      persona: run.persona,
      status: 1 as const,
      reason: MISSING_REPORT_REASON,
    };
    const completionRecord: ServerRecord =
      stored === undefined
        ? { ...record, run_reports: { ...record.run_reports, [runId]: report } }
        : record;

    const frozen = await freezeStop(key, record);
    if (frozen) {
      if (frozen.record !== record) await commitOrFail(key, frozen.record);
      return {
        kind: 'done',
        envelope: errorResult(
          'E_INVALID_TRANSITION',
          'An approved artifact or the configuration changed; the Run report was not applied. Call state_get for the Ask Human directive.',
        ),
      };
    }

    const reportState = StateSchema.parse(record.state);
    const event = EventSchema.parse({
      type: 'run_report',
      run_id: runId,
      status: report.status,
      ...(report.summary === undefined ? {} : { summary: report.summary }),
      ...(report.reason === undefined ? {} : { reason: report.reason }),
      ...(report.failure === undefined ? {} : { failure: report.failure }),
    });
    // The report is judged before any work is restored: a refused report leaves the Run's work alone.
    const decision = decide(reportState, event, DEFAULT_GRAPH, {
      now: now(),
      ids,
      boot_id: options.bootId,
    });
    const completed = decision.error
      ? completedGateRun(reportState, runId, report.status)
      : undefined;
    if ((!decision.row_id || decision.error) && !completed) {
      return {
        kind: 'done',
        envelope: errorResult(
          decision.error?.code ?? 'E_INVALID_TRANSITION',
          decision.error?.message ?? 'Cannot advance State.',
        ),
      };
    }

    if (report.status !== 0 && repo !== undefined && !isPlanned(record, runId)) {
      const recovery = await recoveryPlan(key, record, [run]);
      if (recovery.unattributed) {
        await stopAfterEnd(key, completionRecord, recovery.unattributed);
        return {
          kind: 'done',
          envelope: errorResult(
            'E_INVALID_TRANSITION',
            `Changes were made after Run ${runId} ended; Ask Human unattributed_change was raised and nothing was restored. Changed: ${recovery.unattributed.changed.join(', ')}.`,
          ),
        };
      }
      return {
        kind: 'recover',
        base: record,
        record: completionRecord,
        requests: recovery.requests,
        pins: recovery.pins,
      };
    }

    const nextState = completed ?? decision.state;
    const envelope = ok({ state: nextState });
    if (decision.row_id) {
      await appendMemlog(pathsForTicket(key).memlog, {
        timestamp: now(),
        row_id: decision.row_id,
        message: `Reported ${report.status} for ${runId}; State is ${nextState.stage}.`,
      });
    }
    if (report.status !== 0 && isPlanned(record, runId)) {
      await recordNoEndLimitation(key, record, runId);
    }
    await commitOrFail(key, {
      ...completionRecord,
      state: nextState,
      last_advance: { run_id: runId, status: report.status, envelope },
      memlog_entries: await memlogEntryCount(pathsForTicket(key).memlog),
    });
    return { kind: 'advanced', envelope };
  }

  /**
   * Runs the tool Stages the Ticket has reached, one at a time, until a Persona, Gate, wait or the B7
   * boundary is next. Each step runs its stage and applies the event it returns under the Ticket mutex.
   * A stage that cannot run is a typed failure; the Ticket stays where it is and state_get retries it.
   */
  async function settleTools(key: string): Promise<void> {
    for (let step = 0; step < CHAIN_STEP_LIMIT; step += 1) {
      const moved = await support.withTicketRecord(key, async (stored) => {
        const record = claimBoot(stored, options.bootId);
        const state = StateSchema.parse(record.state);
        if (!isChainedStage(state.stage)) return false;
        const frozen = await freezeStop(key, record);
        if (frozen) {
          await commitOrFail(key, frozen.record);
          return false;
        }
        const outcome = await runChainedStage(
          state.stage,
          workspaceRoot,
          key,
          record,
          await loadSettings(workspaceRoot),
          options.stageRunners,
        );
        const decision = decide(state, outcome.event, DEFAULT_GRAPH, {
          now: now(),
          ids,
          boot_id: options.bootId,
        });
        if (decision.error || !decision.row_id) {
          throw new ToolFailure(
            decision.error?.code ?? 'E_INVALID_TRANSITION',
            decision.error?.message ?? 'No Stage Graph row matched the tool result.',
          );
        }
        const memlog = pathsForTicket(key).memlog;
        await appendMemlog(memlog, {
          timestamp: now(),
          row_id: decision.row_id,
          message: `${outcome.summary} State is ${decision.state.stage}.`,
        });
        await commitOrFail(key, {
          ...record,
          state: decision.state,
          memlog_entries: await memlogEntryCount(memlog),
          ...(outcome.pending === undefined ? {} : { pending_triage: outcome.pending }),
        });
        return true;
      });
      if (!moved) return;
    }
    throw new ToolFailure(
      'E_INVALID_TRANSITION',
      `The Ticket's tool Stages did not settle within ${CHAIN_STEP_LIMIT} steps; call state_get.`,
    );
  }

  async function advanceState(
    key: string,
    runId: string,
    missingReport: boolean,
  ): Promise<ToolEnvelope<{ state: State }>> {
    await journal.resumePending(key);
    await recoverPreviousBoot(key);
    const plan = await support.withTicketRecord(key, (record) =>
      planAdvance(key, record, runId, missingReport),
    );
    if (plan.kind === 'done') return plan.envelope;
    if (plan.kind === 'advanced') {
      await settleTools(key);
      const settled = await settledState(key, plan.envelope);
      await recordSettledAdvance(key, runId, settled);
      return settled;
    }
    // The discard and restore are journaled under compare-and-set and executed before the Run is
    // decided again. A record changed since planning is refused with nothing written or executed.
    try {
      await journalPlan(key, plan);
    } catch (error) {
      if (error instanceof ToolFailure) {
        return errorResult(
          error.code,
          `${error.message} Nothing was journaled; call state_get and retry.`,
        );
      }
      throw error;
    }
    return advanceState(key, runId, missingReport);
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
      // A Persona's call names its Run with run_id; the Conductor's names a stored report instead.
      if (hasRunId(input))
        envelope = errorResult('E_NOT_AUTHORIZED', 'state_advance is Conductor-only.');
      else if (!parsed.success)
        envelope = errorResult('E_INVALID_TRANSITION', 'Invalid state_advance input.');
      else if (!(await isServedTicket(key)))
        envelope = errorResult('E_INVALID_TRANSITION', `Unknown Ticket ${key}.`);
      else
        envelope = await advanceState(
          key,
          parsed.data.report_run_id,
          parsed.data.missing_report === true,
        );
    } catch (error) {
      envelope = failureEnvelope(error);
    }
    await logToolCall(key, 'state_advance', envelope);
    return envelope;
  }

  return { state_get, state_advance, raiseBeforeGate };
}
