import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fail,
  ok,
  type ServerRecord,
  type Stage,
  type StatusCode,
  type TicketSnapshot,
  type TicketSummary,
  type ToolEnvelope,
} from '../../src/engine/schemas.js';
import { createTicketTools, type TicketGateOptions } from '../../src/tools/ticket.js';
import type { TicketSource } from '../../src/remote/jira.js';
import { commitRecord, loadRecord } from '../../src/store/record.js';
import { createTempGitRepo, type TempGitRepo } from './git-repo.js';

export const REPO_ID = 'repo-a';
export const BOOT_ID = 'boot-a';
export const NOW = '2026-11-19T12:00:00.000Z';

/** A Jira stand-in: listing and Ticket fetch from memory; a key in `failing` returns E_REMOTE_FAILED. */
export class FakeTicketSource implements TicketSource {
  readonly tickets = new Map<string, TicketSnapshot>();
  readonly failing = new Set<string>();

  add(key: string, summary = `Summary of ${key}`): void {
    this.tickets.set(key, {
      key,
      summary,
      description: `Description of ${key}`,
      comments: [],
      links: [],
      attachments: [],
      linked_issues: [],
      external_urls: [],
    });
  }

  async listTickets(): Promise<ToolEnvelope<TicketSummary[]>> {
    return ok([...this.tickets.values()].map(({ key, summary }) => ({ key, summary })));
  }

  async getTicket(key: string): Promise<ToolEnvelope<TicketSnapshot>> {
    const ticket = this.tickets.get(key);
    if (!ticket || this.failing.has(key)) {
      return fail({ code: 'E_REMOTE_FAILED', message: `Jira did not return ${key}.` });
    }
    return ok(ticket);
  }
}

export interface TicketHarness {
  repo: TempGitRepo;
  home: string;
  source: FakeTicketSource;
  tools: ReturnType<typeof createTicketTools>;
}

const openHarnesses: TicketHarness[] = [];

/** A real temporary repository, a temporary AGENTFLOW home, and three In Execution Tickets. */
export async function createTicketHarness(gate: TicketGateOptions = {}): Promise<TicketHarness> {
  const repo = await createTempGitRepo();
  const home = await mkdtemp(join(tmpdir(), 'agentflow-ticket-home-'));
  const source = new FakeTicketSource();
  for (const key of ['PROJ-1', 'PROJ-2', 'PROJ-3']) source.add(key);
  let sequence = 0;
  const tools = createTicketTools({
    home,
    repoId: REPO_ID,
    bootId: BOOT_ID,
    workspaceRoot: repo.root,
    source,
    gitEnvironment: repo.environment,
    gate,
    now: () => NOW,
    ids: () => `R-${++sequence}`,
  });
  const harness: TicketHarness = { repo, home, source, tools };
  openHarnesses.push(harness);
  return harness;
}

/** Removes every repository and home a test opened. Call from afterEach. */
export async function disposeTicketHarnesses(): Promise<void> {
  for (const { repo, home } of openHarnesses.splice(0)) {
    await repo.cleanup();
    await rm(home, { recursive: true, force: true });
  }
}

export function recordFile(home: string, key: string): string {
  return join(home, REPO_ID, key, 'record.yml');
}

export function memlogFile(home: string, key: string): string {
  return join(home, REPO_ID, key, 'memlog.md');
}

export function toolCallsFile(home: string, key: string): string {
  return join(home, REPO_ID, key, 'tool-calls.yml');
}

/** The Ticket's record folder, which exists only once the Ticket has a record. */
export function recordFolder(home: string, key: string): string {
  return join(home, REPO_ID, key);
}

/**
 * Rewrites a Ticket's record as a decision's effect would leave it (a Run issued, a Gate reached),
 * through the record store so the write is validated like any other.
 */
export async function editRecord(
  home: string,
  key: string,
  edit: (record: ServerRecord) => ServerRecord,
): Promise<void> {
  const saved = await commitRecord(home, REPO_ID, key, edit(await recordOf(home, key)));
  if (!saved.ok) throw new Error(saved.error.message);
}

/**
 * Makes the engine issue a spec Run with `runId`, as a decision's effect would: the Ticket is at spec,
 * no Stage is previous, and the Run has no start Snapshot yet.
 */
export function issueSpecRun(home: string, key: string, runId: string): Promise<void> {
  return editRecord(home, key, (record) => ({
    ...record,
    state: {
      ...record.state,
      stage: 'spec',
      waits: [],
      previous_stage: undefined,
      runs: { [runId]: { id: runId, stage: 'spec', persona: 'intake', boot_id: BOOT_ID } },
    },
  }));
}

/**
 * Stores the Run Report a Persona's run_report tool would store for `runId`, so state_advance reads it
 * from the record. Status 0 for a spec Run needs no commit; the report carries no chat-supplied status.
 */
export function storeRunReport(
  home: string,
  key: string,
  runId: string,
  status: StatusCode = 0,
  stage: Stage = 'spec',
): Promise<void> {
  return editRecord(home, key, (record) => ({
    ...record,
    run_reports: {
      ...record.run_reports,
      [runId]: { run_id: runId, stage, persona: 'intake', status },
    },
  }));
}

export function ticketJsonFile(repoRoot: string, key: string): string {
  return join(repoRoot, '.agentflow', 'tickets', key, 'ticket.json');
}

export async function recordOf(home: string, key: string): Promise<ServerRecord> {
  const loaded = await loadRecord(home, REPO_ID, key);
  if (!loaded.ok) throw new Error(loaded.error.message);
  return loaded.data;
}

export async function readText(path: string): Promise<string> {
  return readFile(path, 'utf8');
}
