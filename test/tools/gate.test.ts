import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGateTools } from '../../src/tools/gate.js';
import { FAKE_TICKET_KEY } from '../../src/tools/fake-ticket.js';
import { commitRecord, loadRecord } from '../../src/store/record.js';
import { putBlob } from '../../src/store/blobs.js';
import { writeDocument } from '../../src/workspace/documents.js';
import { recordingFileLayer, type FileOperation } from '../store/recording-file-layer.js';
import { makeRecord } from '../store/record-fixtures.js';
import { renderSpec, renderPlan } from '../../src/engine/docs.js';
import { calculateConfigDigest } from '../../src/workspace/config-digest.js';
import type { State } from '../../src/engine/schemas.js';
import type { ElicitationResultLike } from '../../src/gates/elicitation.js';

const KEY = FAKE_TICKET_KEY;
const REPO_ID = 'repo-a';
const roots: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentflow-gate-tool-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const spec = {
  acs: [
    {
      id: 'AC-1',
      given: 'a user',
      when: 'opens the page',
      then: 'sees a dashboard',
      source: ['description'],
    },
  ],
  out_of_scope: [],
};
const assumedSpec = {
  acs: [
    {
      id: 'AC-1',
      given: 'a user',
      when: 'opens the page',
      then: 'sees a dashboard',
      source: ['assumption'],
    },
  ],
  out_of_scope: [],
};
const plan = {
  goals: [
    {
      id: 'G1',
      acs: ['AC-1'],
      depends_on: [],
      parallel_group: 'main',
      files: ['src/main.ts'],
      items: [
        {
          id: '1',
          description: 'Render dashboard',
          scenarios: [
            {
              id: 'S1.1.1',
              tag: 'new',
              given: 'a user',
              when: 'opens the page',
              then: 'sees a dashboard',
              assertion: 'the heading is visible',
            },
          ],
        },
      ],
      status: 'pending',
    },
  ],
};

interface Setup {
  root: string;
  tools: ReturnType<typeof createGateTools>;
  response: (form: unknown) => Promise<unknown>;
  operations: FileOperation[];
}

async function setup(
  options: {
    stage?:
      'spec' | 'plan' | 'ask_human' | 'confirm_action' | 'push' | 'escalation' | 'correct_course';
    waits?: State['waits'];
    reason?: string;
    reopen_stage?: 'spec' | 'plan' | 'correct_course';
    pending_action?: 'stop' | 'skip' | 'restart';
    capabilities?: { elicitation?: { form?: unknown } };
    response?: ElicitationResultLike;
    noChannel?: boolean;
    fallback?: boolean;
    approved?: Record<string, string>;
  } = {},
): Promise<Setup> {
  const root = await makeRoot();
  const home = join(root, 'home');
  const operations: FileOperation[] = [];
  const response = async (): Promise<ElicitationResultLike> =>
    options.response ?? { action: 'accept', content: { decision: 'approve' } };
  const state = {
    stage: options.stage ?? 'spec',
    runs: {},
    waits: options.waits ?? ['gate_spec'],
    ...(options.reason ? { previous_stage: 'spec' as const } : {}),
    ...(options.reason ? { waits: options.waits ?? ['ask_human'] } : {}),
    ...(options.reason ? {} : {}),
    ...(options.reopen_stage ? { reopen_stage: options.reopen_stage } : {}),
    ...(options.pending_action
      ? { pending_action: options.pending_action, previous_stage: 'spec' as const }
      : {}),
  };
  await commitRecord(
    home,
    REPO_ID,
    KEY,
    makeRecord({
      boot_id: 'boot-a',
      state,
      approved_versions: options.approved ?? {},
      next_ids: {},
    }),
  );
  if (options.stage === 'spec' || options.stage === undefined)
    await writeDocument(root, KEY, 'requirements.md', renderSpec(spec as never));
  if (options.approved?.plan) {
    const blob = await putBlob(home, REPO_ID, KEY, Buffer.from('approved plan bytes'));
    await commitRecord(
      home,
      REPO_ID,
      KEY,
      makeRecord({
        boot_id: 'boot-a',
        state,
        approved_versions: { plan: blob },
      }),
    );
  }
  if (options.stage === 'plan')
    await writeDocument(root, KEY, 'plan.md', renderPlan(plan as never));
  const tools = createGateTools({
    home,
    repoId: REPO_ID,
    bootId: 'boot-a',
    workspaceRoot: root,
    now: () => '2026-11-19T12:00:00.000Z',
    ids: (() => {
      let id = 0;
      return () => `R-${++id}`;
    })(),
    fileLayer: recordingFileLayer(operations),
    capabilities:
      options.noChannel || options.fallback
        ? undefined
        : (options.capabilities ?? { elicitation: { form: {} } }),
    elicit: response,
    toolConfirmation: !options.noChannel,
  });
  return { root, tools, response, operations };
}

async function recordAt(root: string) {
  return loadRecord(join(root, 'home'), REPO_ID, KEY);
}

async function readMemlog(root: string): Promise<string> {
  return readFile(join(root, 'home', REPO_ID, KEY, 'memlog.md'), 'utf8');
}

describe('gate tools', () => {
  it('gate_request opens a pending Gate for the current Stage and returns it', async () => {
    const { root, tools } = await setup({ response: { action: 'cancel' } });

    const result = await tools.gate_request({ key: KEY });
    const record = await recordAt(root);

    expect(result).toMatchObject({
      ok: true,
      data: { id: 'GR-1', kind: 'spec', channel: 'elicitation', pending: true },
    });
    expect(record).toMatchObject({
      ok: true,
      data: { pending_gates: [{ id: 'GR-1', kind: 'spec' }] },
    });
  });

  it('reuses the pending Gate for the same subject without allocating another id', async () => {
    const { root, tools } = await setup({ response: { action: 'cancel' } });

    const first = await tools.gate_request({ key: KEY });
    const second = await tools.gate_request({ key: KEY });
    const record = await recordAt(root);

    expect(second).toEqual(first);
    expect(record).toMatchObject({
      ok: true,
      data: { next_ids: { gate: 1 }, pending_gates: [{ id: 'GR-1' }] },
    });
  });

  it('elicitation approval records one graph decision and atomically commits Gate, State and Approved Version after the blob', async () => {
    const { root, tools, operations } = await setup();

    const result = await tools.gate_request({ key: KEY });
    const stored = await recordAt(root);
    const memlog = await readMemlog(root).catch(() => '');
    const blobWrite = operations.findIndex(
      ({ op, path }) => op === 'writeBytes' && path.includes('blobs'),
    );
    const recordRename = operations.findLastIndex(
      ({ op, destination }) => op === 'rename' && destination?.endsWith('record.yml'),
    );

    expect(result.ok).toBe(true);
    expect(stored).toMatchObject({
      ok: true,
      data: {
        state: { stage: 'plan' },
        gate_records: [{ id: 'GR-1', kind: 'spec', decision: 'approve', channel: 'elicitation' }],
        pending_gates: [],
        approved_versions: { spec: expect.stringMatching(/^[a-f0-9]{64}$/) },
        next_ids: { gate: 1 },
      },
    });
    expect(memlog).toContain('G-2');
    expect(memlog).toContain('row_id: G-2');
    expect(blobWrite).toBeGreaterThanOrEqual(0);
    expect(recordRename).toBeGreaterThan(blobWrite);
    expect(
      operations.filter(
        ({ op, destination }) => op === 'rename' && destination?.endsWith('record.yml'),
      ).length,
    ).toBe(2);
  });

  it('edit stores the human note and follows the matching Stage Graph edit row', async () => {
    const { root, tools } = await setup({
      stage: 'spec',
      response: { action: 'accept', content: { decision: 'edit', note: 'Clarify the outcome.' } },
    });

    await tools.gate_request({ key: KEY });
    const record = await recordAt(root);
    const memlog = await readMemlog(root);

    expect(record).toMatchObject({
      ok: true,
      data: {
        state: { stage: 'spec' },
        gate_records: [{ decision: 'edit', note: 'Clarify the outcome.' }],
        counters: { gate: { spec: { edit_rounds: 1 } } },
        pending_gates: [],
      },
    });
    expect(memlog).toContain('G-3');
  });

  it('reject follows its Stage Graph row and records the explicit human decision', async () => {
    const { root, tools } = await setup({
      response: { action: 'accept', content: { decision: 'reject' } },
    });

    await tools.gate_request({ key: KEY });
    const record = await recordAt(root);

    expect(record).toMatchObject({
      ok: true,
      data: { state: { stage: 'stopped' }, gate_records: [{ decision: 'reject' }] },
    });
  });

  it.each(['cancel', 'decline', 'timeout'] as const)(
    '%s records nothing and preserves the Wait Reason',
    async (action) => {
      const { root, tools } = await setup({ response: { action, content: {} } });

      const result = await tools.gate_request({ key: KEY });
      const record = await recordAt(root);

      expect(result).toMatchObject({ ok: true, data: { pending: true } });
      expect(record).toMatchObject({
        ok: true,
        data: {
          state: { stage: 'spec', waits: ['gate_spec'] },
          gate_records: [],
          pending_gates: [{ id: 'GR-1' }],
        },
      });
    },
  );

  it('returns E_NO_CHANNEL and does not advance a waiting Ticket', async () => {
    const { root, tools } = await setup({ noChannel: true, capabilities: undefined });

    const result = await tools.gate_request({ key: KEY });
    const record = await recordAt(root);

    expect(result).toMatchObject({ ok: false, error: { code: 'E_NO_CHANNEL' } });
    expect(record).toMatchObject({
      ok: true,
      data: { state: { stage: 'spec', waits: ['gate_spec'] }, gate_records: [] },
    });
  });

  it('refuses Conductor-only gate_request calls carrying a Run id', async () => {
    const { tools } = await setup();

    expect(await tools.gate_request({ key: KEY, run_id: 'R-agent' })).toMatchObject({
      ok: false,
      error: { code: 'E_NOT_AUTHORIZED' },
    });
  });

  it('rejects a decision field on gate_request input', async () => {
    const { tools } = await setup();

    expect(await tools.gate_request({ key: KEY, decision: 'approve' })).toMatchObject({
      ok: false,
      error: { code: 'E_BAD_INPUT' },
    });
  });

  it('returns fallback Gate and gate_confirm records the confirmation channel', async () => {
    const { root, tools } = await setup({ fallback: true });

    const requested = await tools.gate_request({ key: KEY });
    const confirmed = await tools.gate_confirm({ key: KEY, gate_id: 'GR-1', decision: 'approve' });
    const record = await recordAt(root);

    expect(requested).toMatchObject({
      ok: true,
      data: { id: 'GR-1', channel: 'tool_confirmation', decisions: ['approve', 'edit', 'reject'] },
    });
    expect(confirmed).toMatchObject({ ok: true });
    expect(record).toMatchObject({
      ok: true,
      data: {
        state: { stage: 'plan' },
        gate_records: [{ channel: 'tool_confirmation', decision: 'approve' }],
        pending_gates: [],
      },
    });
  });

  it('gate_confirm refuses a Gate that is not pending', async () => {
    const { tools } = await setup({ fallback: true });

    expect(
      await tools.gate_confirm({ key: KEY, gate_id: 'GR-99', decision: 'approve' }),
    ).toMatchObject({
      ok: false,
      error: { code: 'E_INVALID_TRANSITION' },
    });
  });

  it('does not approve a Spec with unresolved Assumptions on fallback and names them', async () => {
    const { root, tools } = await setup({ fallback: true });
    await writeDocument(root, KEY, 'requirements.md', renderSpec(assumedSpec as never));
    await commitRecord(
      join(root, 'home'),
      REPO_ID,
      KEY,
      makeRecord({ boot_id: 'boot-a', state: { stage: 'spec', waits: ['gate_spec'], runs: {} } }),
    );
    await tools.gate_request({ key: KEY });

    const result = await tools.gate_confirm({ key: KEY, gate_id: 'GR-1', decision: 'approve' });
    const record = await recordAt(root);

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'E_INVALID_TRANSITION', message: expect.stringContaining('AC-1') },
    });
    expect(record).toMatchObject({
      ok: true,
      data: { state: { stage: 'spec' }, gate_records: [], pending_gates: [{ id: 'GR-1' }] },
    });
  });

  it('rewrites accepted Assumptions before hashing the approved Spec', async () => {
    const { root, tools } = await setup({
      response: { action: 'accept', content: { 'AC-1': 'accept', decision: 'approve' } },
    });
    await writeDocument(root, KEY, 'requirements.md', renderSpec(assumedSpec as never));

    await tools.gate_request({ key: KEY });
    const content = await readFile(
      join(root, '.agentflow', 'tickets', KEY, 'requirements.md'),
      'utf8',
    );
    const record = await recordAt(root);

    expect(content).toContain('assumption_accepted');
    expect(record).toMatchObject({
      ok: true,
      data: { approved_versions: { spec: createHash('sha256').update(content).digest('hex') } },
    });
  });

  it('approving a new Spec removes the old Plan Approved Version', async () => {
    const { root, tools } = await setup({ approved: { plan: 'b'.repeat(64) } });
    await writeDocument(root, KEY, 'requirements.md', renderSpec(spec as never));

    await tools.gate_request({ key: KEY });
    const record = await recordAt(root);

    expect(record).toMatchObject({
      ok: true,
      data: { approved_versions: { spec: expect.any(String) } },
    });
    if (!record.ok) throw new Error('Expected record');
    expect(record.data.approved_versions).not.toHaveProperty('plan');
  });

  it.each([
    ['stop', 'stopped', 'G-53'],
    ['skip', 'skipped', 'G-54'],
    ['restart', 'spec', 'G-55'],
  ] as const)(
    'confirm_action approve maps pending_action %s through %s',
    async (action, stage, rowId) => {
      const { root, tools } = await setup({
        stage: 'confirm_action',
        waits: ['gate_confirm_action'],
        pending_action: action,
      });

      await tools.gate_request({ key: KEY });
      const record = await recordAt(root);

      expect(record).toMatchObject({
        ok: true,
        data: { state: { stage }, gate_records: [{ decision: 'approve' }] },
      });
      expect(await readMemlog(root)).toContain(rowId);
    },
  );

  it('confirm_action reject returns to previous_stage through G-56', async () => {
    const { root, tools } = await setup({
      stage: 'confirm_action',
      waits: ['gate_confirm_action'],
      pending_action: 'stop',
      response: { action: 'accept', content: { decision: 'reject' } },
    });

    await tools.gate_request({ key: KEY });
    const record = await recordAt(root);

    expect(record).toMatchObject({
      ok: true,
      data: { state: { stage: 'spec' }, gate_records: [{ decision: 'reject' }] },
    });
    expect(await readMemlog(root)).toContain('G-56');
  });

  it('artifact_changed continue restores the Approved Version before resuming', async () => {
    const { root, tools } = await setup({
      stage: 'ask_human',
      reason: 'artifact_changed',
      reopen_stage: 'spec',
      waits: ['ask_human'],
      fallback: true,
    });
    const original = renderSpec(spec as never);
    await writeDocument(root, KEY, 'requirements.md', original);
    const actualHash = await putBlob(join(root, 'home'), REPO_ID, KEY, Buffer.from(original));
    await writeDocument(root, KEY, 'requirements.md', renderSpec(assumedSpec as never));
    await commitRecord(
      join(root, 'home'),
      REPO_ID,
      KEY,
      makeRecord({
        boot_id: 'boot-a',
        state: {
          stage: 'ask_human',
          previous_stage: 'spec',
          reopen_stage: 'spec',
          runs: {},
          waits: ['ask_human'],
        },
        approved_versions: { spec: actualHash },
        config_digest: await calculateConfigDigest(root),
      }),
    );

    await tools.gate_request({ key: KEY, reason: 'artifact_changed' });
    const result = await tools.gate_confirm({ key: KEY, gate_id: 'GR-1', decision: 'continue' });
    const restored = await readFile(
      join(root, '.agentflow', 'tickets', KEY, 'requirements.md'),
      'utf8',
    );
    const record = await recordAt(root);

    expect(result).toMatchObject({ ok: true });
    expect(restored).toBe(original);
    expect(record).toMatchObject({
      ok: true,
      data: {
        state: { stage: 'spec' },
        gate_records: [{ kind: 'ask_human', decision: 'continue' }],
      },
    });
  });

  it('artifact_changed reopen_gate keeps edited bytes and old approval until the reopened Gate approves', async () => {
    const { root, tools } = await setup({
      stage: 'ask_human',
      reason: 'artifact_changed',
      reopen_stage: 'spec',
      waits: ['ask_human'],
      fallback: true,
    });
    await writeDocument(root, KEY, 'requirements.md', renderSpec(spec as never));
    const approvedHash = await putBlob(
      join(root, 'home'),
      REPO_ID,
      KEY,
      Buffer.from(await readFile(join(root, '.agentflow', 'tickets', KEY, 'requirements.md'))),
    );
    await writeDocument(root, KEY, 'requirements.md', 'edited draft');
    await commitRecord(
      join(root, 'home'),
      REPO_ID,
      KEY,
      makeRecord({
        boot_id: 'boot-a',
        state: {
          stage: 'ask_human',
          previous_stage: 'spec',
          reopen_stage: 'spec',
          runs: {},
          waits: ['ask_human'],
        },
        approved_versions: { spec: approvedHash },
        config_digest: await calculateConfigDigest(root),
      }),
    );

    await tools.gate_request({ key: KEY, reason: 'artifact_changed' });
    const reopenedResult = await tools.gate_confirm({
      key: KEY,
      gate_id: 'GR-1',
      decision: 'reopen_gate',
    });
    const draft = await readFile(
      join(root, '.agentflow', 'tickets', KEY, 'requirements.md'),
      'utf8',
    );
    const reopened = await recordAt(root);

    expect(reopenedResult).toMatchObject({ ok: true });
    expect(draft).toBe('edited draft');
    expect(reopened).toMatchObject({
      ok: true,
      data: { state: { stage: 'spec' }, approved_versions: { spec: approvedHash } },
    });
  });

  it('reopen_gate is refused for Ask Human reasons other than artifact_changed', async () => {
    const { tools } = await setup({
      stage: 'ask_human',
      reason: 'record_invalid',
      reopen_stage: 'spec',
      waits: ['ask_human'],
      fallback: true,
    });
    const first = await tools.gate_request({ key: KEY, reason: 'record_invalid' });
    const result = await tools.gate_request({ key: KEY, reason: 'record_invalid' });

    expect(result).toEqual(first);
    const confirmation = await tools.gate_confirm({
      key: KEY,
      gate_id: 'GR-1',
      decision: 'reopen_gate',
    });
    expect(confirmation).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
  });
});
