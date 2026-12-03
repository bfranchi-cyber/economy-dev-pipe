import { readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadRecord } from '../../src/store/record.js';
import {
  BOOT_ID,
  REPO_ID,
  createTicketHarness,
  disposeTicketHarnesses,
  readText,
  recordOf,
  ticketJsonFile,
  type TicketHarness,
} from '../support/ticket-harness.js';

afterEach(disposeTicketHarnesses);

const RUN_ID = { run_id: 'R-agent' } as const;

/** Archived records of one Ticket: the folders renamed by a restart. */
async function archivesOf(home: string, key: string): Promise<string[]> {
  const entries = await readdir(join(home, REPO_ID));
  return entries.filter((name) => name.startsWith(`${key}.archived-`));
}

async function startAndStop(harness: TicketHarness, key: string): Promise<void> {
  await harness.tools.start_ticket({ key });
  await harness.tools.stop_ticket({ key });
}

describe('stop_ticket', () => {
  it('moves State to confirm_action and opens the Gate without stopping the Ticket', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });

    expect(await harness.tools.stop_ticket({ key: 'PROJ-1' })).toMatchObject({
      ok: true,
      data: { id: 'GR-1', kind: 'confirm_action', channel: 'tool_confirmation', pending: true },
    });
    const record = await recordOf(harness.home, 'PROJ-1');
    expect(record.state).toMatchObject({
      stage: 'confirm_action',
      pending_action: 'stop',
      previous_stage: 'spec',
    });
    expect(record.state.runs).toEqual({});
    expect(record.gate_records).toEqual([]);
    expect(record.pending_gates).toHaveLength(1);
  });

  it('approve completes the stop with stopped and a stopped_reason from the note', async () => {
    const harness = await createTicketHarness();
    await startAndStop(harness, 'PROJ-1');

    expect(
      await harness.tools.gate_confirm({
        key: 'PROJ-1',
        gate_id: 'GR-1',
        decision: 'approve',
        note: 'Moved to another sprint',
      }),
    ).toMatchObject({
      ok: true,
      data: { state: { stage: 'stopped', stopped_reason: 'Moved to another sprint' } },
    });
    const record = await recordOf(harness.home, 'PROJ-1');
    expect(record.state).toMatchObject({
      stage: 'stopped',
      stopped_reason: 'Moved to another sprint',
    });
    expect(record.state.pending_action).toBeUndefined();
    expect(record.pending_gates).toEqual([]);
    expect(record.gate_records).toHaveLength(1);
  });

  it('reject returns to the previous Stage and changes nothing else', async () => {
    const harness = await createTicketHarness();
    await startAndStop(harness, 'PROJ-1');
    const before = await recordOf(harness.home, 'PROJ-1');

    expect(
      await harness.tools.gate_confirm({ key: 'PROJ-1', gate_id: 'GR-1', decision: 'reject' }),
    ).toMatchObject({ ok: true, data: { state: { stage: 'spec' } } });
    const after = await recordOf(harness.home, 'PROJ-1');
    expect(after.state).toMatchObject({ stage: 'spec' });
    expect(Object.values(after.state.runs)).toEqual([
      expect.objectContaining({ stage: 'spec', persona: 'intake', boot_id: BOOT_ID }),
    ]);
    expect(after.state.pending_action).toBeUndefined();
    expect(after.state.previous_stage).toBeUndefined();
    expect(after.approved_versions).toEqual(before.approved_versions);
    expect(after.snapshots).toEqual(before.snapshots);
    expect(after.counters).toEqual(before.counters);
  });

  it('an elicitation approve completes stop_ticket in one call through gate_request', async () => {
    const harness = await createTicketHarness({
      capabilities: { elicitation: { form: {} } },
      elicit: async () => ({ action: 'accept', content: { decision: 'approve' } }),
    });
    await harness.tools.start_ticket({ key: 'PROJ-1' });

    expect(await harness.tools.stop_ticket({ key: 'PROJ-1' })).toMatchObject({
      ok: true,
      data: { state: { stage: 'stopped' } },
    });
  });
});

describe('lifecycle tools are Conductor-only and take no decision', () => {
  it('refuses a Run id on every lifecycle tool and changes nothing', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });

    expect(await harness.tools.stop_ticket({ key: 'PROJ-1', ...RUN_ID })).toMatchObject({
      ok: false,
      error: { code: 'E_NOT_AUTHORIZED' },
    });
    expect(await harness.tools.skip_ticket({ key: 'PROJ-2', ...RUN_ID })).toMatchObject({
      ok: false,
      error: { code: 'E_NOT_AUTHORIZED' },
    });
    expect(
      await harness.tools.start_ticket({ key: 'PROJ-1', restart: true, ...RUN_ID }),
    ).toMatchObject({ ok: false, error: { code: 'E_NOT_AUTHORIZED' } });
    expect((await recordOf(harness.home, 'PROJ-1')).state.stage).toBe('spec');
  });

  it('rejects a decision argument on every lifecycle tool (strict input)', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });

    expect(await harness.tools.stop_ticket({ key: 'PROJ-1', decision: 'approve' })).toMatchObject({
      ok: false,
      error: { code: 'E_BAD_INPUT' },
    });
    expect(await harness.tools.skip_ticket({ key: 'PROJ-2', decision: 'approve' })).toMatchObject({
      ok: false,
      error: { code: 'E_BAD_INPUT' },
    });
    expect(
      await harness.tools.start_ticket({ key: 'PROJ-1', restart: true, decision: 'approve' }),
    ).toMatchObject({ ok: false, error: { code: 'E_BAD_INPUT' } });
    expect((await recordOf(harness.home, 'PROJ-1')).state.stage).toBe('spec');
  });
});

describe('skip_ticket', () => {
  it('writes a minimal record at confirm_action for a never-started Ticket', async () => {
    const harness = await createTicketHarness();

    expect(await harness.tools.skip_ticket({ key: 'PROJ-2' })).toMatchObject({
      ok: true,
      data: { id: 'GR-1', kind: 'confirm_action', pending: true },
    });
    const record = await recordOf(harness.home, 'PROJ-2');
    expect(record.state).toMatchObject({
      stage: 'confirm_action',
      pending_action: 'skip',
      previous_stage: 'start',
    });
    expect(await harness.tools.ticket_list({})).toMatchObject({
      ok: true,
      data: { tickets: [{ key: 'PROJ-1' }, { key: 'PROJ-3' }] },
    });
  });

  it('approve sets skipped, and the Ticket is never listed or started again', async () => {
    const harness = await createTicketHarness();
    await harness.tools.skip_ticket({ key: 'PROJ-2' });

    expect(
      await harness.tools.gate_confirm({ key: 'PROJ-2', gate_id: 'GR-1', decision: 'approve' }),
    ).toMatchObject({ ok: true, data: { state: { stage: 'skipped' } } });
    expect(await harness.tools.ticket_list({})).toMatchObject({
      ok: true,
      data: { tickets: [{ key: 'PROJ-1' }, { key: 'PROJ-3' }] },
    });
    expect(await harness.tools.start_ticket({ key: 'PROJ-2' })).toMatchObject({
      ok: false,
      error: { code: 'E_INVALID_TRANSITION' },
    });
  });

  it('reject removes the minimal record so the Ticket is listed again', async () => {
    const harness = await createTicketHarness();
    await harness.tools.skip_ticket({ key: 'PROJ-2' });

    expect(
      await harness.tools.gate_confirm({ key: 'PROJ-2', gate_id: 'GR-1', decision: 'reject' }),
    ).toMatchObject({ ok: true });
    expect((await loadRecord(harness.home, REPO_ID, 'PROJ-2')).ok).toBe(false);
    expect(await harness.tools.ticket_list({})).toMatchObject({
      ok: true,
      data: { tickets: [{ key: 'PROJ-1' }, { key: 'PROJ-2' }, { key: 'PROJ-3' }] },
    });
  });

  it('refuses to skip a Ticket that has already started', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });

    expect(await harness.tools.skip_ticket({ key: 'PROJ-1' })).toMatchObject({
      ok: false,
      error: { code: 'E_INVALID_TRANSITION' },
    });
  });
});

describe('start_ticket with restart', () => {
  it('refuses a restart unless the Ticket is stopped', async () => {
    const harness = await createTicketHarness();
    await harness.tools.start_ticket({ key: 'PROJ-1' });

    expect(await harness.tools.start_ticket({ key: 'PROJ-1', restart: true })).toMatchObject({
      ok: false,
      error: { code: 'E_INVALID_TRANSITION' },
    });
  });

  it('opens confirm_action and archives nothing until the human approves', async () => {
    const harness = await createTicketHarness();
    await startAndStop(harness, 'PROJ-1');
    await harness.tools.gate_confirm({ key: 'PROJ-1', gate_id: 'GR-1', decision: 'approve' });

    expect(await harness.tools.start_ticket({ key: 'PROJ-1', restart: true })).toMatchObject({
      ok: true,
      data: { id: 'GR-2', kind: 'confirm_action', pending: true },
    });
    const record = await recordOf(harness.home, 'PROJ-1');
    expect(record.state).toMatchObject({
      stage: 'confirm_action',
      pending_action: 'restart',
      previous_stage: 'stopped',
    });
    expect(await archivesOf(harness.home, 'PROJ-1')).toEqual([]);
  });

  it('approve archives the old record and starts a new one at spec with the same Ticket snapshot', async () => {
    const harness = await createTicketHarness();
    await startAndStop(harness, 'PROJ-1');
    await harness.tools.gate_confirm({
      key: 'PROJ-1',
      gate_id: 'GR-1',
      decision: 'approve',
      note: 'Moved',
    });
    const snapshotBefore = await readText(ticketJsonFile(harness.repo.root, 'PROJ-1'));
    await harness.tools.start_ticket({ key: 'PROJ-1', restart: true });

    expect(
      await harness.tools.gate_confirm({ key: 'PROJ-1', gate_id: 'GR-2', decision: 'approve' }),
    ).toMatchObject({ ok: true, data: { state: { stage: 'spec' } } });
    const archived = await archivesOf(harness.home, 'PROJ-1');
    expect(archived).toHaveLength(1);
    const archivedRecord = await readText(
      join(harness.home, REPO_ID, archived[0] ?? '', 'record.yml'),
    );
    expect(archivedRecord).toContain('stage: stopped');
    expect(archivedRecord).toContain('stopped_reason: Moved');
    const current = await recordOf(harness.home, 'PROJ-1');
    expect(current.state).toMatchObject({ stage: 'spec' });
    expect(Object.values(current.state.runs)).toEqual([
      expect.objectContaining({ stage: 'spec', boot_id: BOOT_ID }),
    ]);
    expect(current.snapshots.baseline).toBeDefined();
    expect(current.memlog_entries).toBe(1);
    expect(await readText(ticketJsonFile(harness.repo.root, 'PROJ-1'))).toBe(snapshotBefore);
  });

  it('reject returns to stopped and archives nothing', async () => {
    const harness = await createTicketHarness();
    await startAndStop(harness, 'PROJ-1');
    await harness.tools.gate_confirm({ key: 'PROJ-1', gate_id: 'GR-1', decision: 'approve' });
    await harness.tools.start_ticket({ key: 'PROJ-1', restart: true });

    expect(
      await harness.tools.gate_confirm({ key: 'PROJ-1', gate_id: 'GR-2', decision: 'reject' }),
    ).toMatchObject({ ok: true, data: { state: { stage: 'stopped' } } });
    expect(await archivesOf(harness.home, 'PROJ-1')).toEqual([]);
    expect((await recordOf(harness.home, 'PROJ-1')).state.stage).toBe('stopped');
  });

  it('when another Ticket became active before approval, returns the Ticket to stopped', async () => {
    const harness = await createTicketHarness();
    await startAndStop(harness, 'PROJ-1');
    await harness.tools.gate_confirm({ key: 'PROJ-1', gate_id: 'GR-1', decision: 'approve' });
    await harness.tools.start_ticket({ key: 'PROJ-2' });
    await harness.tools.start_ticket({ key: 'PROJ-1', restart: true });

    expect(
      await harness.tools.gate_confirm({ key: 'PROJ-1', gate_id: 'GR-2', decision: 'approve' }),
    ).toMatchObject({ ok: false, error: { code: 'E_TICKET_ACTIVE' } });
    expect((await recordOf(harness.home, 'PROJ-1')).state.stage).toBe('stopped');
    expect(await archivesOf(harness.home, 'PROJ-1')).toEqual([]);
  });
});

describe('archived records count as having a record', () => {
  it('a Ticket whose only record is archived is not listed as new', async () => {
    const harness = await createTicketHarness();
    await startAndStop(harness, 'PROJ-1');
    await harness.tools.gate_confirm({ key: 'PROJ-1', gate_id: 'GR-1', decision: 'approve' });
    await harness.tools.start_ticket({ key: 'PROJ-1', restart: true });
    await harness.tools.gate_confirm({ key: 'PROJ-1', gate_id: 'GR-2', decision: 'approve' });
    await rename(
      join(harness.home, REPO_ID, 'PROJ-1'),
      join(harness.home, REPO_ID, 'PROJ-1.archived-2026-11-18T09-00-00-000Z'),
    );

    expect(await harness.tools.ticket_list({})).toMatchObject({
      ok: true,
      data: { tickets: [{ key: 'PROJ-2' }, { key: 'PROJ-3' }] },
    });
  });
});
