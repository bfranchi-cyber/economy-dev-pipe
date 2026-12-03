import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { decide } from '../engine/decide.js';
import { DEFAULT_GRAPH } from '../engine/stage-graph.js';
import {
  RunReportSchema,
  type RunReport,
  type ServerRecord,
  type ToolEnvelope,
} from '../engine/schemas.js';
import { appendMemlog, memlogEntryCount } from '../store/append-log.js';
import { getRepoPaths } from '../workspace/paths.js';
import { ok } from './envelope.js';
import {
  ToolFailure,
  createToolSupport,
  runCall,
  type RunAuthority,
  type RunGuard,
  type ToolSupportOptions,
} from './tool-support.js';

/**
 * The only reasons a Run Persona may raise Ask Human with. Engine and server reasons such as
 * `loop_checkpoint`, `unattributed_change` or `artifact_changed` are raised by the engine, never by a
 * Persona, so they are refused here before any write.
 */
export const PERSONA_ASK_HUMAN_REASONS = [
  'ticket_ambiguous',
  'spec_conflict',
  'plan_wrong',
  'ac_ambiguous',
  'escalation_cannot',
] as const;

const AskHumanInputSchema = z
  .object({
    key: z.string().min(1),
    run_id: z.string().min(1),
    reason: z.enum(PERSONA_ASK_HUMAN_REASONS),
    evidence: z.string().min(1),
  })
  .strict();
type AskHumanInput = z.infer<typeof AskHumanInputSchema>;

export interface PersonaAskHumanOptions extends ToolSupportOptions {
  /** The workspace whose personas.yml authorizes the call. */
  workspaceRoot: string;
}

/**
 * The Persona-facing ask_human tool. A Run's request is stored as that Run's report with status 1
 * (FR45: a Persona that cannot finish reports a failure, and the reason and evidence are kept) and
 * raised through the engine in the same commit, so the request and its outcome are durable together.
 * It never routes to escalation: the engine opens the Ask Human Gate. An identical repeat replays the
 * stored report without raising again; a conflicting repeat is refused. Authorization is the shared
 * Run guard, never the call's fields.
 */
export function createPersonaAskHumanTool(options: PersonaAskHumanOptions) {
  const support = createToolSupport(options);
  const guard: RunGuard = { root: options.workspaceRoot, bootId: options.bootId };
  const now = options.now ?? (() => new Date().toISOString());
  const memlogOf = (key: string) => getRepoPaths(options.home, options.repoId, key).memlog;

  async function raise(
    parsed: AskHumanInput,
    authority: RunAuthority,
    record: ServerRecord,
  ): Promise<ToolEnvelope<{ report: RunReport }>> {
    if (authority.report !== undefined) {
      const stored = authority.report;
      if (stored.reason === parsed.reason && stored.summary === parsed.evidence) {
        return ok({ report: stored });
      }
      throw new ToolFailure(
        'E_INVALID_TRANSITION',
        `Run ${authority.runId} already asked Ask Human with different content.`,
      );
    }
    const report = RunReportSchema.parse({
      run_id: authority.runId,
      stage: authority.stage,
      persona: authority.persona.id,
      status: 1,
      reason: parsed.reason,
      summary: parsed.evidence,
    });
    const raised = decide(
      record.state,
      { type: 'ask_human', reason: parsed.reason, evidence: parsed.evidence },
      DEFAULT_GRAPH,
      { now: now(), ids: () => `R-${randomUUID()}`, boot_id: options.bootId },
    );
    if (raised.error) throw new ToolFailure(raised.error.code, raised.error.message);
    const memlog = memlogOf(parsed.key);
    await appendMemlog(memlog, {
      timestamp: now(),
      row_id: 'ask_human',
      message: `Run ${authority.runId} asked Ask Human ${parsed.reason}.`,
    });
    await support.commitRecord(parsed.key, {
      ...record,
      state: raised.state,
      run_reports: { ...record.run_reports, [report.run_id]: report },
      memlog_entries: await memlogEntryCount(memlog),
    });
    return ok({ report });
  }

  return function ask_human(input: unknown): Promise<ToolEnvelope<{ report: RunReport }>> {
    return runCall(support, guard, input, {
      tool: 'ask_human',
      schema: AskHumanInputSchema,
      replayable: true,
      body: raise,
    });
  };
}
