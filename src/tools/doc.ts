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
import { ok } from './envelope.js';
import {
  ToolFailure,
  createToolSupport,
  errorResult,
  failureEnvelope,
  runCall,
  type RunAuthority,
  type RunGuard,
} from './tool-support.js';

const DocInputSchema = z
  .object({
    key: z.string().min(1),
    run_id: z.string().min(1),
    kind: z.enum(['spec', 'plan', 'patch_plan', 'correct_course']),
    value: z.unknown(),
  })
  .strict();
type DocKind = z.infer<typeof DocInputSchema>['kind'];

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

function invalidDocument(problems: DocumentProblem[]): ToolEnvelope<never> {
  return {
    ok: false,
    error: { code: 'E_DOC_INVALID', message: 'Document validation failed.', details: problems },
  };
}

/**
 * Which document kind a Run may write. Who the Run is and whether it is current is already settled by
 * the shared Run authorization; this only maps the document kind to the Stage or Persona that owns it.
 */
function documentKindAllowed(kind: DocKind, authority: RunAuthority): boolean {
  if (kind === 'correct_course') return authority.persona.id === 'planner';
  return authority.stage === kind;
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
  const guard: RunGuard = { root: options.workspaceRoot, bootId: options.bootId };

  async function doc_scaffold(
    input: unknown,
  ): Promise<ToolEnvelope<{ path: string; hash: string }>> {
    return runCall(support, guard, input, {
      tool: 'doc_scaffold',
      schema: DocInputSchema,
      body: async (parsed, authority, record) => {
        if (!documentKindAllowed(parsed.kind, authority)) {
          throw new ToolFailure(
            'E_NOT_AUTHORIZED',
            `Persona ${authority.persona.id} cannot write a ${parsed.kind} document at Stage ${authority.stage}.`,
          );
        }
        const problems = await validateInput(
          parsed.kind,
          parsed.value,
          record,
          options.workspaceRoot,
          parsed.key,
          fileLayer,
        );
        if (problems.length > 0) return invalidDocument(problems);
        const rendered = renderValidatedDocument(parsed.kind, parsed.value);
        const name =
          parsed.kind === 'spec' || parsed.kind === 'plan'
            ? rendered.name
            : numberedName(parsed.kind, record);
        const written = await writeDocument(
          options.workspaceRoot,
          parsed.key,
          name,
          rendered.contents,
          {
            fileLayer,
          },
        );
        const updated = updatedRecord(record, parsed.kind, name);
        if (updated !== record) await support.commitRecord(parsed.key, updated);
        return ok(written);
      },
    });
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
