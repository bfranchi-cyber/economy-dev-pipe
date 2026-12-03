import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createTicketTools } from '../../src/tools/ticket.js';
import { createTempGitRepo, TEST_IDENTITY, type TempGitRepo } from '../support/git-repo.js';
import { installPersonas } from '../support/run-fixtures.js';
import {
  BOOT_ID,
  FakeTicketSource,
  NOW,
  REPO_ID,
  editRecord,
  issueSpecRun,
  memlogFile,
  recordOf,
  ticketJsonFile,
} from '../support/ticket-harness.js';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function openRepo(): Promise<TempGitRepo> {
  const repo = await createTempGitRepo();
  cleanups.push(() => repo.cleanup());
  return repo;
}

async function openHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'agentflow-intake-home-'));
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
  return home;
}

/** The Conductor tools over a fake two-Ticket source and a real temporary repository. */
function openTools(repo: TempGitRepo, home: string): ReturnType<typeof createTicketTools> {
  const source = new FakeTicketSource();
  source.add('PROJ-1');
  source.add('PROJ-2');
  let sequence = 0;
  return createTicketTools({
    home,
    repoId: REPO_ID,
    bootId: BOOT_ID,
    workspaceRoot: repo.root,
    source,
    gitEnvironment: repo.environment,
    now: () => NOW,
    ids: () => `R-${++sequence}`,
  });
}

async function git(repo: TempGitRepo, args: readonly string[]): Promise<string> {
  return (await repo.git(args)).trim();
}

/**
 * Moves the started Ticket to an implement:green Run R-1 for Goal G1, the only Run commit_prepare may
 * serve, and installs the shipped personas the Persona guard reads. R-1's start Snapshot is kept.
 */
async function moveToImplementRun(repo: TempGitRepo, home: string): Promise<void> {
  await installPersonas(repo.root);
  await editRecord(home, 'PROJ-1', (record) => ({
    ...record,
    state: {
      stage: 'implement:green',
      waits: [],
      runs: {
        'R-1': { id: 'R-1', stage: 'implement:green', persona: 'implementer', boot_id: BOOT_ID },
      },
      cursor: { wave: 1, goal: 'G1', phase: 'green', goals: { G1: 'in_progress' } },
    },
  }));
}

describe('Expected demo: list, start, and a Run commits its own file alone', () => {
  it('lists the In Execution Tickets, starts one, and commits only the Run file', async () => {
    const repo = await openRepo();
    const home = await openHome();
    const tools = openTools(repo, home);

    expect(await tools.start_ticket({})).toEqual({
      ok: true,
      data: {
        tickets: [
          { key: 'PROJ-1', summary: 'Summary of PROJ-1', status: 'new' },
          { key: 'PROJ-2', summary: 'Summary of PROJ-2', status: 'new' },
        ],
      },
    });

    expect(await tools.start_ticket({ key: 'PROJ-1' })).toMatchObject({
      ok: true,
      data: { type: 'run_persona', run: { id: 'R-1', stage: 'spec', persona: 'intake' } },
    });
    expect(await git(repo, ['branch', '--show-current'])).toBe('agentflow/PROJ-1');
    expect(existsSync(ticketJsonFile(repo.root, 'PROJ-1'))).toBe(true);
    expect((await recordOf(home, 'PROJ-1')).state).toMatchObject({ stage: 'spec' });
    expect(await tools.start_ticket({})).toEqual({
      ok: true,
      data: {
        tickets: [
          { key: 'PROJ-1', summary: 'Summary of PROJ-1', status: 'active' },
          { key: 'PROJ-2', summary: 'Summary of PROJ-2', status: 'new' },
        ],
      },
    });

    await moveToImplementRun(repo, home);
    await repo.writeFile('src/feature.ts', 'export const feature = 1;\n');
    expect(
      await tools.commit_prepare({
        key: 'PROJ-1',
        run_id: 'R-1',
        goal_id: 'G1',
        phase: 'green',
        summary: 'add feature',
      }),
    ).toMatchObject({ ok: true, data: { status: 'committed', paths: ['src/feature.ts'] } });

    expect(await git(repo, ['show', '--name-only', '--format=', 'HEAD'])).toBe('src/feature.ts');
    expect(await git(repo, ['show', '-s', '--format=%s', 'HEAD'])).toBe(
      'PROJ-1 G1 green: add feature',
    );
    expect(await git(repo, ['show', '-s', '--format=%an <%ae>', 'HEAD'])).toBe(
      `${TEST_IDENTITY.name} <${TEST_IDENTITY.email}>`,
    );
  }, 30_000);

  it('keeps the hand edit out of the commit and reports it as unattributed at the next Run start', async () => {
    const repo = await openRepo();
    const home = await openHome();
    const tools = openTools(repo, home);
    await tools.start_ticket({ key: 'PROJ-1' });
    await moveToImplementRun(repo, home);
    await repo.writeFile('src/feature.ts', 'export const feature = 1;\n');
    await tools.commit_prepare({
      key: 'PROJ-1',
      run_id: 'R-1',
      goal_id: 'G1',
      phase: 'green',
      summary: 'add feature',
    });

    await repo.writeFile('notes.txt', 'edited by hand\n');

    expect(await git(repo, ['diff', '--cached', '--name-only'])).toBe('');
    expect(await git(repo, ['ls-files'])).toBe('README.md\nsrc/feature.ts');
    expect((await git(repo, ['status', '--porcelain'])).split('\n').sort()).toEqual([
      '?? .agentflow/',
      '?? notes.txt',
    ]);
    expect(await readFile(join(repo.root, 'notes.txt'), 'utf8')).toBe('edited by hand\n');

    await issueSpecRun(home, 'PROJ-1', 'R-2');
    expect(await tools.state_get({ key: 'PROJ-1' })).toMatchObject({
      ok: true,
      data: { type: 'open_gate', kind: 'ask_human', reason: 'unattributed_change' },
    });
    const memlog = await readFile(memlogFile(home, 'PROJ-1'), 'utf8');
    expect(memlog).toContain('notes.txt');
    expect(memlog).not.toContain('src/feature.ts');
  }, 30_000);
});

const SERVER_TOOLS = [
  'start_ticket',
  'stop_ticket',
  'skip_ticket',
  'commit_prepare',
  'gate_request',
  'gate_confirm',
  'doc_scaffold',
  'state_get',
  'state_advance',
];

/** The server's environment: the test's git config and home, with every Jira variable removed. */
function serverEnvironment(repo: TempGitRepo, home: string): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...repo.environment, AGENTFLOW_HOME: home })) {
    if (value !== undefined && !name.startsWith('JIRA_')) environment[name] = value;
  }
  return environment;
}

function makeTransport(repo: TempGitRepo, home: string): StdioClientTransport {
  return new StdioClientTransport({
    command: process.execPath,
    args: [
      join(projectRoot, 'node_modules/tsx/dist/cli.mjs'),
      join(projectRoot, 'bin/mcp-server.ts'),
    ],
    cwd: repo.root,
    env: serverEnvironment(repo, home),
    stderr: 'pipe',
  });
}

function parseToolResult(result: Awaited<ReturnType<Client['callTool']>>): unknown {
  if (!('content' in result) || !Array.isArray(result.content)) {
    throw new Error('MCP tool response had no content payload.');
  }
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content.find((block) => block.type === 'text')?.text;
  if (!text) throw new Error('MCP tool response had no text payload.');
  return JSON.parse(text) as unknown;
}

describe('server registration over stdio', () => {
  it('registers the Conductor and Persona tools, and gate_confirm stays a host-confirmed tool', async () => {
    const repo = await openRepo();
    const home = await openHome();
    const client = new Client({ name: 'intake-tool-list-test', version: '1.0.0' });
    await client.connect(makeTransport(repo, home));
    try {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      expect([...byName.keys()]).toEqual(expect.arrayContaining(SERVER_TOOLS));
      expect(byName.get('gate_confirm')?.annotations).toMatchObject({
        destructiveHint: true,
        readOnlyHint: false,
      });
    } finally {
      await client.close();
    }
  }, 20_000);

  it('fails start_ticket with E_CREDENTIALS_MISSING naming the variable, and the server stays up', async () => {
    const repo = await openRepo();
    const home = await openHome();
    const client = new Client({ name: 'intake-credentials-test', version: '1.0.0' });
    await client.connect(makeTransport(repo, home));
    try {
      expect(
        parseToolResult(
          await client.callTool({ name: 'start_ticket', arguments: { key: 'PROJ-1' } }),
        ),
      ).toMatchObject({
        ok: false,
        error: { code: 'E_CREDENTIALS_MISSING', message: expect.stringContaining('JIRA_BASE_URL') },
      });
      expect(
        parseToolResult(await client.callTool({ name: 'state_get', arguments: { key: 'FAKE-1' } })),
      ).toMatchObject({ ok: true, data: { type: 'run_persona' } });
    } finally {
      await client.close();
    }
  }, 20_000);
});
