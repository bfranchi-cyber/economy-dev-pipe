import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createStateTools } from '../../src/tools/state.js';
import { FAKE_TICKET_KEY } from '../../src/tools/fake-ticket.js';
import { commitRecord, loadRecord } from '../../src/store/record.js';
import { makeRecord } from '../store/record-fixtures.js';
import { writeDocument } from '../../src/workspace/documents.js';
import { calculateConfigDigest } from '../../src/workspace/config-digest.js';
import { putBlob } from '../../src/store/blobs.js';
import type { Stage, StatusCode } from '../../src/engine/schemas.js';

const directories: string[] = [];

async function createHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'agentflow-tools-test-'));
  directories.push(home);
  return home;
}

function recordPath(home: string): string {
  return join(home, 'repo-a', FAKE_TICKET_KEY, 'record.yml');
}

function memlogEntryCount(memlog: string): number {
  return memlog.split('\n').filter((line) => line === '---').length;
}

/**
 * Stores the Run Report a Persona's run_report tool would store, so state_advance can read it. The
 * caller names the Run; the report carries no chat-supplied status, only the one stored here.
 */
async function storeReport(
  home: string,
  repoId: string,
  runId: string,
  status: StatusCode = 0,
  stage: Stage = 'spec',
): Promise<void> {
  const loaded = await loadRecord(home, repoId, FAKE_TICKET_KEY);
  if (!loaded.ok) throw new Error(loaded.error.message);
  const record = loaded.data;
  const saved = await commitRecord(home, repoId, FAKE_TICKET_KEY, {
    ...record,
    run_reports: {
      ...record.run_reports,
      [runId]: { run_id: runId, stage, persona: 'intake', status },
    },
  });
  if (!saved.ok) throw new Error(saved.error.message);
}

describe('state tools', () => {
  afterEach(async () => {
    await Promise.all(
      directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  it('state_get returns one directive kind and repeats the same outstanding Run', async () => {
    const tools = createStateTools({
      home: await createHome(),
      repoId: 'repo-a',
      bootId: 'boot-a',
      ids: () => 'R-1',
    });

    const first = await tools.state_get({ key: FAKE_TICKET_KEY });
    const second = await tools.state_get({ key: FAKE_TICKET_KEY });

    expect(first.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error('Expected state_get to succeed');
    expect(['run_persona', 'open_gate', 'wait', 'end']).toContain(first.data.type);
    expect(first.data.type).toBe('run_persona');
    if (first.data.type !== 'run_persona') throw new Error('Expected a Run directive');
    expect(first.data.run.id).toBe('R-1');
    expect(second.data).toEqual(first.data);
  });

  it('state_advance reports status 0 and state_get opens the spec Gate', async () => {
    const home = await createHome();
    const tools = createStateTools({ home, repoId: 'repo-a', bootId: 'boot-a' });
    const directive = await tools.state_get({ key: FAKE_TICKET_KEY });
    if (!directive.ok || directive.data.type !== 'run_persona') throw new Error('Expected a Run');
    await storeReport(home, 'repo-a', directive.data.run.id);

    const result = await tools.state_advance({
      key: FAKE_TICKET_KEY,
      report_run_id: directive.data.run.id,
    });
    const next = await tools.state_get({ key: FAKE_TICKET_KEY });
    const record = await readFile(recordPath(home), 'utf8');

    expect(result).toMatchObject({ ok: true, data: { state: { stage: 'spec' } } });
    expect(next).toMatchObject({ ok: true, data: { type: 'open_gate', kind: 'spec' } });
    expect(record).toContain('stage: spec');
    expect(record).toContain('status: 0');
  });

  it('refuses Conductor-only calls carrying a run_id and logs the refusal', async () => {
    const home = await createHome();
    const tools = createStateTools({ home, repoId: 'repo-a', bootId: 'boot-a' });

    const result = await tools.state_get({ key: FAKE_TICKET_KEY, run_id: 'R-agent' });
    const log = await readFile(join(home, 'repo-a', FAKE_TICKET_KEY, 'tool-calls.yml'), 'utf8');

    expect(result).toMatchObject({ ok: false, error: { code: 'E_NOT_AUTHORIZED' } });
    expect(log).toContain('state_get');
    expect(log).toContain('E_NOT_AUTHORIZED');
  });

  it('refuses a Run issued under another boot_id', async () => {
    const home = await createHome();
    const oldTools = createStateTools({ home, repoId: 'repo-a', bootId: 'boot-old' });
    const directive = await oldTools.state_get({ key: FAKE_TICKET_KEY });
    if (!directive.ok || directive.data.type !== 'run_persona') throw new Error('Expected a Run');
    const newTools = createStateTools({ home, repoId: 'repo-a', bootId: 'boot-new' });

    const result = await newTools.state_advance({
      key: FAKE_TICKET_KEY,
      report_run_id: directive.data.run.id,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'E_STALE_RUN' } });
  });

  it('discards an earlier boot Run under a new id rather than adopting it, then accepts that Run report', async () => {
    const home = await createHome();
    const oldTools = createStateTools({
      home,
      repoId: 'repo-a',
      bootId: 'boot-old',
      ids: () => 'R-1',
    });
    const issued = await oldTools.state_get({ key: FAKE_TICKET_KEY });
    if (!issued.ok || issued.data.type !== 'run_persona') throw new Error('Expected a Run');
    const restarted = createStateTools({ home, repoId: 'repo-a', bootId: 'boot-new' });

    const reissued = await restarted.state_get({ key: FAKE_TICKET_KEY });
    if (!reissued.ok || reissued.data.type !== 'run_persona') throw new Error('Expected a Run');
    const freshId = reissued.data.run.id;
    await storeReport(home, 'repo-a', freshId);
    const advanced = await restarted.state_advance({
      key: FAKE_TICKET_KEY,
      report_run_id: freshId,
    });

    expect(freshId).not.toBe('R-1');
    expect(reissued.data.run).toMatchObject({ stage: 'spec', boot_id: 'boot-new' });
    expect(advanced).toMatchObject({ ok: true, data: { state: { stage: 'spec' } } });
    expect(await loadRecord(home, 'repo-a', FAKE_TICKET_KEY)).toMatchObject({
      ok: true,
      data: { boot_id: 'boot-new' },
    });
  });

  it('appends a Tool-Call Log entry for successful as well as refused calls', async () => {
    const home = await createHome();
    const tools = createStateTools({ home, repoId: 'repo-a', bootId: 'boot-a' });
    await tools.state_get({ key: FAKE_TICKET_KEY });
    await tools.state_advance({ key: FAKE_TICKET_KEY, report_run_id: 'R-forbidden' });
    await tools.state_advance({ key: FAKE_TICKET_KEY, run_id: 'R-forbidden' });
    const log = await readFile(join(home, 'repo-a', FAKE_TICKET_KEY, 'tool-calls.yml'), 'utf8');

    expect(log.match(/tool: state_get/g)).toHaveLength(1);
    expect(log.match(/tool: state_advance/g)).toHaveLength(2);
    expect(log).toContain('E_STALE_RUN');
    expect(log).toContain('E_NOT_AUTHORIZED');
  });

  it('returns E_RECORD_CORRUPT and leaves a schema-invalid record and its Memlog untouched', async () => {
    const home = await createHome();
    const original = "state:\n  stage: spec\nboot_id: ''\n";
    await mkdir(join(home, 'repo-a', FAKE_TICKET_KEY), { recursive: true });
    await writeFile(recordPath(home), original, 'utf8');

    const tools = createStateTools({ home, repoId: 'repo-a', bootId: 'boot-a' });
    const get = await tools.state_get({ key: FAKE_TICKET_KEY });
    const advance = await tools.state_advance({ key: FAKE_TICKET_KEY, report_run_id: 'R-1' });

    expect(get).toMatchObject({ ok: false, error: { code: 'E_RECORD_CORRUPT' } });
    expect(advance).toMatchObject({ ok: false, error: { code: 'E_RECORD_CORRUPT' } });
    expect(await readFile(recordPath(home), 'utf8')).toBe(original);
    await expect(stat(join(home, 'repo-a', FAKE_TICKET_KEY, 'memlog.md'))).rejects.toThrow();
  });

  it('state_get resumes a non-empty journal before returning the next directive', async () => {
    const home = await createHome();
    await commitRecord(home, 'repo-a', FAKE_TICKET_KEY, {
      ...makeRecord({ boot_id: 'boot-a' }),
      pending: [{ kind: 'test-effect', key: 'E-1', done: false }],
    });
    const executed: string[] = [];
    const tools = createStateTools({
      home,
      repoId: 'repo-a',
      bootId: 'boot-a',
      executeEffect: async (effect) => {
        executed.push(effect.key);
      },
    });

    const result = await tools.state_get({ key: FAKE_TICKET_KEY });
    const persisted = await loadRecord(home, 'repo-a', FAKE_TICKET_KEY);

    expect(result.ok).toBe(true);
    expect(executed).toEqual(['E-1']);
    expect(persisted).toMatchObject({ ok: true, data: { pending: [{ done: true }] } });
  });

  it('refuses to mark a pending effect done when no executor is registered for its kind', async () => {
    const home = await createHome();
    await commitRecord(home, 'repo-a', FAKE_TICKET_KEY, {
      ...makeRecord({ boot_id: 'boot-a' }),
      pending: [{ kind: 'test-effect', key: 'E-1', done: false }],
    });
    const tools = createStateTools({ home, repoId: 'repo-a', bootId: 'boot-a' });

    const result = await tools.state_get({ key: FAKE_TICKET_KEY });
    const persisted = await loadRecord(home, 'repo-a', FAKE_TICKET_KEY);

    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('test-effect') },
    });
    expect(persisted).toMatchObject({ ok: true, data: { pending: [{ done: false }] } });
  });

  it('records the graph row id in the append-only Memlog', async () => {
    const home = await createHome();
    const tools = createStateTools({ home, repoId: 'repo-a', bootId: 'boot-a' });
    await tools.state_get({ key: FAKE_TICKET_KEY });
    const memlog = await readFile(join(home, 'repo-a', FAKE_TICKET_KEY, 'memlog.md'), 'utf8');

    expect(memlog).toContain('G-1');
  });

  it('records a Memlog line count that equals the Memlog entries after get and advance', async () => {
    const home = await createHome();
    const tools = createStateTools({ home, repoId: 'repo-a', bootId: 'boot-a' });
    const directive = await tools.state_get({ key: FAKE_TICKET_KEY });
    if (!directive.ok || directive.data.type !== 'run_persona') throw new Error('Expected a Run');
    await storeReport(home, 'repo-a', directive.data.run.id);
    await tools.state_advance({ key: FAKE_TICKET_KEY, report_run_id: directive.data.run.id });

    const memlog = await readFile(join(home, 'repo-a', FAKE_TICKET_KEY, 'memlog.md'), 'utf8');
    const stored = await loadRecord(home, 'repo-a', FAKE_TICKET_KEY);

    expect(stored).toMatchObject({ ok: true, data: { memlog_entries: memlogEntryCount(memlog) } });
    // Only the Run start has a Memlog row here: the status-0 report that opens the spec Gate adds none.
    expect(memlogEntryCount(memlog)).toBe(1);
  });

  it('applies each report only once when a report is retried', async () => {
    const home = await createHome();
    const tools = createStateTools({ home, repoId: 'repo-a', bootId: 'boot-a' });
    const directive = await tools.state_get({ key: FAKE_TICKET_KEY });
    if (!directive.ok || directive.data.type !== 'run_persona') throw new Error('Expected a Run');
    await storeReport(home, 'repo-a', directive.data.run.id);
    const input = { key: FAKE_TICKET_KEY, report_run_id: directive.data.run.id };

    const first = await tools.state_advance(input);
    const replay = await tools.state_advance(input);

    expect(replay).toEqual(first);
  });
});

describe('attribution is off without a repository', () => {
  it('serves FAKE-1 and records no Snapshot when no git repository is configured', async () => {
    const home = await createHome();
    const tools = createStateTools({ home, repoId: 'repo-a', bootId: 'boot-a', ids: () => 'R-1' });

    expect(await tools.state_get({ key: FAKE_TICKET_KEY })).toMatchObject({
      ok: true,
      data: { type: 'run_persona', run: { id: 'R-1' } },
    });
    expect(await loadRecord(home, 'repo-a', FAKE_TICKET_KEY)).toMatchObject({
      ok: true,
      data: { snapshots: {} },
    });
  });
});

describe('freeze checks in the state tools', () => {
  const APPROVED_SPEC = '# Approved Spec\n';
  const REPO = 'repo-a';

  async function writeConfig(root: string, contents: string): Promise<void> {
    await mkdir(join(root, '.agentflow'), { recursive: true });
    await writeFile(join(root, '.agentflow', 'config.yml'), contents, 'utf8');
  }

  /** A workspace whose Ticket already holds one Approved Version and a matching config digest. */
  async function frozenTools(
    options: {
      stage?: 'start' | 'spec' | 'plan' | 'correct_course';
      artifact?: string;
      document?: string;
      run?: boolean;
      config?: string;
    } = {},
  ) {
    const root = await createHome();
    const home = join(root, 'home');
    if (options.config !== undefined) await writeConfig(root, options.config);
    const artifact = options.artifact ?? 'spec';
    const written = await writeDocument(
      root,
      FAKE_TICKET_KEY,
      options.document ?? 'requirements.md',
      APPROVED_SPEC,
    );
    // The Approved Version's blob must exist: loadRecord validates every approved hash against it.
    await putBlob(home, REPO, FAKE_TICKET_KEY, Buffer.from(APPROVED_SPEC));
    const stage = options.stage ?? 'spec';
    await commitRecord(
      home,
      REPO,
      FAKE_TICKET_KEY,
      makeRecord({
        boot_id: 'boot-a',
        state: {
          stage,
          waits: [],
          runs: options.run
            ? { 'R-1': { id: 'R-1', stage, persona: 'intake', boot_id: 'boot-a' } }
            : {},
        },
        approved_versions: { [artifact]: written.hash },
        config_digest: await calculateConfigDigest(root),
      }),
    );
    const tools = createStateTools({
      home,
      repoId: REPO,
      bootId: 'boot-a',
      workspaceRoot: root,
      ids: () => 'R-1',
    });
    return { root, home, tools };
  }

  it('advances an unchanged approved artifact as before', async () => {
    const { home, tools } = await frozenTools({ stage: 'start' });
    const directive = await tools.state_get({ key: FAKE_TICKET_KEY });
    if (!directive.ok || directive.data.type !== 'run_persona') throw new Error('Expected a Run');
    await storeReport(home, REPO, directive.data.run.id);

    const advanced = await tools.state_advance({
      key: FAKE_TICKET_KEY,
      report_run_id: directive.data.run.id,
    });

    expect(advanced).toMatchObject({ ok: true, data: { state: { stage: 'spec' } } });
  });

  it('an edited approved Spec returns the artifact_changed Ask Human and advances nothing', async () => {
    const { root, home, tools } = await frozenTools();
    await writeDocument(root, FAKE_TICKET_KEY, 'requirements.md', '# Edited Spec\n');

    const directive = await tools.state_get({ key: FAKE_TICKET_KEY });
    const record = await loadRecord(home, REPO, FAKE_TICKET_KEY);

    expect(directive).toMatchObject({
      ok: true,
      data: { type: 'open_gate', kind: 'ask_human', reason: 'artifact_changed' },
    });
    expect(record).toMatchObject({
      ok: true,
      data: {
        state: {
          stage: 'ask_human',
          previous_stage: 'spec',
          reopen_stage: 'spec',
          waits: ['ask_human'],
        },
      },
    });
  });

  it.each([
    ['plan', 'plan.md', 'plan', 'plan'],
    ['patch-1', 'patch-1.md', 'plan', 'plan'],
    ['correct-course-1', 'correct-course-1.md', 'correct_course', 'correct_course'],
  ] as const)(
    'an edited approved %s sets reopen_stage %s',
    async (artifact, document, stage, reopenStage) => {
      const { root, home, tools } = await frozenTools({ artifact, document, stage });
      await writeDocument(root, FAKE_TICKET_KEY, document, 'edited\n');

      const directive = await tools.state_get({ key: FAKE_TICKET_KEY });
      const record = await loadRecord(home, REPO, FAKE_TICKET_KEY);

      expect(directive).toMatchObject({
        ok: true,
        data: { type: 'open_gate', kind: 'ask_human', reason: 'artifact_changed' },
      });
      expect(record).toMatchObject({ ok: true, data: { state: { reopen_stage: reopenStage } } });
    },
  );

  it('state_advance applies no Run report over an edited approved Spec and raises artifact_changed', async () => {
    const { root, home, tools } = await frozenTools({ run: true });
    await writeDocument(root, FAKE_TICKET_KEY, 'requirements.md', '# Edited Spec\n');
    await storeReport(home, REPO, 'R-1');

    const result = await tools.state_advance({ key: FAKE_TICKET_KEY, report_run_id: 'R-1' });
    const record = await loadRecord(home, REPO, FAKE_TICKET_KEY);

    expect(result).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
    expect(record).toMatchObject({
      ok: true,
      data: { state: { stage: 'ask_human', reopen_stage: 'spec' } },
    });
  });

  it('a changed configuration file raises config_changed and sets no reopen_stage', async () => {
    const { root, home, tools } = await frozenTools({ config: 'name: before\n' });
    await writeConfig(root, 'name: after\n');

    const directive = await tools.state_get({ key: FAKE_TICKET_KEY });
    const record = await loadRecord(home, REPO, FAKE_TICKET_KEY);

    expect(directive).toMatchObject({
      ok: true,
      data: { type: 'open_gate', kind: 'ask_human', reason: 'config_changed' },
    });
    if (!record.ok) throw new Error('Expected a valid record');
    expect(record.data.state.stage).toBe('ask_human');
    expect(record.data.state.reopen_stage).toBeUndefined();
  });

  it('a changed configuration does not block a Ticket with no Approved Versions', async () => {
    const root = await createHome();
    const home = join(root, 'home');
    await writeConfig(root, 'name: before\n');
    await commitRecord(
      home,
      REPO,
      FAKE_TICKET_KEY,
      makeRecord({
        boot_id: 'boot-a',
        state: { stage: 'spec', waits: [], runs: {} },
        config_digest: await calculateConfigDigest(root),
      }),
    );
    await writeConfig(root, 'name: after\n');
    const tools = createStateTools({ home, repoId: REPO, bootId: 'boot-a', workspaceRoot: root });

    expect(await tools.state_get({ key: FAKE_TICKET_KEY })).toMatchObject({
      ok: true,
      data: { type: 'open_gate', kind: 'spec' },
    });
  });

  it('repeats the pending artifact_changed Ask Human without raising a second one', async () => {
    const { root, home, tools } = await frozenTools();
    await writeDocument(root, FAKE_TICKET_KEY, 'requirements.md', '# Edited Spec\n');

    const first = await tools.state_get({ key: FAKE_TICKET_KEY });
    const second = await tools.state_get({ key: FAKE_TICKET_KEY });
    const record = await loadRecord(home, REPO, FAKE_TICKET_KEY);

    expect(second).toEqual(first);
    expect(record).toMatchObject({ ok: true, data: { memlog_entries: 1 } });
  });
});
