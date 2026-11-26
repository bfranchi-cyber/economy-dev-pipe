import { z } from 'zod';
import {
  currentPlan,
  parsePatchPlan,
  parsePlan,
  parseSpec,
  renderCorrectCourse,
  renderPatchPlan,
  renderPlan,
  renderSpec,
  validateCorrectCourse,
  validatePatchPlan,
  validatePlan,
  validateSpec,
  type DocumentProblem,
} from '../engine/docs.js';
import { updateCounters } from '../engine/counters.js';
import { DEFAULT_GRAPH } from '../engine/stage-graph.js';
import {
  CorrectCourseSchema,
  PatchPlanSchema,
  PlanSchema,
  SpecSchema,
  type PatchPlan,
  type Plan,
  type ServerRecord,
  type ToolEnvelope,
} from '../engine/schemas.js';
import { nodeFileLayer, type FileLayer } from '../store/file-layer.js';
import { readDocument, writeDocument } from '../workspace/documents.js';
import { createToolSupport, errorResult, failureEnvelope, ToolFailure } from './tool-support.js';

const DocInputSchema = z
  .object({
    key: z.string().min(1),
    run_id: z.string().min(1),
    kind: z.enum(['spec', 'plan', 'patch_plan', 'correct_course']),
    value: z.unknown(),
  })
  .strict();

export interface DocToolsOptions {
  home: string;
  repoId: string;
  bootId: string;
  workspaceRoot: string;
  now?: () => string;
  fileLayer?: FileLayer;
}

export interface DocumentSection {
  id: string;
  acs: string[];
  depends_on: string[];
  parallel_group: string;
  files: string[];
  items: Plan['goals'][number]['items'];
  status: Plan['goals'][number]['status'];
}

function toolKey(input: unknown): string {
  if (
    typeof input === 'object' &&
    input !== null &&
    'key' in input &&
    typeof input.key === 'string' &&
    input.key.trim()
  )
    return input.key;
  return 'FAKE-1';
}

function invalidDocument(problems: DocumentProblem[]): ToolEnvelope<never> {
  return {
    ok: false,
    error: { code: 'E_DOC_INVALID', message: 'Document validation failed.', details: problems },
  };
}

function runAuthorization(
  record: ServerRecord,
  runId: string,
  bootId: string,
  kind: z.infer<typeof DocInputSchema>['kind'],
): ToolFailure | undefined {
  if (record.boot_id !== bootId)
    return new ToolFailure('E_STALE_RUN', 'The active Run belongs to another server boot.');
  const run = record.state.run;
  if (!run)
    return new ToolFailure('E_NOT_AUTHORIZED', 'An active Run is required to scaffold a document.');
  if (run.id !== runId)
    return new ToolFailure('E_STALE_RUN', 'The Run is not active for this Ticket.');
  if (run.stage !== record.state.stage)
    return new ToolFailure('E_STALE_RUN', 'The Run does not match the current Stage.');
  const expectedStage = kind === 'spec' ? 'spec' : kind === 'plan' ? 'plan' : 'patch_plan';
  const stage = DEFAULT_GRAPH.stages[record.state.stage];
  if (
    (kind !== 'correct_course' && run.stage !== expectedStage) ||
    stage?.owner !== 'persona' ||
    stage.persona !== run.persona ||
    (kind === 'correct_course' && run.persona !== 'planner')
  )
    return new ToolFailure(
      'E_NOT_AUTHORIZED',
      `Persona ${run.persona} cannot write a ${kind} document at Stage ${record.state.stage}.`,
    );
  return undefined;
}

function renderValidatedDocument(
  kind: z.infer<typeof DocInputSchema>['kind'],
  value: unknown,
): { name: string; contents: string } {
  if (kind === 'spec')
    return { name: 'requirements.md', contents: renderSpec(SpecSchema.parse(value)) };
  if (kind === 'plan') return { name: 'plan.md', contents: renderPlan(PlanSchema.parse(value)) };
  if (kind === 'patch_plan')
    return { name: '', contents: renderPatchPlan(PatchPlanSchema.parse(value)) };
  return { name: '', contents: renderCorrectCourse(CorrectCourseSchema.parse(value)) };
}

async function readApprovedPatches(
  root: string,
  key: string,
  record: ServerRecord,
  fileLayer: FileLayer,
): Promise<PatchPlan[]> {
  const numbers = Object.keys(record.approved_versions)
    .map((artifact) => /^patch-([1-9]\d*)$/.exec(artifact)?.[1])
    .filter((number): number is string => number !== undefined)
    .map(Number)
    .sort((left, right) => left - right);
  return Promise.all(
    numbers.map(async (number) =>
      parsePatchPlan(
        (await readDocument(root, key, `patch-${number}.md`, { fileLayer })).toString('utf8'),
      ),
    ),
  );
}

export async function readCurrentPlan(
  root: string,
  key: string,
  record: ServerRecord,
  fileLayer: FileLayer = nodeFileLayer,
): Promise<Plan> {
  const plan = parsePlan(
    (await readDocument(root, key, 'plan.md', { fileLayer })).toString('utf8'),
  );
  return currentPlan(plan, await readApprovedPatches(root, key, record, fileLayer));
}

async function validateInput(
  kind: z.infer<typeof DocInputSchema>['kind'],
  value: unknown,
  record: ServerRecord,
  root: string,
  key: string,
  fileLayer: FileLayer,
): Promise<DocumentProblem[]> {
  if (kind === 'spec') return validateSpec(value);
  if (kind === 'plan') {
    const spec = parseSpec(
      (await readDocument(root, key, 'requirements.md', { fileLayer })).toString('utf8'),
    );
    return validatePlan(value, spec);
  }
  const spec = parseSpec(
    (await readDocument(root, key, 'requirements.md', { fileLayer })).toString('utf8'),
  );
  const plan = await readCurrentPlan(root, key, record, fileLayer);
  return kind === 'patch_plan'
    ? validatePatchPlan(value, plan)
    : validateCorrectCourse(value, plan, spec);
}

function numberedName(kind: 'patch_plan' | 'correct_course', record: ServerRecord): string {
  const key = kind === 'patch_plan' ? 'patch_plan' : 'correct_course';
  const number = (record.next_ids[key] ?? 0) + 1;
  return kind === 'patch_plan' ? `patch-${number}.md` : `correct-course-${number}.md`;
}

function updatedRecord(
  record: ServerRecord,
  kind: z.infer<typeof DocInputSchema>['kind'],
  name: string,
): ServerRecord {
  if (kind !== 'patch_plan' && kind !== 'correct_course') return record;
  const key = kind === 'patch_plan' ? 'patch_plan' : 'correct_course';
  const number = Number(/-(\d+)\.md$/.exec(name)?.[1]);
  const state =
    kind === 'patch_plan'
      ? updateCounters(
          { ...record.state, counters: record.counters },
          { type: 'patch_plan_drafted' },
        )
      : record.state;
  return {
    ...record,
    next_ids: { ...record.next_ids, [key]: number },
    counters: state.counters ?? record.counters,
    ...(kind === 'patch_plan' ? { state } : {}),
  };
}

function isMissingDocument(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

export function createDocTools(options: DocToolsOptions) {
  const support = createToolSupport(options);
  const fileLayer = options.fileLayer ?? nodeFileLayer;

  async function doc_scaffold(
    input: unknown,
  ): Promise<ToolEnvelope<{ path: string; hash: string }>> {
    const key = toolKey(input);
    let envelope: ToolEnvelope<{ path: string; hash: string }>;
    try {
      const parsed = DocInputSchema.safeParse(input);
      if (!parsed.success) envelope = errorResult('E_BAD_INPUT', 'Invalid doc_scaffold input.');
      else {
        envelope = await support.withTicketRecord(key, async (record) => {
          const authorization = runAuthorization(
            record,
            parsed.data.run_id,
            options.bootId,
            parsed.data.kind,
          );
          if (authorization) return errorResult(authorization.code, authorization.message);
          const problems = await validateInput(
            parsed.data.kind,
            parsed.data.value,
            record,
            options.workspaceRoot,
            key,
            fileLayer,
          );
          if (problems.length > 0) return invalidDocument(problems);
          const rendered = renderValidatedDocument(parsed.data.kind, parsed.data.value);
          const name =
            parsed.data.kind === 'spec' || parsed.data.kind === 'plan'
              ? rendered.name
              : numberedName(parsed.data.kind, record);
          const written = await writeDocument(options.workspaceRoot, key, name, rendered.contents, {
            fileLayer,
          });
          const updated = updatedRecord(record, parsed.data.kind, name);
          if (updated !== record) await support.commitRecord(key, updated);
          return { ok: true, data: written };
        });
      }
    } catch (error) {
      envelope = failureEnvelope(error);
    }
    await support.logToolCall(key, 'doc_scaffold', envelope);
    return envelope;
  }

  async function doc_section(
    key: string,
    document: string,
    selector: string,
  ): Promise<ToolEnvelope<DocumentSection>> {
    let envelope: ToolEnvelope<DocumentSection>;
    try {
      if (!key.trim() || document !== 'plan' || !selector.trim())
        envelope = errorResult(
          'E_BAD_INPUT',
          'doc_section requires a Ticket key, plan document, and selector.',
        );
      else {
        envelope = await support.withTicketRecord(key, async (record) => {
          try {
            const plan = await readCurrentPlan(options.workspaceRoot, key, record, fileLayer);
            const goal = plan.goals.find(({ id }) => id === selector);
            return goal
              ? { ok: true, data: goal }
              : invalidDocument([
                  { path: 'selector', message: `Current Plan has no Goal ${selector}.` },
                ]);
          } catch (error) {
            if (isMissingDocument(error))
              return invalidDocument([
                { path: document, message: `Current Plan document is missing for Ticket ${key}.` },
              ]);
            throw error;
          }
        });
      }
    } catch (error) {
      envelope = failureEnvelope(error);
    }
    await support.logToolCall(key, 'doc_section', envelope);
    return envelope;
  }

  return { doc_scaffold, doc_section };
}
