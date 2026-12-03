import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  currentPlan,
  parseCorrectCourse,
  parsePatchPlan,
  parsePlan,
  parseSpec,
  renderSpec,
  resolveAssumptions,
  unresolvedAssumptions,
  type AssumptionDecision,
} from '../engine/docs.js';
import { decide, withoutStateFields } from '../engine/decide.js';
import { updateCounters } from '../engine/counters.js';
import { schedulePlan } from '../engine/schedule.js';
import { waivedExpectation } from '../engine/overrides.js';
import {
  AskHumanReasonSchema,
  GateDecisionSchema,
  GateSchema,
  type GateDecision,
  type GateKind,
  type GoalStatus,
  type GateRecord,
  type PendingGate,
  type ServerRecord,
  type State,
  type ToolEnvelope,
} from '../engine/schemas.js';
import { DEFAULT_GRAPH } from '../engine/stage-graph.js';
import { appendMemlog, memlogEntryCount } from '../store/append-log.js';
import { putBlob } from '../store/blobs.js';
import { nodeFileLayer, type FileLayer } from '../store/file-layer.js';
import { buildGateRecord } from '../gates/gate-record.js';
import { selectChannel, type ChannelResponse, type ClientCapabilities } from '../gates/channel.js';
import {
  buildDecisionForm,
  buildSpecAssumptionForm,
  buildSpecDecisionPrompt,
  mapElicitationResult,
  type ElicitationForm,
  type ElicitationResultLike,
} from '../gates/elicitation.js';
import { confirmationResponse } from '../gates/confirm.js';
import { gateContent } from '../gates/content.js';
import { sha256 } from '../gates/digest.js';
import { readDocument, writeDocument } from '../workspace/documents.js';
import { getRepoPaths, ticketWorkspacePaths } from '../workspace/paths.js';
import { readCurrentPlan } from './doc.js';
import { checkFrozen, restoreApproved, type ApprovedArtifact } from './freeze.js';
import {
  escalationChoices,
  escalationGateFacts,
  escalationSummaryFor,
  issueEscalation,
  type EscalationGateFacts,
} from './escalation.js';
import { createToolSupport, errorResult, failureEnvelope, ToolFailure } from './tool-support.js';

const GateRequestInputSchema = z
  .object({
    key: z.string().min(1),
    run_id: z.string().min(1).optional(),
    reason: AskHumanReasonSchema.optional(),
    evidence: z.string().optional(),
  })
  .strict();
const GateConfirmInputSchema = z
  .object({
    key: z.string().min(1),
    gate_id: z.string().regex(/^GR-\d+$/),
    decision: GateDecisionSchema,
    note: z.string().optional(),
    run_id: z.string().min(1).optional(),
    /** The model an escalation Gate's approval chooses for its Run; the pre-selected model when absent. */
    model: z.string().min(1).optional(),
  })
  .strict();

export type GateElicit = (form: ElicitationForm) => Promise<ElicitationResultLike>;

export interface GateToolsOptions {
  home: string;
  repoId: string;
  bootId: string;
  workspaceRoot: string;
  /** The MCP elicitation adapter supplied by the host. */
  elicit?: GateElicit;
  /**
   * Capabilities advertised by the connected MCP client, or a getter the host resolves per call
   * (the client's capabilities are only known after the initialize handshake).
   */
  capabilities?: ClientCapabilities | (() => ClientCapabilities | undefined);
  /** Whether the host registers gate_confirm as an always-confirm tool. Defaults to true. */
  toolConfirmation?: boolean;
  now?: () => string;
  ids?: () => string;
  fileLayer?: FileLayer;
}

export interface PendingGateView {
  id: string;
  kind: GateKind;
  channel: PendingGate['channel'];
  decisions: readonly string[];
  content: string;
  pending: true;
}

export interface GateDecisionView {
  state: State;
  gate_record: GateRecord;
}

interface GateArtifactContext {
  path: string;
  body: string;
  bytes: Buffer;
  artifact?: ApprovedArtifact;
  reason?: z.infer<typeof AskHumanReasonSchema>;
  evidence?: string;
  scheduling?: { waves: string[][]; warnings: string[] };
  escalation?: EscalationGateFacts;
}

interface PendingRequest {
  gate: PendingGate;
  content: string;
  context: GateArtifactContext;
}

function invalidTransition(message: string): ToolEnvelope<never> {
  return errorResult('E_INVALID_TRANSITION', message);
}

function stageGate(state: State): GateKind | undefined {
  return (Object.entries(DEFAULT_GRAPH.gates) as [GateKind, { stage: string }][]).find(
    ([, definition]) => definition.stage === state.stage,
  )?.[0];
}

function gateWait(kind: GateKind): State['waits'][number] | undefined {
  const wait = `gate_${kind}`;
  return (
    [
      'gate_spec',
      'gate_plan',
      'gate_correct_course',
      'gate_escalation',
      'gate_push',
      'gate_confirm_action',
    ] as const
  ).find((candidate) => candidate === wait);
}

function toolKey(input: unknown): string {
  return typeof input === 'object' &&
    input !== null &&
    'key' in input &&
    typeof input.key === 'string' &&
    input.key.trim()
    ? input.key
    : 'FAKE-1';
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function resolveCapabilities(
  capabilities: GateToolsOptions['capabilities'],
): ClientCapabilities | undefined {
  return typeof capabilities === 'function' ? capabilities() : capabilities;
}

function latestArtifact(record: ServerRecord, kind: GateKind): ApprovedArtifact | undefined {
  if (kind === 'spec') return 'spec';
  if (kind === 'plan') {
    const patchNumber = record.next_ids.patch_plan ?? 0;
    if (patchNumber > 0 && !record.approved_versions[`patch-${patchNumber}`])
      return `patch-${patchNumber}`;
    return 'plan';
  }
  if (kind === 'correct_course') {
    const proposalNumber = record.next_ids.correct_course ?? 0;
    if (proposalNumber > 0) return `correct-course-${proposalNumber}`;
  }
  return undefined;
}

function documentName(artifact: ApprovedArtifact): string {
  if (artifact === 'spec') return 'requirements.md';
  if (artifact === 'plan') return 'plan.md';
  return `${artifact}.md`;
}

async function readArtifact(
  options: GateToolsOptions,
  record: ServerRecord,
  key: string,
  kind: GateKind,
  reason: z.infer<typeof AskHumanReasonSchema> | undefined,
  evidence: string | undefined,
  fileLayer: FileLayer,
): Promise<GateArtifactContext> {
  const paths = ticketWorkspacePaths(options.workspaceRoot, key);
  const artifact = latestArtifact(record, kind);
  if (artifact) {
    try {
      const bytes = await readDocument(options.workspaceRoot, key, documentName(artifact), {
        fileLayer,
      });
      let body = bytes.toString('utf8');
      let scheduling: GateArtifactContext['scheduling'];
      if (artifact === 'plan') {
        const plan = parsePlan(body);
        const patches: ReturnType<typeof parsePatchPlan>[] = [];
        const approvedPatchNumbers = Object.keys(record.approved_versions)
          .map((name) => /^patch-([1-9]\d*)$/.exec(name)?.[1])
          .filter((value): value is string => value !== undefined)
          .map(Number)
          .sort((left, right) => left - right);
        for (const number of approvedPatchNumbers) {
          patches.push(
            parsePatchPlan(
              (
                await readDocument(options.workspaceRoot, key, `patch-${number}.md`, { fileLayer })
              ).toString('utf8'),
            ),
          );
        }
        const current = currentPlan(plan, patches);
        body = JSON.stringify(current, null, 2);
        const schedule = schedulePlan(current, []);
        scheduling = { waves: schedule.waves, warnings: schedule.warnings };
      } else if (artifact.startsWith('correct-course-')) {
        body = JSON.stringify(parseCorrectCourse(body), null, 2);
      }
      return {
        path: paths.document(documentName(artifact)),
        body,
        bytes,
        artifact,
        ...(reason ? { reason } : {}),
        ...(evidence ? { evidence } : {}),
        ...(scheduling ? { scheduling } : {}),
      };
    } catch (error) {
      if (isMissingFile(error))
        throw new ToolFailure(
          'E_DOC_INVALID',
          `The ${kind} Gate document ${documentName(artifact)} is missing.`,
        );
      throw error;
    }
  }

  if (kind === 'ask_human' && reason === 'artifact_changed') {
    const frozen = await checkFrozen(
      options.home,
      options.repoId,
      key,
      options.workspaceRoot,
      record,
      { fileLayer },
    );
    if (!frozen.ok && frozen.changed_artifacts.length > 0) {
      const changedArtifact = frozen.changed_artifacts[0] as ApprovedArtifact | undefined;
      if (changedArtifact) {
        const bytes = await readDocument(
          options.workspaceRoot,
          key,
          documentName(changedArtifact),
          { fileLayer },
        );
        return {
          path: paths.document(documentName(changedArtifact)),
          body: bytes.toString('utf8'),
          bytes,
          artifact: changedArtifact,
          reason,
          ...(evidence ? { evidence } : {}),
        };
      }
    }
  }

  // An Ask Human answering an escalation's partial or cannot result shows that Run's summary when none was given.
  const shownEvidence = evidence ?? escalationSummaryFor(record, reason);
  const body = [
    `Gate kind: ${kind}`,
    ...(reason ? [`Reason: ${reason}`] : []),
    ...(shownEvidence ? [`Evidence: ${shownEvidence}`] : []),
  ].join('\n');
  const bytes = Buffer.from(body, 'utf8');
  return {
    path: paths.document('ticket.json'),
    body,
    bytes,
    ...(reason ? { reason } : {}),
    ...(shownEvidence ? { evidence: shownEvidence } : {}),
    ...(kind === 'escalation'
      ? { escalation: await escalationGateFacts(options.workspaceRoot, record) }
      : {}),
  };
}

async function shownContent(kind: GateKind, context: GateArtifactContext): Promise<string> {
  return gateContent({
    kind,
    artifact: { path: context.path, body: context.body, bytes: context.bytes },
    evidence: {
      ...(context.reason ? { reason: context.reason } : {}),
      ...(context.evidence ? { evidence: context.evidence } : {}),
      ...(context.scheduling
        ? { waves: context.scheduling.waves, warnings: context.scheduling.warnings }
        : {}),
      ...(context.escalation
        ? {
            handoff: context.escalation.handoff,
            targetModels: context.escalation.models,
            correctCourse: context.escalation.correctCourse,
          }
        : {}),
    },
  });
}

function pendingView(gate: PendingGate, content: string): PendingGateView {
  const decisions = DEFAULT_GRAPH.gates[gate.kind]?.decisions ?? [];
  return { id: gate.id, kind: gate.kind, channel: gate.channel, decisions, content, pending: true };
}

function matchingPending(
  record: ServerRecord,
  kind: GateKind,
  subject: string,
): PendingGate | undefined {
  return record.pending_gates.find((gate) => gate.kind === kind && gate.subject === subject);
}

function nextGateNumber(record: ServerRecord): number {
  return (record.next_ids.gate ?? 0) + 1;
}

function gateNumber(gateId: string): number {
  return Number(/^GR-(\d+)$/.exec(gateId)?.[1]);
}

function assumptionDecisions(
  content: Record<string, unknown>,
  assumptions: ReturnType<typeof unresolvedAssumptions>,
): Record<string, AssumptionDecision> {
  const resolutions: Record<string, AssumptionDecision> = {};
  for (const assumption of assumptions) {
    const decision = content[assumption.id];
    if (decision === undefined) continue;
    if (decision === 'accept' || decision === 'remove') resolutions[assumption.id] = { decision };
    else if (decision === 'edit' && typeof content[`${assumption.id}_text`] === 'string') {
      resolutions[assumption.id] = {
        decision: 'edit',
        text: content[`${assumption.id}_text`] as string,
      };
    } else {
      throw new ToolFailure('E_BAD_INPUT', `Invalid resolution for Assumption ${assumption.id}.`);
    }
  }
  return resolutions;
}

function validateGateDecision(gate: PendingGate, state: State, decision: string): void {
  if (
    gate.kind === 'ask_human' &&
    decision === 'reopen_gate' &&
    gate.reason !== 'artifact_changed'
  ) {
    throw new ToolFailure(
      'E_INVALID_TRANSITION',
      'reopen_gate is available only for an artifact_changed Ask Human Gate.',
    );
  }
  if (gate.kind === 'ask_human' && decision === 'reopen_gate' && !state.reopen_stage) {
    throw new ToolFailure(
      'E_INVALID_TRANSITION',
      'reopen_gate requires a saved Stage for the changed artifact.',
    );
  }
}

function approvedVersionsAfter(
  record: ServerRecord,
  artifact: ApprovedArtifact,
  hash: string,
): ServerRecord['approved_versions'] {
  const versions = { ...record.approved_versions, [artifact]: hash };
  if (artifact === 'spec') delete versions.plan;
  return versions;
}

/** The State once an Ask Human or other Gate decision completes: its open reason is no longer open. */
function completedState(state: State, kind: GateKind, decision: GateDecision): State {
  return completedGateState(
    kind === 'ask_human' ? withoutStateFields(state, 'ask_reason') : state,
    kind,
    decision,
  );
}

function completedGateState(state: State, kind: GateKind, decision: GateDecision): State {
  const wait = gateWait(kind);
  const waits = state.waits.filter((candidate) => candidate !== 'ask_human' && candidate !== wait);
  if (kind === 'ask_human' && decision === 'continue') {
    return {
      ...state,
      waits,
      stage: state.previous_stage ?? state.stage,
      previous_stage: undefined,
    };
  }
  if (kind === 'ask_human' && decision === 'reopen_gate') {
    const target = state.reopen_stage ?? state.stage;
    return { ...withoutStateFields(state, 'reopen_stage'), stage: target, waits };
  }
  if (kind !== 'confirm_action') return { ...state, waits };
  return { ...withoutStateFields(state, 'pending_action', 'previous_stage'), waits };
}

/**
 * A Plan approval that starts Red takes the Goal cursor from the approved Plan: every Goal in schedule order,
 * the first one in progress. The cursor serves the first Wave of the schedule and carries the whole schedule, so
 * each later Wave starts its own Red when the Wave before it has finished (FR14).
 */
async function startingCursor(
  root: string,
  key: string,
  record: ServerRecord,
  fileLayer: FileLayer,
  kind: GateKind,
  decision: GateDecision,
  state: State,
): Promise<State> {
  if (kind !== 'plan' || decision !== 'approve' || state.stage !== 'implement:red') return state;
  const plan = await readCurrentPlan(root, key, record, fileLayer);
  const schedule = schedulePlan(plan, []);
  if (schedule.error !== undefined) {
    throw new ToolFailure(
      'E_INVALID_TRANSITION',
      `The Plan cannot be scheduled: ${schedule.error}`,
    );
  }
  const [wave] = schedule.waves;
  const [first] = wave ?? [];
  if (wave === undefined || first === undefined) {
    throw new ToolFailure('E_INVALID_TRANSITION', 'The Plan has no Goals.');
  }
  // Every scheduled Goal carries its status, so a Wave a trace gap returns to keeps its progress (FR14).
  const goals: Record<string, GoalStatus> = {};
  for (const goal of schedule.waves.flat())
    goals[goal] = goal === first ? 'in_progress' : 'pending';
  return {
    ...state,
    cursor: { wave: 1, waves: schedule.waves, goal: first, phase: 'red', goals },
  };
}

/**
 * The overrides and pending anomalies a triage anomaly's Gate decision leaves (FR18). Only the human's own
 * `continue` writes an override, linked to this decision's GateRecord, and it clears only passed_unexpectedly
 * anomalies (effective expectation `existing`). Any other decision clears the pending findings. A continue over an
 * anomaly it cannot clear is refused before any write.
 */
function triageDecision(
  record: ServerRecord,
  gate: { kind: GateKind; reason?: string },
  decision: GateDecision,
  gateRecordId: string,
): { overrides: ServerRecord['overrides']; pending: ServerRecord['pending_triage'] } {
  if (gate.kind !== 'ask_human' || gate.reason !== 'triage_anomaly') {
    return { overrides: record.overrides, pending: record.pending_triage };
  }
  if (record.pending_triage === undefined) {
    throw new ToolFailure('E_INVALID_TRANSITION', 'No triage anomaly is pending for this Gate.');
  }
  if (decision !== 'continue') return { overrides: record.overrides, pending: undefined };
  const overrides = { ...record.overrides };
  for (const finding of record.pending_triage.findings) {
    const scenarioId = finding.scenario_id;
    const effective = waivedExpectation(finding.problem);
    if (scenarioId === undefined || effective === undefined) {
      throw new ToolFailure(
        'E_INVALID_TRANSITION',
        `Continue cannot waive the ${finding.problem} finding of ${finding.goal}: its coverage must be fixed; choose another decision.`,
      );
    }
    overrides[scenarioId] = {
      scenario_id: scenarioId,
      gate_record_id: gateRecordId,
      effective_expectation: effective,
      problem: finding.problem,
    };
  }
  return { overrides, pending: undefined };
}

async function makeDecisionRecord(
  options: GateToolsOptions,
  fileLayer: FileLayer,
  key: string,
  record: ServerRecord,
  pending: PendingRequest,
  response: ChannelResponse,
  shown: string,
  ids: () => string,
  now: () => string,
  model: string | undefined,
): Promise<{
  record: ServerRecord;
  gateRecord: GateRecord;
  state: State;
  rowId: string;
  issueLine?: string;
}> {
  const { gate } = pending;
  const parsedGate = GateSchema.safeParse({ kind: gate.kind, decision: response.decision });
  if (!parsedGate.success)
    throw new ToolFailure(
      'E_INVALID_TRANSITION',
      `Decision ${response.decision} is not allowed for Gate ${gate.kind}.`,
    );
  const validGate = parsedGate.data;
  validateGateDecision(gate, record.state, validGate.decision);
  if (gate.kind === 'spec' && response.decision === 'approve') {
    const spec = parseSpec(pending.context.bytes.toString('utf8'));
    const unresolved = unresolvedAssumptions(spec);
    if (unresolved.length > 0) {
      throw new ToolFailure(
        'E_INVALID_TRANSITION',
        `Cannot approve Spec with unresolved Assumptions: ${unresolved.map(({ id }) => id).join(', ')}.`,
      );
    }
  }

  const approvesEscalation = gate.kind === 'escalation' && validGate.decision === 'approve';
  if (model !== undefined && !approvesEscalation) {
    throw new ToolFailure(
      'E_BAD_INPUT',
      'A model is chosen only when approving the escalation Gate.',
    );
  }
  const decision = decide(record.state, { type: 'gate_decision', gate: validGate }, DEFAULT_GRAPH, {
    now: now(),
    ids,
    boot_id: options.bootId,
  });
  if (decision.error || !decision.row_id) {
    throw new ToolFailure(
      decision.error?.code ?? 'E_INVALID_TRANSITION',
      decision.error?.message ?? 'No Stage Graph row matched the Gate decision.',
    );
  }

  if (
    gate.kind === 'ask_human' &&
    response.decision === 'continue' &&
    gate.reason === 'artifact_changed'
  ) {
    const frozen = await checkFrozen(
      options.home,
      options.repoId,
      key,
      options.workspaceRoot,
      record,
      { fileLayer },
    );
    if (!frozen.ok && frozen.reason === 'artifact_changed') {
      for (const name of frozen.changed_artifacts) {
        await restoreApproved(
          options.home,
          options.repoId,
          key,
          options.workspaceRoot,
          name as ApprovedArtifact,
          record,
          { fileLayer },
        );
      }
    }
  }

  // An approved escalation issues its Run on the chosen model (or the pre-selected one), and names it for the Memlog.
  let decided: State = decision.state;
  let issueLine: string | undefined;
  if (approvesEscalation) {
    const choices = await escalationChoices(options.workspaceRoot);
    const issued = issueEscalation(record, decision.state, model ?? choices.preselected, choices);
    decided = issued.state;
    issueLine = issued.memlog;
  }

  const gateRecord = await buildGateRecord({
    kind: gate.kind,
    response,
    timestamp: now(),
    shown,
    subject: pending.context.bytes,
    nextId: () => gateNumber(gate.id),
  });
  const triage = triageDecision(record, gate, validGate.decision, gateRecord.id);
  let approved_versions = record.approved_versions;
  if (response.decision === 'approve' && pending.context.artifact) {
    const bytes = await readDocument(
      options.workspaceRoot,
      key,
      documentName(pending.context.artifact),
      { fileLayer },
    );
    const hash = await putBlob(options.home, options.repoId, key, bytes, { fileLayer });
    approved_versions = approvedVersionsAfter(record, pending.context.artifact, hash);
  }

  const state = await startingCursor(
    options.workspaceRoot,
    key,
    record,
    fileLayer,
    gate.kind,
    validGate.decision,
    completedState(decided, gate.kind, validGate.decision),
  );
  let counterState: State = { ...state, counters: record.counters };
  // The counters are applied here, from the record: a strengthen_test is a requested revision, so an edit.
  if (response.decision === 'edit' || validGate.decision === 'strengthen_test') {
    counterState = updateCounters(counterState, { type: 'gate_edited', gate: gate.kind });
  } else if (response.decision === 'approve') {
    counterState = updateCounters(counterState, { type: 'gate_approved', gate: gate.kind });
  }
  const nextRecord: ServerRecord = {
    ...record,
    state: counterState,
    counters: counterState.counters ?? record.counters,
    gate_records: [...record.gate_records, gateRecord],
    pending_gates: record.pending_gates.filter(({ id }) => id !== gate.id),
    approved_versions,
    overrides: triage.overrides,
    pending_triage: triage.pending,
    // An approved escalation starts its Run with a fresh retry budget (FR-25).
    ...(approvesEscalation ? { escalation_attempts: 0 } : {}),
  };
  return {
    record: nextRecord,
    gateRecord,
    state: nextRecord.state,
    rowId: decision.row_id,
    ...(issueLine === undefined ? {} : { issueLine }),
  };
}

async function commitDecision(
  options: GateToolsOptions,
  support: ReturnType<typeof createToolSupport>,
  fileLayer: FileLayer,
  key: string,
  record: ServerRecord,
  pending: PendingRequest,
  response: ChannelResponse,
  shown: string,
  ids: () => string,
  now: () => string,
  model?: string,
): Promise<ToolEnvelope<GateDecisionView>> {
  const decision = await makeDecisionRecord(
    options,
    fileLayer,
    key,
    record,
    pending,
    response,
    shown,
    ids,
    now,
    model,
  );
  await appendMemlog(
    getRepoPaths(options.home, options.repoId, key).memlog,
    {
      timestamp: now(),
      row_id: decision.rowId,
      message: `Gate ${pending.gate.kind} ${response.decision}${response.note ? `: ${response.note}` : ''} via ${response.channel}.`,
    },
    fileLayer,
  );
  if (decision.issueLine !== undefined) {
    await appendMemlog(
      getRepoPaths(options.home, options.repoId, key).memlog,
      { timestamp: now(), row_id: decision.rowId, message: decision.issueLine },
      fileLayer,
    );
  }
  const memlogPath = getRepoPaths(options.home, options.repoId, key).memlog;
  const committed = await support.commitRecord(key, {
    ...decision.record,
    memlog_entries: await memlogEntryCount(memlogPath, fileLayer),
  });
  return { ok: true, data: { state: committed.state, gate_record: decision.gateRecord } };
}

/** Creates the Conductor-only Gate tools; the host channel is injected by the MCP server. */
export function createGateTools(options: GateToolsOptions): {
  gate_request(input: unknown): Promise<ToolEnvelope<PendingGateView | GateDecisionView>>;
  gate_confirm(input: unknown): Promise<ToolEnvelope<GateDecisionView>>;
} {
  const support = createToolSupport(options);
  const fileLayer = options.fileLayer ?? nodeFileLayer;
  const now = options.now ?? (() => new Date().toISOString());
  const ids = options.ids ?? (() => randomUUID());
  const channelSelection = () =>
    selectChannel(resolveCapabilities(options.capabilities), {
      toolConfirmation: options.toolConfirmation,
    });

  async function buildPending(
    key: string,
    record: ServerRecord,
    kind: GateKind,
    reason: z.infer<typeof AskHumanReasonSchema> | undefined,
    evidence: string | undefined,
  ): Promise<PendingRequest> {
    const context = await readArtifact(options, record, key, kind, reason, evidence, fileLayer);
    const content = await shownContent(kind, context);
    const subject = await sha256(
      JSON.stringify({
        kind,
        reason: reason ?? null,
        evidence: evidence ?? null,
        artifact_hash: await sha256(context.bytes),
      }),
    );
    const existing =
      matchingPending(record, kind, subject) ??
      record.pending_gates.find(({ kind: pendingKind }) => pendingKind === kind);
    if (existing) return { gate: existing, content, context };

    const selected = channelSelection();
    if ('error' in selected) throw new ToolFailure(selected.error.code, selected.error.message);
    const number = nextGateNumber(record);
    const gate: PendingGate = {
      id: `GR-${number}`,
      kind,
      subject,
      channel: selected.channel,
      ...(reason ? { reason } : {}),
    };
    await support.commitRecord(key, {
      ...record,
      next_ids: { ...record.next_ids, gate: number },
      pending_gates: [...record.pending_gates, gate],
    });
    return { gate, content, context };
  }

  async function elicitationResponse(
    key: string,
    pending: PendingRequest,
  ): Promise<ToolEnvelope<PendingGateView | GateDecisionView>> {
    if (!options.elicit) return { ok: true, data: pendingView(pending.gate, pending.content) };
    let context = pending.context;
    let shown = pending.content;
    if (pending.gate.kind === 'spec') {
      const spec = parseSpec(context.bytes.toString('utf8'));
      const assumptions = unresolvedAssumptions(spec);
      if (assumptions.length > 0) {
        const phaseOne = await options.elicit(buildSpecAssumptionForm(assumptions));
        if (phaseOne.action !== 'accept')
          return { ok: true, data: pendingView(pending.gate, shown) };
        const resolutions = assumptionDecisions(phaseOne.content ?? {}, assumptions);
        if (Object.keys(resolutions).length > 0) {
          const resolved = resolveAssumptions(spec, resolutions);
          const rendered = renderSpec(resolved);
          const written = await writeDocument(
            options.workspaceRoot,
            key,
            'requirements.md',
            rendered,
            { fileLayer },
          );
          context = {
            ...context,
            path: written.path,
            body: rendered,
            bytes: Buffer.from(rendered),
          };
        }
      }
      const form = buildSpecDecisionPrompt(context.path, context.body);
      shown = form.message;
      const result = await options.elicit(form);
      const response = mapElicitationResult(result, pending.gate.kind, ids());
      if (!response) return { ok: true, data: pendingView(pending.gate, shown) };
      return support.withTicketRecord(key, async (record) => {
        const stillPending = record.pending_gates.some(({ id }) => id === pending.gate.id);
        if (!stillPending) return invalidTransition('The Gate is no longer pending.');
        return commitDecision(
          options,
          support,
          fileLayer,
          key,
          record,
          { ...pending, context },
          response,
          shown,
          ids,
          now,
        );
      });
    }

    const result = await options.elicit(
      buildDecisionForm(pending.gate.kind, shown, pending.gate.reason),
    );
    const response = mapElicitationResult(result, pending.gate.kind, ids());
    if (!response) return { ok: true, data: pendingView(pending.gate, shown) };
    return support.withTicketRecord(key, async (record) => {
      const stillPending = record.pending_gates.some(({ id }) => id === pending.gate.id);
      if (!stillPending) return invalidTransition('The Gate is no longer pending.');
      return commitDecision(
        options,
        support,
        fileLayer,
        key,
        record,
        pending,
        response,
        shown,
        ids,
        now,
      );
    });
  }

  async function gate_request(
    input: unknown,
  ): Promise<ToolEnvelope<PendingGateView | GateDecisionView>> {
    const safeKey = toolKey(input);
    let envelope: ToolEnvelope<PendingGateView | GateDecisionView>;
    try {
      const parsed = GateRequestInputSchema.safeParse(input);
      if (!parsed.success) envelope = errorResult('E_BAD_INPUT', 'Invalid gate_request input.');
      else if (parsed.data.run_id)
        envelope = errorResult('E_NOT_AUTHORIZED', 'gate_request is Conductor-only.');
      else {
        const prepared = await support.withTicketRecord(parsed.data.key, async (record) => {
          const kind = stageGate(record.state);
          if (!kind) return invalidTransition(`Stage ${record.state.stage} has no Gate.`);
          if (
            kind === 'ask_human' &&
            !parsed.data.reason &&
            !record.pending_gates.some(({ kind: pendingKind }) => pendingKind === 'ask_human')
          ) {
            return errorResult(
              'E_BAD_INPUT',
              'gate_request at Ask Human requires the reason from its open_gate directive.',
            );
          }
          const selected = channelSelection();
          if ('error' in selected) return errorResult(selected.error.code, selected.error.message);
          try {
            return await buildPending(
              parsed.data.key,
              record,
              kind,
              parsed.data.reason,
              parsed.data.evidence,
            );
          } catch (error) {
            if (error instanceof ToolFailure) return errorResult(error.code, error.message);
            throw error;
          }
        });
        if (!('gate' in prepared)) envelope = prepared;
        else if (prepared.gate.channel === 'tool_confirmation')
          envelope = { ok: true, data: pendingView(prepared.gate, prepared.content) };
        else envelope = await elicitationResponse(parsed.data.key, prepared);
      }
    } catch (error) {
      envelope = failureEnvelope(error);
    }
    await support.logToolCall(safeKey, 'gate_request', envelope);
    return envelope;
  }

  async function gate_confirm(input: unknown): Promise<ToolEnvelope<GateDecisionView>> {
    const safeKey = toolKey(input);
    let envelope: ToolEnvelope<GateDecisionView>;
    try {
      const parsed = GateConfirmInputSchema.safeParse(input);
      if (!parsed.success) envelope = errorResult('E_BAD_INPUT', 'Invalid gate_confirm input.');
      else if (parsed.data.run_id)
        envelope = errorResult('E_NOT_AUTHORIZED', 'gate_confirm is Conductor-only.');
      else {
        envelope = await support.withTicketRecord(parsed.data.key, async (record) => {
          const gate = record.pending_gates.find(({ id }) => id === parsed.data.gate_id);
          if (!gate || gate.channel !== 'tool_confirmation')
            return invalidTransition('The Gate is not pending on the tool-confirmation channel.');
          if (stageGate(record.state) !== gate.kind)
            return invalidTransition('The pending Gate does not match the current Stage.');
          const context = await readArtifact(
            options,
            record,
            parsed.data.key,
            gate.kind,
            gate.reason,
            undefined,
            fileLayer,
          );
          const content = await shownContent(gate.kind, context);
          const response = confirmationResponse({
            kind: gate.kind,
            decision: parsed.data.decision,
            channelRef: ids(),
            ...(parsed.data.note === undefined ? {} : { note: parsed.data.note }),
          });
          return commitDecision(
            options,
            support,
            fileLayer,
            parsed.data.key,
            record,
            { gate, context, content },
            response,
            content,
            ids,
            now,
            parsed.data.model,
          );
        });
      }
    } catch (error) {
      envelope = failureEnvelope(error);
    }
    await support.logToolCall(safeKey, 'gate_confirm', envelope);
    return envelope;
  }

  return { gate_request, gate_confirm };
}
