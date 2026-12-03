import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createBootId } from '../src/store/boot.js';
import { acquireRepoLock, type RepoLock } from '../src/store/lock.js';
import { repoId as calculateRepoId } from '../src/workspace/repo-id.js';
import {
  AskHumanReasonSchema,
  GateDecisionSchema,
  HandoffReasonSchema,
  RunResultSchema,
  StatusCodeSchema,
  TicketKeySchema,
} from '../src/engine/schemas.js';
import { confirmDescriptor } from '../src/gates/channel.js';
import { createRepo } from '../src/git/repo.js';
import { createJiraSource } from '../src/remote/jira.js';
import { createDocTools } from '../src/tools/doc.js';
import { createHandoffTools } from '../src/tools/handoff.js';
import {
  PERSONA_ASK_HUMAN_REASONS,
  createPersonaAskHumanTool,
} from '../src/tools/persona-ask-human.js';
import { createRunTools } from '../src/tools/run.js';
import { createTicketTools } from '../src/tools/ticket.js';
import { repoLockPath } from '../src/workspace/paths.js';

const VERSION = '0.0.0';

async function findGitCommonDirectory(cwd: string): Promise<string | undefined> {
  const { exec } = await import('../src/run/exec.js');
  const result = await exec(['git', 'rev-parse', '--git-common-dir'], {
    cwd,
    timeoutMs: 5_000,
    envProfile: 'git',
  });
  if (result.exitCode !== 0 || result.timedOut) return undefined;
  const path = result.stdout.trim();
  if (!path) return undefined;
  return join(cwd, path);
}

async function writeDiagnostic(message: string): Promise<void> {
  const agentflowHome = process.env.AGENTFLOW_HOME ?? join(homedir(), '.agentflow');
  const path = join(agentflowHome, 'logs', 'mcp-server.log');
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${new Date().toISOString()} ${message}\n`, 'utf8');
}

function textResult(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

async function main(): Promise<void> {
  const cwd = process.cwd();
  const gitCommonDir = await findGitCommonDirectory(cwd);
  const repositoryId = gitCommonDir
    ? await calculateRepoId(async () => gitCommonDir)
    : await calculateRepoId(async () => cwd);
  const home = process.env.AGENTFLOW_HOME ?? homedir() + '/.agentflow';
  const storageRepoId = process.env.AGENTFLOW_HOME ? 'agentflow' : repositoryId;
  const lockPath = repoLockPath(home, storageRepoId);
  let lock: RepoLock | undefined;

  try {
    lock = await acquireRepoLock(lockPath, {
      startupWaitMs: 0,
      onHeartbeatError: (error) => {
        void writeDiagnostic(`Lock heartbeat failed: ${String(error)}`);
      },
    });
  } catch (error) {
    await writeDiagnostic(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }

  const bootId = createBootId();
  const server = new McpServer({ name: 'agentflow', version: VERSION });
  // The Jira source reads its credentials per call, so a missing variable fails only Jira calls.
  // The client's capabilities exist only after initialize, so they are read on each call.
  const ticketTools = createTicketTools({
    home,
    repoId: storageRepoId,
    bootId,
    workspaceRoot: cwd,
    source: createJiraSource({ env: process.env, fetch }),
    gate: {
      elicit: (form) => server.server.elicitInput(form),
      capabilities: () => server.server.getClientCapabilities(),
    },
  });
  const docTools = createDocTools({ home, repoId: storageRepoId, bootId, workspaceRoot: cwd });
  const askHumanTool = createPersonaAskHumanTool({
    home,
    repoId: storageRepoId,
    bootId,
    workspaceRoot: cwd,
  });
  // The Run tools share the Persona authorization of every Persona call; triage and trace are server-only.
  const runTools = createRunTools({
    home,
    repoId: storageRepoId,
    bootId,
    workspaceRoot: cwd,
    repo: createRepo(cwd),
  });
  server.registerTool(
    'run_report',
    {
      description:
        'Store the Run Report of the active Run: its status and result are checked, and a successful Run is attested by its commit (Persona-only).',
      inputSchema: {
        key: z.string().min(1),
        run_id: z.string().min(1),
        status: StatusCodeSchema,
        summary: z.string().optional(),
        reason: z.string().optional(),
        failure: z.unknown().optional(),
        result: RunResultSchema.optional(),
      },
    },
    async (input) => textResult(await runTools.run_report(input)),
  );
  // The Handoff a stuck, cross-module or spec-conflict Run stores before it reports status 2 (FR-24, Persona-only).
  const handoffTools = createHandoffTools({
    home,
    repoId: storageRepoId,
    bootId,
    workspaceRoot: cwd,
    repo: createRepo(cwd),
  });
  server.registerTool(
    'handoff_create',
    {
      description:
        'Store the structured Handoff of the active Run: its reason, attempts, ask and constraints; the server fills the rest (Persona-only).',
      inputSchema: {
        key: z.string().min(1),
        run_id: z.string().min(1),
        reason: HandoffReasonSchema,
        attempts: z.array(z.string().min(1)),
        ask: z.string().min(1),
        constraints: z.array(z.string().min(1)),
      },
    },
    async (input) => textResult(await handoffTools.handoff_create(input)),
  );
  server.registerTool(
    'bundle_get',
    {
      description: 'Get the budgeted, redacted Input Bundle of the active Run (Persona-only).',
      inputSchema: { key: z.string().min(1), run_id: z.string().min(1) },
    },
    async (input) => textResult(await runTools.bundle_get(input)),
  );
  server.registerTool(
    'run_tests',
    {
      description:
        'Run the configured test runner for the active Run and return its bounded results (Persona-only).',
      inputSchema: { key: z.string().min(1), run_id: z.string().min(1) },
    },
    async (input) => textResult(await runTools.run_tests(input)),
  );
  server.registerTool(
    'run_checks',
    {
      description:
        'Run the configured Checks for the active Run and return their bounded results (Persona-only).',
      inputSchema: { key: z.string().min(1), run_id: z.string().min(1) },
    },
    async (input) => textResult(await runTools.run_checks(input)),
  );
  server.registerTool(
    'start_ticket',
    {
      description:
        'List the In Execution Tickets that can be started, or start one by key (Conductor-only).',
      inputSchema: {
        key: TicketKeySchema.optional(),
        restart: z.boolean().optional(),
        run_id: z.string().optional(),
      },
    },
    async (input) => textResult(await ticketTools.start_ticket(input)),
  );
  server.registerTool(
    'stop_ticket',
    {
      description: 'Ask the human to confirm stopping a Ticket (Conductor-only).',
      inputSchema: { key: TicketKeySchema, run_id: z.string().optional() },
    },
    async (input) => textResult(await ticketTools.stop_ticket(input)),
  );
  server.registerTool(
    'skip_ticket',
    {
      description: 'Ask the human to confirm skipping a Ticket (Conductor-only).',
      inputSchema: { key: TicketKeySchema, run_id: z.string().optional() },
    },
    async (input) => textResult(await ticketTools.skip_ticket(input)),
  );
  server.registerTool(
    'commit_prepare',
    {
      description: 'Commit exactly the files one Run changed on the Feature Branch (Persona-only).',
      inputSchema: {
        key: TicketKeySchema,
        run_id: z.string().min(1),
        goal_id: z.string().min(1),
        phase: z.string().min(1),
        summary: z.string().min(1),
      },
    },
    async (input) => textResult(await ticketTools.commit_prepare(input)),
  );
  server.registerTool(
    'state_get',
    {
      description: 'Get the next directive for a Ticket.',
      inputSchema: { key: z.string(), run_id: z.string().optional() },
    },
    async (input) => textResult(await ticketTools.state_get(input)),
  );
  server.registerTool(
    'state_advance',
    {
      description:
        'Apply a stored Run Report to Ticket State, by the Run id it reports (Conductor-only).',
      inputSchema: {
        key: z.string(),
        report_run_id: z.string().min(1),
        missing_report: z.literal(true).optional(),
        // Declared only so a Persona-shaped call reaches the handler and is refused as Conductor-only.
        run_id: z.string().optional(),
      },
    },
    async (input) => textResult(await ticketTools.state_advance(input)),
  );
  server.registerTool(
    'ask_human',
    {
      description:
        'Store the Run failure with its reason and evidence, and ask the human (Persona-only).',
      inputSchema: {
        key: z.string(),
        run_id: z.string().min(1),
        reason: z.enum(PERSONA_ASK_HUMAN_REASONS),
        evidence: z.string().min(1),
      },
    },
    async (input) => textResult(await askHumanTool(input)),
  );
  server.registerTool(
    'gate_request',
    {
      description:
        'Open the pending Gate for the current Stage and ask the human for its decision.',
      inputSchema: {
        key: z.string(),
        reason: AskHumanReasonSchema.optional(),
        evidence: z.string().optional(),
        run_id: z.string().optional(),
      },
    },
    async (input) => textResult(await ticketTools.gate_request(input)),
  );
  server.registerTool(
    'gate_confirm',
    {
      description: confirmDescriptor.description,
      inputSchema: {
        key: z.string(),
        gate_id: z.string(),
        decision: GateDecisionSchema,
        note: z.string().optional(),
        run_id: z.string().optional(),
      },
      annotations: confirmDescriptor.annotations,
    },
    async (input) => textResult(await ticketTools.gate_confirm(input)),
  );
  server.registerTool(
    'doc_scaffold',
    {
      description:
        'Validate and write a Spec, Plan, Patch Plan or Correct-Course document for the active Run.',
      inputSchema: {
        key: z.string(),
        run_id: z.string(),
        kind: z.enum(['spec', 'plan', 'patch_plan', 'correct_course']),
        value: z.unknown(),
      },
    },
    async (input) => textResult(await docTools.doc_scaffold(input)),
  );

  const transport = new StdioServerTransport();
  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await lock?.release();
    } catch (error) {
      await writeDiagnostic(`Lock release failed: ${String(error)}`);
      process.exitCode = 1;
    }
    process.exit();
  };
  transport.onclose = () => void shutdown();
  process.stdin.once('end', () => void shutdown());
  process.stdin.once('close', () => void shutdown());
  transport.onerror = (error) => {
    void writeDiagnostic(`MCP transport error: ${error.message}`);
  };
  try {
    await server.connect(transport);
    await writeDiagnostic(`MCP server started for repository ${repositoryId}.`);
  } catch (error) {
    await writeDiagnostic(
      `MCP server failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
    await lock.release();
    process.exitCode = 1;
  }
}

void main().catch(async (error: unknown) => {
  await writeDiagnostic(
    `Fatal server error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
  );
  process.exitCode = 1;
});
