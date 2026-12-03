import { parse, stringify } from 'yaml';
import { z } from 'zod';
import {
  HandoffReasonSchema,
  HandoffSchema,
  TicketKeySchema,
  type GoalPhase,
  type Handoff,
  type Plan,
  type ServerRecord,
  type ToolEnvelope,
} from '../engine/schemas.js';
import type { Repo } from '../git/repo.js';
import { discardRefName } from '../git/restore.js';
import { diffSnapshots, takeSnapshot } from '../git/snapshot.js';
import { nodeFileLayer, type FileLayer } from '../store/file-layer.js';
import { isMissingFile } from '../store/fs-error.js';
import { readDocument, writeDocument } from '../workspace/documents.js';
import { resolveTierModels } from '../workspace/personas.js';
import { treeOf } from './commit.js';
import { readCurrentPlan } from './doc.js';
import { ok } from './envelope.js';
import {
  ToolFailure,
  createToolSupport,
  endSnapshotKey,
  loadSettings,
  runCall,
  startSnapshotKey,
  unwrapEnvelope,
  unwrapGit,
  type RunAuthority,
  type RunGuard,
  type ToolSupportOptions,
} from './tool-support.js';

/** The fields only the Persona can fill. Every other Handoff field is the server's (FR-24). */
const HandoffFieldsSchema = z.object({
  reason: HandoffReasonSchema,
  attempts: z.array(z.string().min(1)),
  ask: z.string().min(1),
  constraints: z.array(z.string().min(1)),
});
type HandoffFields = z.infer<typeof HandoffFieldsSchema>;

/** The call is checked for its Ticket and Run here; the human fields are checked by the body, which names them. */
const HandoffCallSchema = z.looseObject({ key: TicketKeySchema, run_id: z.string().min(1) });

export interface HandoffToolsOptions extends ToolSupportOptions {
  /** The repository whose Run changes and Discard Refs a Handoff describes. */
  repo: Repo;
  /** The workspace whose settings, personas and Current Plan are read. */
  workspaceRoot: string;
}

/** The Handoff a Run stored, if it has one. A Run has at most one. */
export function storedHandoffFor(record: ServerRecord, runId: string): Handoff | undefined {
  return Object.values(record.handoffs).find((handoff) => handoff.run_id === runId);
}

/** Reads a stored Handoff back and validates it against HandoffSchema; a file that no longer matches is refused. */
export async function readHandoff(
  root: string,
  key: string,
  id: string,
  fileLayer: FileLayer = nodeFileLayer,
): Promise<Handoff> {
  const text = (await readDocument(root, key, `handoffs/${id}.yml`, { fileLayer })).toString(
    'utf8',
  );
  let document: unknown;
  try {
    document = parse(text);
  } catch {
    throw new ToolFailure('E_RECORD_CORRUPT', `Handoff ${id} is not valid YAML.`);
  }
  const parsed = HandoffSchema.safeParse(document);
  if (!parsed.success) {
    throw new ToolFailure(
      'E_RECORD_CORRUPT',
      `Handoff ${id} is not valid: ${issueText(parsed.error.issues)}`,
    );
  }
  return parsed.data;
}

function issueText(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string {
  return issues
    .map((issue) => `${issue.path.map(String).join('.') || 'handoff'}: ${issue.message}`)
    .join('; ');
}

/** The human fields of a call, each named when it is missing or malformed. Nothing is written before this passes. */
function parseFields(input: unknown): HandoffFields {
  const parsed = HandoffFieldsSchema.safeParse(input);
  if (!parsed.success) {
    throw new ToolFailure(
      'E_BAD_INPUT',
      `Invalid handoff_create input: ${issueText(parsed.error.issues)}`,
    );
  }
  return parsed.data;
}

/** Creates the Persona-only Handoff tool. A stuck, cross-module or spec-conflict Run hands off here (FR-24). */
export function createHandoffTools(options: HandoffToolsOptions) {
  const { repo, workspaceRoot: root } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const fileLayer = options.fileLayer ?? nodeFileLayer;
  const support = createToolSupport(options);
  const guard: RunGuard = { root, bootId: options.bootId };

  /** The model the Persona resolves to: the first model of its Tier, from personas.yml and the config layers. */
  async function modelOf(authority: RunAuthority): Promise<string> {
    const settings = await loadSettings(root);
    const resolved = unwrapEnvelope(resolveTierModels(authority.config, settings));
    const model = resolved.personas.get(authority.persona.id)?.models[0];
    if (model === undefined) {
      throw new ToolFailure(
        'E_CONFIG_INVALID',
        `Persona ${authority.persona.id} resolves to no model.`,
      );
    }
    return model;
  }

  /** The Scenario ids of one Goal, read from the Current Plan, never from the caller. */
  async function scenarioIdsOf(
    key: string,
    record: ServerRecord,
    goalId: string,
  ): Promise<string[]> {
    let plan: Plan;
    try {
      plan = await readCurrentPlan(root, key, record, fileLayer);
    } catch (error) {
      if (isMissingFile(error)) {
        throw new ToolFailure('E_INVALID_TRANSITION', 'This Ticket has no Current Plan.');
      }
      throw error;
    }
    const goal = plan.goals.find(({ id }) => id === goalId);
    if (goal === undefined) {
      throw new ToolFailure('E_INVALID_TRANSITION', `Goal ${goalId} is not in the Current Plan.`);
    }
    return goal.items.flatMap((item) => item.scenarios.map(({ id }) => id));
  }

  /** The paths that differ between the Run's start Snapshot and its end, or the working tree while it has no end yet. */
  async function changedFilesOf(record: ServerRecord, runId: string): Promise<string[]> {
    const startTree = treeOf(
      record.snapshots[startSnapshotKey(runId)],
      `Run ${runId} has no start Snapshot; call state_get to issue the Run first.`,
    );
    const endTree =
      record.snapshots[endSnapshotKey(runId)]?.id ??
      unwrapGit(await takeSnapshot(repo, { now })).id;
    return unwrapGit(await diffSnapshots(repo, startTree, endTree));
  }

  /** The Goal Phase counters: the Ticket's current counters, zero for a phase that has none yet. */
  function countersOf(record: ServerRecord, goalId: string, phase: GoalPhase) {
    const counter = (record.state.counters ?? record.counters).phase[goalId]?.[phase];
    return { attempts: counter?.attempts ?? 0, same_failure_runs: counter?.same_failure_runs ?? 0 };
  }

  /** The Discard Refs this Run has created: the one ref its discard names, when git holds it. */
  async function discardRefsOf(key: string, runId: string): Promise<string[]> {
    const ref = discardRefName(key, runId);
    const listed = unwrapGit(await repo.run(['for-each-ref', '--format=%(refname)', ref]));
    return listed
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line === ref);
  }

  /** The Handoff a Run stores: validated, written to handoffs/H-n.yml, then recorded under its id. */
  async function writeHandoff(
    key: string,
    record: ServerRecord,
    authority: RunAuthority,
    fields: HandoffFields,
  ): Promise<Handoff> {
    const runId = authority.runId;
    const existing = storedHandoffFor(record, runId);
    if (existing !== undefined) {
      throw new ToolFailure(
        'E_INVALID_TRANSITION',
        `Run ${runId} already has Handoff ${existing.id}.`,
      );
    }
    const cursor = record.state.cursor;
    if (cursor === undefined) {
      throw new ToolFailure('E_INVALID_TRANSITION', 'This Ticket has no current Goal to hand off.');
    }
    const number = (record.next_ids.handoff ?? 0) + 1;
    // A Run issued on a model the Gate chose (an escalation) records that model; any other Run its Persona's model.
    const issuingRun = Object.hasOwn(record.state.runs, runId)
      ? record.state.runs[runId]
      : undefined;
    const issuedModel = issuingRun?.model;
    const parsed = HandoffSchema.safeParse({
      id: `H-${number}`,
      run_id: runId,
      ...fields,
      persona: authority.persona.id,
      model: issuedModel ?? (await modelOf(authority)),
      goal: cursor.goal,
      phase: cursor.phase,
      scenario_ids: await scenarioIdsOf(key, record, cursor.goal),
      files: await changedFilesOf(record, runId),
      counters: countersOf(record, cursor.goal, cursor.phase),
      discard_refs: await discardRefsOf(key, runId),
      role_prompt_path: authority.persona.prompt.path,
    });
    if (!parsed.success) {
      throw new ToolFailure('E_BAD_INPUT', `Invalid Handoff: ${issueText(parsed.error.issues)}`);
    }
    const handoff = parsed.data;
    await writeDocument(root, key, `handoffs/${handoff.id}.yml`, stringify(handoff), { fileLayer });
    await support.commitRecord(key, {
      ...record,
      handoffs: { ...record.handoffs, [handoff.id]: handoff },
      next_ids: { ...record.next_ids, handoff: number },
    });
    return handoff;
  }

  async function handoffCreate(input: unknown): Promise<ToolEnvelope<{ handoff: Handoff }>> {
    return runCall(support, guard, input, {
      tool: 'handoff_create',
      schema: HandoffCallSchema,
      body: async (parsed, authority, record) =>
        ok({ handoff: await writeHandoff(parsed.key, record, authority, parseFields(input)) }),
    });
  }

  return { handoff_create: handoffCreate };
}
