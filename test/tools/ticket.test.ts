import { existsSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCodeSchema, TicketSnapshotSchema } from '../../src/engine/schemas.js';
import { commitRecord, loadRecord } from '../../src/store/record.js';
import { calculateConfigDigest } from '../../src/workspace/config-digest.js';
import { FAKE_TICKET_KEY } from '../../src/tools/fake-ticket.js';
import { makeRecord } from '../store/record-fixtures.js';
import {
  REPO_ID,
  NOW,
  createTicketHarness,
  disposeTicketHarnesses,
  issueSpecRun,
  storeRunReport,
  memlogFile,
  readText,
  recordFile,
  recordFolder,
  recordOf,
  ticketJsonFile,
  toolCallsFile,
} from '../support/ticket-harness.js';

afterEach(disposeTicketHarnesses);

async function seedRecord(home: string, key: string, stage: 'skipped' | 'stopped' | 'done') {
  const saved = await commitRecord(
    home,
    REPO_ID,
    key,
    makeRecord({ state: { stage, waits: [], runs: {} } }),
  );
  if (!saved.ok) throw new Error(saved.error.message);
}

describe('ticket listing', () => {
  it('lists the active Ticket first, then In Execution Tickets that have no record', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });

    expect(await harness.tools.ticket_list({})).toMatchObject({
      ok: true,
      data: {
        tickets: [
          { key: 'PROJ-1', status: 'active' },
          { key: 'PROJ-2', status: 'new' },
          { key: 'PROJ-3', status: 'new' },
        ],
      },
    });
  });

  it('never lists a Ticket with a record in any Stage, including an archived one', async () => {
    const harness = await createTicketHarness();
    for (const key of ['PROJ-4', 'PROJ-5', 'PROJ-6', 'PROJ-7']) harness.source.add(key);
    await seedRecord(harness.home, 'PROJ-5', 'skipped');
    await seedRecord(harness.home, 'PROJ-6', 'stopped');
    await seedRecord(harness.home, 'PROJ-7', 'done');
    await seedRecord(harness.home, 'PROJ-4', 'stopped');
    await rename(
      join(harness.home, REPO_ID, 'PROJ-4'),
      join(harness.home, REPO_ID, 'PROJ-4.archived-2026-11-18T09-00-00-000Z'),
    );

    expect(await harness.tools.ticket_list({})).toMatchObject({
      ok: true,
      data: { tickets: [{ key: 'PROJ-1' }, { key: 'PROJ-2' }, { key: 'PROJ-3' }] },
    });
  });

  it('start_ticket without a key returns the same listing', async () => {
    const harness = await createTicketHarness();

    expect(await harness.tools.start_ticket({})).toEqual(await harness.tools.ticket_list({}));
  });
});

describe('start_ticket', () => {
  it('refuses E_TICKET_ACTIVE and names the Ticket that is already active', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });

    expect(await harness.tools.start_ticket({ key: 'PROJ-2' })).toMatchObject({
      ok: false,
      error: { code: 'E_TICKET_ACTIVE', message: expect.stringContaining('PROJ-1') },
    });
  });

  it('refuses a dirty working tree and lists the changed files', async () => {
    const harness = await createTicketHarness();
    await harness.repo.writeFile('src/app.ts', 'export const app = 1;\n');

    expect(await harness.tools.start_ticket({ key: 'PROJ-1' })).toMatchObject({
      ok: false,
      error: { code: 'E_TREE_DIRTY', message: expect.stringContaining('src/app.ts') },
    });
  });

  it('creates the Feature Branch and records the baseline Snapshot and HEAD', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });

    const head = (await harness.repo.git(['rev-parse', 'HEAD'])).trim();
    const branch = (await harness.repo.git(['branch', '--show-current'])).trim();
    const record = await recordOf(harness.home, 'PROJ-1');

    expect(branch).toBe('agentflow/PROJ-1');
    expect(record.snapshots.baseline).toMatchObject({ head, created_at: NOW, paths: [] });
    expect(record.snapshots.baseline?.id).toMatch(/^[0-9a-f]{40}$/);
  });

  it('writes ticket.json through the server with the Ticket snapshot', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });

    const text = await readText(ticketJsonFile(harness.repo.root, 'PROJ-1'));
    const written: unknown = JSON.parse(text);

    expect(TicketSnapshotSchema.parse(written)).toMatchObject({
      key: 'PROJ-1',
      summary: 'Summary of PROJ-1',
    });
  });

  it('records the config digest and writes the Memlog first entry with its graph row id', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });

    const record = await recordOf(harness.home, 'PROJ-1');

    expect(record.config_digest).toBe(await calculateConfigDigest(harness.repo.root));
    expect(record.memlog_entries).toBe(1);
    expect(await readText(memlogFile(harness.home, 'PROJ-1'))).toContain('row_id: G-1');
  });

  it('starts State at spec with counters at zero and returns the first directive', async () => {
    const harness = await createTicketHarness();

    expect(await harness.tools.start_ticket({ key: 'PROJ-1' })).toMatchObject({
      ok: true,
      data: { type: 'run_persona', run: { id: 'R-1', stage: 'spec', persona: 'intake' } },
    });
    const record = await recordOf(harness.home, 'PROJ-1');
    expect(record.state).toMatchObject({ stage: 'spec', runs: { 'R-1': { id: 'R-1' } } });
    expect(record.counters.ticket).toEqual({ patch_loops: 0, ask_human: 0 });
  });

  it('returns E_REMOTE_FAILED and creates neither a record nor a branch', async () => {
    const harness = await createTicketHarness();
    harness.source.add('PROJ-9');
    harness.source.failing.add('PROJ-9');

    expect(await harness.tools.start_ticket({ key: 'PROJ-9' })).toMatchObject({
      ok: false,
      error: { code: 'E_REMOTE_FAILED' },
    });
    expect((await loadRecord(harness.home, REPO_ID, 'PROJ-9')).ok).toBe(false);
    expect(await harness.repo.git(['branch', '--list', 'agentflow/PROJ-9'])).toBe('');
  });

  it('resumes the active Ticket on a repeat start without a new branch or record', async () => {
    const harness = await createTicketHarness();
    const first = await harness.tools.start_ticket({ key: 'PROJ-1' });
    const recordBefore = await readText(recordFile(harness.home, 'PROJ-1'));
    const branchesBefore = await harness.repo.git(['branch', '--list']);

    const second = await harness.tools.start_ticket({ key: 'PROJ-1' });

    expect(second).toEqual(first);
    expect(await readText(recordFile(harness.home, 'PROJ-1'))).toBe(recordBefore);
    expect(await harness.repo.git(['branch', '--list'])).toBe(branchesBefore);
  });

  it('refuses start_ticket called with a Run id', async () => {
    const harness = await createTicketHarness();

    expect(await harness.tools.start_ticket({ key: 'PROJ-1', run_id: 'R-agent' })).toMatchObject({
      ok: false,
      error: { code: 'E_NOT_AUTHORIZED' },
    });
  });
});

describe('state tools serve real Ticket keys', () => {
  it('serves a started Ticket, returns E_INVALID_TRANSITION for an unknown key, and keeps FAKE-1 working', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });

    expect(await harness.tools.state_get({ key: 'PROJ-1' })).toMatchObject({
      ok: true,
      data: { type: 'run_persona', run: { id: 'R-1' } },
    });
    await storeRunReport(harness.home, 'PROJ-1', 'R-1');
    expect(
      await harness.tools.state_advance({ key: 'PROJ-1', report_run_id: 'R-1' }),
    ).toMatchObject({
      ok: true,
      data: { state: { stage: 'spec' } },
    });
    expect(await harness.tools.state_get({ key: 'PROJ-1' })).toMatchObject({
      ok: true,
      data: { type: 'open_gate', kind: 'spec' },
    });
    expect(await harness.tools.state_get({ key: FAKE_TICKET_KEY })).toMatchObject({
      ok: true,
      data: { type: 'run_persona' },
    });
    expect(await harness.tools.state_get({ key: 'PROJ-404' })).toMatchObject({
      ok: false,
      error: { code: 'E_INVALID_TRANSITION' },
    });
    expect((await loadRecord(harness.home, REPO_ID, 'PROJ-404')).ok).toBe(false);
  });
});

describe('error codes', () => {
  it('E_TICKET_ACTIVE is a known error code', () => {
    expect(ErrorCodeSchema.safeParse('E_TICKET_ACTIVE').success).toBe(true);
  });
});

describe('attribution in the State Tool', () => {
  it('start_ticket records the first Run start Snapshot as the baseline', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });

    const record = await recordOf(harness.home, 'PROJ-1');

    expect(record.snapshots['R-1:start']).toEqual(record.snapshots.baseline);
  });

  it('state_get records the start Snapshot of a Run it serves', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });
    await issueSpecRun(harness.home, 'PROJ-1', 'R-2');

    expect(await harness.tools.state_get({ key: 'PROJ-1' })).toMatchObject({
      ok: true,
      data: { type: 'run_persona', run: { id: 'R-2' } },
    });
    const record = await recordOf(harness.home, 'PROJ-1');
    expect(record.snapshots['R-2:start']).toMatchObject({
      id: expect.stringMatching(/^[0-9a-f]{40}$/),
      paths: [],
    });
  });

  it('raises Ask Human unattributed_change before a Run is issued, and lists the changed file', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });
    await harness.repo.writeFile('notes.txt', 'hand edit\n');
    await issueSpecRun(harness.home, 'PROJ-1', 'R-2');

    const directive = await harness.tools.state_get({ key: 'PROJ-1' });
    const record = await recordOf(harness.home, 'PROJ-1');

    expect(directive).toMatchObject({
      ok: true,
      data: { type: 'open_gate', kind: 'ask_human', reason: 'unattributed_change' },
    });
    expect(record.state).toMatchObject({ stage: 'ask_human', previous_stage: 'spec' });
    expect(record.state.runs).toEqual({});
    expect(record.snapshots['R-2:start']).toBeUndefined();
    expect(await readText(memlogFile(harness.home, 'PROJ-1'))).toContain('notes.txt');
  });

  it('does not raise again for the same tree once the Ticket returns to its Stage with the next Run', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });
    await harness.repo.writeFile('notes.txt', 'hand edit\n');
    await issueSpecRun(harness.home, 'PROJ-1', 'R-2');

    expect(await harness.tools.state_get({ key: 'PROJ-1' })).toMatchObject({
      ok: true,
      data: { type: 'open_gate', kind: 'ask_human', reason: 'unattributed_change' },
    });
    await issueSpecRun(harness.home, 'PROJ-1', 'R-3');

    expect(await harness.tools.state_get({ key: 'PROJ-1' })).toMatchObject({
      ok: true,
      data: { type: 'run_persona', run: { id: 'R-3' } },
    });
  });

  it('the spec Gate does not open while the tree holds an unattributed change', async () => {
    const harness = await createTicketHarness({ capabilities: { elicitation: { form: {} } } });
    await harness.tools.start_ticket({ key: 'PROJ-1' });
    await harness.repo.writeFile('.agentflow/tickets/PROJ-1/requirements.md', '# Spec\n');
    await storeRunReport(harness.home, 'PROJ-1', 'R-1');
    await harness.tools.state_advance({ key: 'PROJ-1', report_run_id: 'R-1' });
    await harness.repo.writeFile('notes.txt', 'hand edit\n');

    const opened = await harness.tools.gate_request({ key: 'PROJ-1' });
    const record = await recordOf(harness.home, 'PROJ-1');

    expect(opened).toMatchObject({
      ok: false,
      error: { code: 'E_INVALID_TRANSITION', message: expect.stringContaining('state_get') },
    });
    expect(record.state).toMatchObject({ stage: 'ask_human', previous_stage: 'spec' });
    expect(record.pending_gates).toEqual([]);
    expect(await readText(memlogFile(harness.home, 'PROJ-1'))).toContain('notes.txt');
  });

  it('the spec Gate opens when the tree matches the last Snapshot', async () => {
    const harness = await createTicketHarness({ capabilities: { elicitation: { form: {} } } });
    await harness.tools.start_ticket({ key: 'PROJ-1' });
    await harness.repo.writeFile('.agentflow/tickets/PROJ-1/requirements.md', '# Spec\n');
    await storeRunReport(harness.home, 'PROJ-1', 'R-1');
    await harness.tools.state_advance({ key: 'PROJ-1', report_run_id: 'R-1' });

    expect(await harness.tools.gate_request({ key: 'PROJ-1' })).toMatchObject({
      ok: true,
      data: { kind: 'spec', pending: true },
    });
  });
});

describe('Tool-Call Log for the start and lifecycle tools', () => {
  it('start_ticket and ticket_list append their calls to the active Ticket log', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });
    await harness.tools.ticket_list({});

    const log = await readText(toolCallsFile(harness.home, 'PROJ-1'));

    expect(log).toContain('tool: start_ticket');
    expect(log).toContain('tool: ticket_list');
  });

  it('a refused stop_ticket with a Run id is logged on its Ticket', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });

    await harness.tools.stop_ticket({ key: 'PROJ-1', run_id: 'R-agent' });
    const log = await readText(toolCallsFile(harness.home, 'PROJ-1'));

    expect(log).toContain('tool: stop_ticket');
    expect(log).toContain('E_NOT_AUTHORIZED');
  });

  it('a refused call for a Ticket with no record creates no Ticket folder', async () => {
    const harness = await createTicketHarness();

    expect(await harness.tools.stop_ticket({ key: 'PROJ-404' })).toMatchObject({ ok: false });
    expect(await harness.tools.start_ticket({ key: 'PROJ-404' })).toMatchObject({ ok: false });
    expect(existsSync(recordFolder(harness.home, 'PROJ-404'))).toBe(false);
  });

  it('a start refused for another active Ticket creates no folder for the refused Ticket', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });

    expect(await harness.tools.start_ticket({ key: 'PROJ-2' })).toMatchObject({
      ok: false,
      error: { code: 'E_TICKET_ACTIVE' },
    });
    expect(existsSync(recordFolder(harness.home, 'PROJ-2'))).toBe(false);
  });
});
