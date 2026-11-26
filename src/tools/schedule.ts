import { schedulePlan } from '../engine/schedule.js';
import { createToolSupport, errorResult, failureEnvelope } from './tool-support.js';
import { readCurrentPlan } from './doc.js';
import { listWorkspacePaths } from '../workspace/documents.js';
import { nodeFileLayer, type FileLayer } from '../store/file-layer.js';
import type { ServerRecord, ToolEnvelope } from '../engine/schemas.js';

export interface ScheduleToolsOptions {
  home: string;
  repoId: string;
  workspaceRoot: string;
  now?: () => string;
  fileLayer?: FileLayer;
  listTree?: (root: string) => Promise<readonly string[]>;
}

export interface PlanSchedule {
  waves: string[][];
  warnings: string[];
}

async function scheduleCurrentPlan(
  root: string,
  key: string,
  record: ServerRecord,
  fileLayer: FileLayer,
  listTree: (root: string) => Promise<readonly string[]>,
): Promise<ToolEnvelope<PlanSchedule>> {
  const plan = await readCurrentPlan(root, key, record, fileLayer);
  const tree = await listTree(root);
  const result = schedulePlan(plan, tree);
  if (result.error) {
    const names = [...result.error.matchAll(/G\d+/g)].map(([id]) => id);
    const problem = { path: 'goals', message: result.error };
    return {
      ok: false,
      error: {
        code: 'E_DOC_INVALID',
        message: result.error,
        details: names.map((name) => ({ ...problem, goal: name })),
      },
    };
  }
  return { ok: true, data: { waves: result.waves, warnings: result.warnings } };
}

export function createScheduleTools(options: ScheduleToolsOptions) {
  const support = createToolSupport({
    home: options.home,
    repoId: options.repoId,
    bootId: 'schedule-tool',
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.fileLayer === undefined ? {} : { fileLayer: options.fileLayer }),
  });
  const fileLayer = options.fileLayer ?? nodeFileLayer;

  async function plan_schedule(key: string): Promise<ToolEnvelope<PlanSchedule>> {
    const safeKey = key.trim() ? key : 'FAKE-1';
    let envelope: ToolEnvelope<PlanSchedule>;
    try {
      if (!key.trim()) {
        envelope = errorResult('E_BAD_INPUT', 'plan_schedule requires a Ticket key.');
      } else {
        envelope = await support.withTicketRecord(key, async (record) =>
          scheduleCurrentPlan(
            options.workspaceRoot,
            key,
            record,
            fileLayer,
            options.listTree ?? listWorkspacePaths,
          ),
        );
      }
    } catch (error) {
      envelope = failureEnvelope(error);
    }
    await support.logToolCall(safeKey, 'plan_schedule', envelope);
    return envelope;
  }

  return { plan_schedule };
}
