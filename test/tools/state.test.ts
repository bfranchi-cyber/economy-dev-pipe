import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createStateTools } from '../../src/tools/state.js';
import { FAKE_TICKET_KEY } from '../../src/tools/fake-ticket.js';
import { commitRecord, loadRecord } from '../../src/store/record.js';
import { makeRecord } from '../store/record-fixtures.js';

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

    const result = await tools.state_advance({
      key: FAKE_TICKET_KEY,
      run: directive.data.run,
      status: 0,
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
      run: directive.data.run,
      status: 0,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'E_STALE_RUN' } });
  });

  it('lets a restarted server re-issue the outstanding Run under its boot and then accept the report', async () => {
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
    const advanced = await restarted.state_advance({
      key: FAKE_TICKET_KEY,
      run: issued.data.run,
      status: 0,
    });

    expect(reissued).toEqual(issued);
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
    await tools.state_advance({ key: FAKE_TICKET_KEY, run_id: 'R-forbidden', status: 0 });
    const log = await readFile(join(home, 'repo-a', FAKE_TICKET_KEY, 'tool-calls.yml'), 'utf8');

    expect(log.match(/tool: state_get/g)).toHaveLength(1);
    expect(log.match(/tool: state_advance/g)).toHaveLength(1);
    expect(log).toContain('E_NOT_AUTHORIZED');
  });

  it('returns E_RECORD_CORRUPT and leaves a schema-invalid record and its Memlog untouched', async () => {
    const home = await createHome();
    const original = "state:\n  stage: spec\nboot_id: ''\n";
    await mkdir(join(home, 'repo-a', FAKE_TICKET_KEY), { recursive: true });
    await writeFile(recordPath(home), original, 'utf8');

    const tools = createStateTools({ home, repoId: 'repo-a', bootId: 'boot-a' });
    const get = await tools.state_get({ key: FAKE_TICKET_KEY });
    const advance = await tools.state_advance({
      key: FAKE_TICKET_KEY,
      run: { id: 'R-1', stage: 'spec', persona: 'spec-writer' },
      status: 0,
    });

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
    await tools.state_advance({ key: FAKE_TICKET_KEY, run: directive.data.run, status: 0 });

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
    const input = { key: FAKE_TICKET_KEY, run: directive.data.run, status: 0 as const };

    const first = await tools.state_advance(input);
    const replay = await tools.state_advance(input);

    expect(replay).toEqual(first);
  });
});
