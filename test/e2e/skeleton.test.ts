import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { commitRecord, loadRecord } from '../../src/store/record.js';
import { makeRecord } from '../store/record-fixtures.js';
import { writeDocument } from '../../src/workspace/documents.js';
import { calculateConfigDigest } from '../../src/workspace/config-digest.js';
import { putBlob } from '../../src/store/blobs.js';
import { prepareAcceptanceRepo } from '../support/acceptance-workspace.js';
import type { TempGitRepo } from '../support/git-repo.js';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
const directories: string[] = [];
const workspaces: TempGitRepo[] = [];

async function makeHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'agentflow-e2e-'));
  directories.push(home);
  return home;
}

/**
 * A temporary git repository with the AgentFlow configuration and personas. The server runs inside it, so
 * Snapshots, pins and commits only ever touch this throwaway repository, never the developer's project.
 */
async function makeWorkspace(): Promise<TempGitRepo> {
  const repo = await prepareAcceptanceRepo();
  workspaces.push(repo);
  return repo;
}

/** The server runs in `cwd` (its workspace root); the script paths are absolute so any cwd works. */
function makeTransport(home: string, cwd: string): StdioClientTransport {
  return new StdioClientTransport({
    command: process.execPath,
    args: [
      join(projectRoot, 'node_modules/tsx/dist/cli.mjs'),
      join(projectRoot, 'bin/mcp-server.ts'),
    ],
    cwd,
    env: { ...process.env, AGENTFLOW_HOME: home },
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

let sharedRepo: TempGitRepo | undefined;

beforeAll(async () => {
  sharedRepo = await prepareAcceptanceRepo();
});

afterAll(async () => {
  await sharedRepo?.cleanup();
  sharedRepo = undefined;
});

/** The temporary repository every stdio test in this file runs its server in. */
function sharedRoot(): string {
  if (sharedRepo === undefined) throw new Error('The shared repository was not created.');
  return sharedRepo.root;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
  await Promise.all(workspaces.splice(0).map((repo) => repo.cleanup()));
});

describe('MCP skeleton', () => {
  it('issues and reports a Run over stdio and persists State', async () => {
    const home = await makeHome();
    const workspace = await makeWorkspace();
    const client = new Client({ name: 'skeleton-test', version: '1.0.0' });
    await client.connect(makeTransport(home, workspace.root));
    try {
      const issued = parseToolResult(
        await client.callTool({ name: 'state_get', arguments: { key: 'FAKE-1' } }),
      ) as {
        ok: boolean;
        data: { type: string; run: { id: string; stage: string; persona: string } };
      };
      expect(issued).toMatchObject({
        ok: true,
        data: { type: 'run_persona', run: { stage: 'spec' } },
      });
      // The Persona's own run_report call stores the report; state_advance then names it by its Run id only.
      const reported = parseToolResult(
        await client.callTool({
          name: 'run_report',
          arguments: {
            key: 'FAKE-1',
            run_id: issued.data.run.id,
            status: 0,
            summary: 'Spec written.',
            result: { kind: 'spec', scenario_ids: [], changed_paths: [] },
          },
        }),
      );
      expect(reported).toMatchObject({
        ok: true,
        data: { report: { run_id: issued.data.run.id, status: 0 } },
      });
      const advanced = parseToolResult(
        await client.callTool({
          name: 'state_advance',
          arguments: { key: 'FAKE-1', report_run_id: issued.data.run.id },
        }),
      );
      expect(advanced).toMatchObject({ ok: true, data: { state: { stage: 'spec' } } });
      const next = parseToolResult(
        await client.callTool({ name: 'state_get', arguments: { key: 'FAKE-1' } }),
      );
      expect(next).toMatchObject({ ok: true, data: { type: 'open_gate', kind: 'spec' } });
      const record = await readFile(join(home, 'agentflow', 'FAKE-1', 'record.yml'), 'utf8');
      expect(record).toContain('stage: spec');
      expect(record).toContain('status: 0');
    } finally {
      await client.close();
    }
  }, 20_000);

  it('refuses a Run from a previous server process over stdio', async () => {
    const home = await makeHome();
    const first = new Client({ name: 'first-boot-test', version: '1.0.0' });
    await first.connect(makeTransport(home, sharedRoot()));
    const issued = parseToolResult(
      await first.callTool({ name: 'state_get', arguments: { key: 'FAKE-1' } }),
    ) as { ok: boolean; data: { run: { id: string; stage: string; persona: string } } };
    await first.close();
    await waitForLockRelease(home);

    const second = new Client({ name: 'second-boot-test', version: '1.0.0' });
    await second.connect(makeTransport(home, sharedRoot()));
    try {
      const advanced = parseToolResult(
        await second.callTool({
          name: 'state_advance',
          arguments: { key: 'FAKE-1', report_run_id: issued.data.run.id },
        }),
      );
      expect(advanced).toMatchObject({ ok: false, error: { code: 'E_STALE_RUN' } });
    } finally {
      await second.close();
    }
  }, 20_000);

  it('leaves a pending effect with no registered executor pending over stdio', async () => {
    const home = await makeHome();
    await commitRecord(home, 'agentflow', 'FAKE-1', {
      ...makeRecord(),
      pending: [{ kind: 'unregistered-effect', key: 'E-1', done: false }],
    });
    const client = new Client({ name: 'pending-effect-test', version: '1.0.0' });
    await client.connect(makeTransport(home, sharedRoot()));
    try {
      const result = parseToolResult(
        await client.callTool({ name: 'state_get', arguments: { key: 'FAKE-1' } }),
      );
      expect(result).toMatchObject({ ok: false });
      expect(await loadRecord(home, 'agentflow', 'FAKE-1')).toMatchObject({
        ok: true,
        data: { pending: [{ kind: 'unregistered-effect', done: false }] },
      });
    } finally {
      await client.close();
    }
  }, 20_000);

  it('raises artifact_changed over stdio when an approved Spec is edited on disk', async () => {
    const home = await makeHome();
    const workspace = await makeHome();
    const written = await writeDocument(
      workspace,
      'FAKE-1',
      'requirements.md',
      '# Approved Spec\n',
    );
    await putBlob(home, 'agentflow', 'FAKE-1', Buffer.from('# Approved Spec\n'));
    await commitRecord(
      home,
      'agentflow',
      'FAKE-1',
      makeRecord({
        state: { stage: 'spec', waits: [], runs: {} },
        approved_versions: { spec: written.hash },
        config_digest: await calculateConfigDigest(workspace),
      }),
    );
    await writeDocument(workspace, 'FAKE-1', 'requirements.md', '# Edited Spec\n');
    const client = new Client({ name: 'freeze-test', version: '1.0.0' });
    await client.connect(makeTransport(home, workspace));
    try {
      const result = parseToolResult(
        await client.callTool({ name: 'state_get', arguments: { key: 'FAKE-1' } }),
      );
      expect(result).toMatchObject({
        ok: true,
        data: { type: 'open_gate', kind: 'ask_human', reason: 'artifact_changed' },
      });
    } finally {
      await client.close();
    }
  }, 20_000);

  it('registers the gate and document tools, and gate_confirm is always confirmed by the host', async () => {
    const home = await makeHome();
    const client = new Client({ name: 'tool-list-test', version: '1.0.0' });
    await client.connect(makeTransport(home, sharedRoot()));
    try {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      expect([...byName.keys()]).toEqual(
        expect.arrayContaining([
          'gate_request',
          'gate_confirm',
          'doc_scaffold',
          'run_report',
          'bundle_get',
          'run_tests',
          'run_checks',
          'state_advance',
        ]),
      );
      // Triage, Checks and Trace are stages the server runs itself: no tool exposes them to a Persona.
      for (const serverOnly of ['triage', 'triage_result', 'trace', 'trace_matrix', 'checks']) {
        expect(byName.has(serverOnly)).toBe(false);
      }
      expect(byName.get('gate_confirm')?.annotations).toMatchObject({
        destructiveHint: true,
        readOnlyHint: false,
      });
    } finally {
      await client.close();
    }
  }, 20_000);

  it('refuses a second server for the same repo and emits no diagnostic stdout', async () => {
    const home = await makeHome();
    const firstClient = new Client({ name: 'lock-holder-test', version: '1.0.0' });
    const firstTransport = makeTransport(home, sharedRoot());
    await firstClient.connect(firstTransport);
    const contender = spawn(
      process.execPath,
      [join(projectRoot, 'node_modules/tsx/dist/cli.mjs'), join(projectRoot, 'bin/mcp-server.ts')],
      {
        cwd: sharedRoot(),
        env: { ...process.env, AGENTFLOW_HOME: home },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    try {
      const stdout: Buffer[] = [];
      contender.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
      const stderr: Buffer[] = [];
      contender.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
      await once(contender, 'close');
      expect(contender.exitCode).toBe(1);
      expect(Buffer.concat(stdout).toString('utf8')).toBe('');
      expect(Buffer.concat(stderr).toString('utf8')).toBe('');
      const log = await readFile(join(home, 'logs', 'mcp-server.log'), 'utf8');
      expect(log).toContain('MCP server started');
      expect(log).toContain('Repository lock');
      const result = parseToolResult(
        await firstClient.callTool({ name: 'state_get', arguments: { key: 'FAKE-1' } }),
      );
      expect(result).toMatchObject({ ok: true, data: { type: 'run_persona' } });
    } finally {
      contender.kill();
      await firstClient.close();
    }
  }, 20_000);

  it('exits and releases the repo lock when the client closes stdin', async () => {
    const home = await makeHome();
    const server = spawn(
      process.execPath,
      [join(projectRoot, 'node_modules/tsx/dist/cli.mjs'), join(projectRoot, 'bin/mcp-server.ts')],
      {
        cwd: sharedRoot(),
        env: { ...process.env, AGENTFLOW_HOME: home },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    try {
      await waitForLog(home, 'MCP server started');
      server.stdin.end();
      await once(server, 'close');
      expect(server.exitCode).toBe(0);
      await expect(stat(join(home, 'agentflow', 'lock'))).rejects.toThrow();
    } finally {
      server.kill();
    }
  }, 20_000);
});

async function waitForLockRelease(home: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const released = await stat(join(home, 'agentflow', 'lock')).then(
      () => false,
      () => true,
    );
    if (released) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('The repo lock was never released.');
}

async function waitForLog(home: string, text: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const log = await readFile(join(home, 'logs', 'mcp-server.log'), 'utf8').catch(() => '');
    if (log.includes(text)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Server log never contained "${text}".`);
}
