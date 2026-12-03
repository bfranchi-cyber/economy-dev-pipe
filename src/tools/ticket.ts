import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { decide } from '../engine/decide.js';
import { DEFAULT_GRAPH } from '../engine/stage-graph.js';
import {
  TicketKeySchema,
  TicketSnapshotSchema,
  type Effect,
  type ServerRecord,
  type Stage,
  type ToolEnvelope,
} from '../engine/schemas.js';
import type { Environment } from '../run/env-profiles.js';
import { createGitRunner } from '../git/git.js';
import { pinStartSnapshot } from '../git/restore.js';
import { createRepo, type Repo } from '../git/repo.js';
import { takeSnapshot, type Snapshot } from '../git/snapshot.js';
import type { TicketSource } from '../remote/jira.js';
import { appendMemlog, memlogEntryCount, reconcileMemlog } from '../store/append-log.js';
import type { FileLayer } from '../store/file-layer.js';
import { calculateConfigDigest } from '../workspace/config-digest.js';
import { readDocument, writeDocument } from '../workspace/documents.js';
import { getRepoPaths } from '../workspace/paths.js';
import { ok } from './envelope.js';
import { createCommitTools } from './commit.js';
import {
  createGateTools,
  type GateDecisionView,
  type GateToolsOptions,
  type PendingGateView,
} from './gate.js';
import { createLifecycleTools } from './lifecycle.js';
import { createStateTools, type Directive, type StateToolsOptions } from './state.js';
import type { StageRunners } from './chain.js';
import { listTicketKeys } from './ticket-folders.js';
import {
  BASELINE_SNAPSHOT,
  ToolFailure,
  conductorCall,
  createToolSupport,
  errorResult,
  failureEnvelope,
  hasRunId,
  inputKey,
  initialRecord,
  loadSettings,
  startSnapshotKey,
  unwrapGit,
  type ToolSupport,
} from './tool-support.js';

const StartInputSchema = z
  .object({ key: TicketKeySchema.optional(), restart: z.boolean().optional() })
  .strict();
const ListInputSchema = z.object({}).strict();

const TERMINAL_STAGES: ReadonlySet<Stage> = new Set<Stage>(['done', 'skipped', 'stopped']);

export type TicketGateOptions = Pick<
  GateToolsOptions,
  'elicit' | 'capabilities' | 'toolConfirmation'
>;
export type GateTools = ReturnType<typeof createGateTools>;

/**
 * Two interposition points a test uses to simulate a concurrent writer and a crash. They are not a production
 * permission path: the server never sets them, and they change no rule, only when a test may act.
 */
export interface InternalSeams {
  /** Runs after a plan is made and before its journal commit, so a test can change the record it compares. */
  beforeJournal?: (key: string) => Promise<void>;
  /** Replaces effect execution, so a test can stop the server after the journal row is durable. */
  executeEffect?: (
    effect: Parameters<NonNullable<StateToolsOptions['executeEffect']>>[0],
  ) => Promise<void>;
}

export interface TicketToolsOptions {
  home: string;
  /** Injected runner calls for the server stages (tests only); the real runners when absent. */
  stageRunners?: StageRunners;
  /** Internal test seams at the journal's compare-and-set and effect execution; absent in production. */
  internal?: InternalSeams;
  repoId: string;
  bootId: string;
  /** The repository whose working tree, Feature Branches, config and Ticket Workspace are used. */
  workspaceRoot: string;
  source: TicketSource;
  /** The environment git runs with (identity, global config); defaults to the process environment. */
  gitEnvironment?: Environment;
  /** The host's human channel for Gates (elicitation, or the gate_confirm tool when absent). */
  gate?: TicketGateOptions;
  now?: () => string;
  ids?: () => string;
  fileLayer?: FileLayer;
}

export interface ListedTicket {
  key: string;
  summary: string;
  /** `active` is the repo's one Ticket between spec and a terminal Stage; `new` has no record yet. */
  status: 'active' | 'new';
}

export interface TicketListing {
  tickets: ListedTicket[];
}

export type StartResult = Directive | TicketListing | PendingGateView | GateDecisionView;

/**
 * What the lifecycle and start tools share: the repository, the record store, the Gate tools, and the
 * start steps. Built once by createTicketTools; the lifecycle module only calls these.
 */
export interface TicketContext {
  readonly home: string;
  readonly repoId: string;
  /** The server boot that issues any Run a lifecycle decision creates. */
  readonly bootId: string;
  readonly workspaceRoot: string;
  readonly fileLayer: FileLayer | undefined;
  readonly now: () => string;
  readonly ids: () => string;
  readonly support: ToolSupport;
  readonly gate: GateTools;
  /** Refuses (E_TICKET_ACTIVE, E_TREE_DIRTY) when another Ticket is active or the tree is dirty. */
  checkCanStart(key: string): Promise<void>;
  /** Checks out or creates the Feature Branch and takes the baseline Snapshot. */
  openBranchAndBaseline(key: string): Promise<Snapshot>;
  /** Writes a Ticket's first record: State at spec with its Run, the baseline and the config digest. */
  createRecord(
    key: string,
    baseline: Snapshot,
  ): Promise<{ record: ServerRecord; directive: Effect }>;
}

/** Active between spec and a terminal Stage; a minimal skip record waiting on its Gate is not. */
function isActiveRecord(record: ServerRecord): boolean {
  const { stage, pending_action: pendingAction, previous_stage: previous } = record.state;
  if (stage === 'start' || TERMINAL_STAGES.has(stage)) return false;
  return !(stage === 'confirm_action' && pendingAction === 'skip' && previous === 'start');
}

/** Creates the Conductor-only Ticket tools: the listing, start_ticket, the lifecycle tools and State. */
export function createTicketTools(options: TicketToolsOptions) {
  const { home, repoId, bootId, workspaceRoot: root, fileLayer } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const ids = options.ids ?? (() => `R-${randomUUID()}`);
  const gitRunner = createGitRunner(
    options.gitEnvironment === undefined ? {} : { environment: options.gitEnvironment },
  );
  const repo: Repo = createRepo(root, gitRunner);
  const sharedOptions = {
    home,
    repoId,
    bootId,
    workspaceRoot: root,
    now,
    ...(fileLayer === undefined ? {} : { fileLayer }),
  };
  const support = createToolSupport(sharedOptions);
  const gate = createGateTools({ ...sharedOptions, ...options.gate });
  const stateTools = createStateTools({
    home,
    repoId,
    bootId,
    workspaceRoot: root,
    ...(options.stageRunners === undefined ? {} : { stageRunners: options.stageRunners }),
    ...(options.internal?.beforeJournal === undefined
      ? {}
      : { beforeJournal: options.internal.beforeJournal }),
    ...(options.internal?.executeEffect === undefined
      ? {}
      : { executeEffect: options.internal.executeEffect }),
    repo,
    now,
    ids,
  });
  const commitTools = createCommitTools({ ...sharedOptions, repo });

  async function findActiveTicket(exceptKey?: string): Promise<string | undefined> {
    for (const key of await listTicketKeys(home, repoId)) {
      if (key === exceptKey) continue;
      const record = await support.readRecord(key);
      if (record && isActiveRecord(record)) return key;
    }
    return undefined;
  }

  async function checkCanStart(key: string): Promise<void> {
    const active = await findActiveTicket(key);
    if (active !== undefined) {
      throw new ToolFailure(
        'E_TICKET_ACTIVE',
        `Ticket ${active} is active; finish or stop it before starting ${key}.`,
      );
    }
    unwrapGit(await repo.checkCleanTree());
  }

  async function openBranchAndBaseline(key: string): Promise<Snapshot> {
    const config = await loadSettings(root);
    unwrapGit(await repo.ensureFeatureBranch(key, config.git.base));
    return unwrapGit(await takeSnapshot(repo, { now }));
  }

  async function createRecord(
    key: string,
    baseline: Snapshot,
  ): Promise<{ record: ServerRecord; directive: Effect }> {
    const memlog = getRepoPaths(home, repoId, key).memlog;
    await reconcileMemlog(memlog, 0, fileLayer);
    const initial: ServerRecord = {
      ...initialRecord(bootId),
      config_digest: await calculateConfigDigest(root),
      snapshots: { [BASELINE_SNAPSHOT]: baseline },
    };
    const decision = decide(
      initial.state,
      { type: 'start_ticket', ticket_key: key },
      DEFAULT_GRAPH,
      { now: now(), ids, boot_id: bootId },
    );
    const effect = decision.effects[0];
    if (decision.error || !decision.row_id || effect?.type !== 'run_persona') {
      throw new ToolFailure(
        decision.error?.code ?? 'E_INVALID_TRANSITION',
        decision.error?.message ?? 'Starting the Ticket did not issue a Run.',
      );
    }
    await appendMemlog(
      memlog,
      {
        timestamp: now(),
        row_id: decision.row_id,
        message: `Started ${key} at ${decision.state.stage} with Run ${effect.run.id}.`,
      },
      fileLayer,
    );
    // The first Run starts from the baseline: nothing has changed since start_ticket took it. The
    // baseline is pinned before the record that issues the Run is committed.
    unwrapGit(await pinStartSnapshot(repo, key, effect.run.id, baseline.id));
    const record = await support.commitRecord(key, {
      ...initial,
      state: decision.state,
      snapshots: { ...initial.snapshots, [startSnapshotKey(effect.run.id)]: baseline },
      memlog_entries: await memlogEntryCount(memlog, fileLayer),
    });
    return { record, directive: effect };
  }

  const context: TicketContext = {
    home,
    repoId,
    bootId,
    workspaceRoot: root,
    fileLayer,
    now,
    ids,
    support,
    gate,
    checkCanStart,
    openBranchAndBaseline,
    createRecord,
  };
  const lifecycle = createLifecycleTools(context);

  async function summaryOf(key: string): Promise<string> {
    const bytes = await readDocument(root, key, 'ticket.json', { fileLayer });
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    return TicketSnapshotSchema.parse(parsed).summary;
  }

  async function ticketListing(): Promise<ToolEnvelope<TicketListing>> {
    const config = await loadSettings(root);
    const remote = await options.source.listTickets(config.jira.jql);
    if (!remote.ok) return remote;
    const known = new Set(await listTicketKeys(home, repoId));
    const active = await findActiveTicket();
    const tickets: ListedTicket[] = [];
    if (active !== undefined) {
      tickets.push({ key: active, summary: await summaryOf(active), status: 'active' });
    }
    for (const ticket of remote.data) {
      if (!known.has(ticket.key)) {
        tickets.push({ key: ticket.key, summary: ticket.summary, status: 'new' });
      }
    }
    return ok({ tickets });
  }

  /** A repeat start of the active Ticket resumes it; any other Ticket with a record is refused. */
  async function resumeOrRefuse(
    key: string,
    record: ServerRecord,
  ): Promise<ToolEnvelope<StartResult>> {
    if (isActiveRecord(record)) return stateTools.state_get({ key });
    return errorResult(
      'E_INVALID_TRANSITION',
      `Ticket ${key} is at ${record.state.stage} and cannot be started; ` +
        'use restart to start a stopped Ticket.',
    );
  }

  /**
   * Starts a new Ticket. Order: refusals (active Ticket, dirty tree), then Jira, then the Feature
   * Branch and baseline, then ticket.json and the record. A Jira failure creates nothing.
   */
  async function startTicket(key: string): Promise<ToolEnvelope<StartResult>> {
    const existing = await support.readRecord(key);
    if (existing) return resumeOrRefuse(key, existing);
    return support.withTicketLock(key, async (): Promise<ToolEnvelope<StartResult>> => {
      if (await support.readRecord(key)) {
        return errorResult(
          'E_INVALID_TRANSITION',
          `Ticket ${key} was started by another call; call state_get to resume it.`,
        );
      }
      await checkCanStart(key);
      const fetched = await options.source.getTicket(key);
      if (!fetched.ok) return errorResult(fetched.error.code, fetched.error.message);
      const baseline = await openBranchAndBaseline(key);
      const snapshotText = `${JSON.stringify(fetched.data, null, 2)}\n`;
      await writeDocument(
        root,
        key,
        'ticket.json',
        snapshotText,
        fileLayer === undefined ? {} : { fileLayer },
      );
      const { directive } = await createRecord(key, baseline);
      return ok(directive);
    });
  }

  function ticket_list(input: unknown): Promise<ToolEnvelope<TicketListing>> {
    return conductorCall('ticket_list', input, ListInputSchema, () => ticketListing());
  }

  function start_ticket(input: unknown): Promise<ToolEnvelope<StartResult>> {
    return conductorCall(
      'start_ticket',
      input,
      StartInputSchema,
      async (parsed): Promise<ToolEnvelope<StartResult>> => {
        if (parsed.key === undefined) {
          if (parsed.restart === true) {
            return errorResult('E_BAD_INPUT', 'start_ticket with restart needs a Ticket key.');
          }
          return ticketListing();
        }
        if (parsed.restart === true) return lifecycle.requestRestart(parsed.key);
        return startTicket(parsed.key);
      },
    );
  }

  /**
   * Runs a Conductor tool and logs its envelope on the Ticket that `target` names (AD-14). A call is
   * logged only when that Ticket has a record, so a refused call never creates a Ticket folder.
   */
  function logged<T>(
    tool: string,
    target: (input: unknown) => string | undefined | Promise<string | undefined>,
    call: (input: unknown) => Promise<ToolEnvelope<T>>,
  ): (input: unknown) => Promise<ToolEnvelope<T>> {
    return async (input) => {
      const envelope = await call(input);
      await support.logRecordedCall(await target(input), tool, envelope);
      return envelope;
    };
  }

  /**
   * A spec or plan Gate opens only after the unattributed-change check: a change that no Run made
   * raises Ask Human, and the Gate stays closed until the Ticket is asked again (FR-41).
   */
  async function gateRequest(
    input: unknown,
  ): Promise<ToolEnvelope<PendingGateView | GateDecisionView>> {
    const key = inputKey(input);
    if (hasRunId(input) || key === undefined || !TicketKeySchema.safeParse(key).success) {
      return lifecycle.gate_request(input);
    }
    try {
      if ((await support.readRecord(key)) === undefined) return lifecycle.gate_request(input);
      if (!(await stateTools.raiseBeforeGate(key))) return lifecycle.gate_request(input);
      const envelope = errorResult(
        'E_INVALID_TRANSITION',
        'An unattributed change raised Ask Human before the Gate opened; call state_get for the Ask Human directive.',
      );
      await support.logRecordedCall(key, 'gate_request', envelope);
      return envelope;
    } catch (error) {
      return failureEnvelope(error);
    }
  }

  return {
    start_ticket: logged(
      'start_ticket',
      (input) => inputKey(input) ?? findActiveTicket(),
      start_ticket,
    ),
    ticket_list: logged('ticket_list', () => findActiveTicket(), ticket_list),
    state_get: stateTools.state_get,
    state_advance: stateTools.state_advance,
    stop_ticket: logged('stop_ticket', inputKey, lifecycle.stop_ticket),
    skip_ticket: logged('skip_ticket', inputKey, lifecycle.skip_ticket),
    gate_request: gateRequest,
    gate_confirm: lifecycle.gate_confirm,
    commit_prepare: commitTools.commit_prepare,
  };
}
