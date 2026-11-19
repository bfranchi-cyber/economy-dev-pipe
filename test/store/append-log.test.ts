import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendMemlog,
  appendToolCall,
  countMemlogEntries,
  reconcileMemlog,
} from '../../src/store/append-log.js';
import { nodeFileLayer } from '../../src/store/file-layer.js';

const directories: string[] = [];

async function createDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'agentflow-append-log-test-'));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('append-only logs', () => {
  it('appends Memlog entries with their graph row id and counts YAML lines', async () => {
    const path = join(await createDirectory(), 'memlog.md');
    await appendMemlog(path, {
      timestamp: '2026-11-18T00:00:00.000Z',
      row_id: 'G-1',
      message: 'Started the first Run.',
    });
    await appendMemlog(path, {
      timestamp: '2026-11-18T00:00:01.000Z',
      row_id: 'G-2',
      message: 'Completed the first Run.',
    });

    const contents = await readFile(path, 'utf8');
    expect(contents).toContain('row_id: G-1');
    expect(contents).toContain('row_id: G-2');
    expect(countMemlogEntries(contents)).toBe(2);
  });

  it('truncates extra Memlog documents on resume but refuses a short log', async () => {
    const path = join(await createDirectory(), 'memlog.md');
    await appendMemlog(path, {
      timestamp: '2026-11-18T00:00:00.000Z',
      row_id: 'G-1',
      message: 'one',
    });
    await appendMemlog(path, {
      timestamp: '2026-11-18T00:00:01.000Z',
      row_id: 'G-2',
      message: 'two',
    });
    const recordedDocuments = 1;

    await reconcileMemlog(path, recordedDocuments);
    expect(await readFile(path, 'utf8')).not.toContain('row_id: G-2');
    await expect(reconcileMemlog(path, recordedDocuments + 1)).rejects.toMatchObject({
      code: 'E_RECORD_CORRUPT',
      message: expect.stringContaining('record.yml'),
    });
  });

  it('keeps the retained Memlog entries byte-for-byte when truncating', async () => {
    const path = join(await createDirectory(), 'memlog.md');
    await appendMemlog(path, {
      timestamp: '2026-11-18T00:00:00.000Z',
      row_id: 'G-1',
      message: 'one',
    });
    const retained = await readFile(path, 'utf8');
    await appendMemlog(path, {
      timestamp: '2026-11-18T00:00:01.000Z',
      row_id: 'G-2',
      message: 'two',
    });

    await reconcileMemlog(path, 1);

    expect(await readFile(path, 'utf8')).toBe(retained);
  });

  it('counts a message containing a line of three dashes as one entry', async () => {
    const path = join(await createDirectory(), 'memlog.md');
    await appendMemlog(path, {
      timestamp: '2026-11-18T00:00:00.000Z',
      row_id: 'G-1',
      message: 'before\n---\nafter',
    });
    await appendMemlog(path, {
      timestamp: '2026-11-18T00:00:01.000Z',
      row_id: 'G-2',
      message: 'two',
    });
    const before = await readFile(path, 'utf8');

    expect(countMemlogEntries(before)).toBe(2);
    await reconcileMemlog(path, 2);
    expect(await readFile(path, 'utf8')).toBe(before);
  });

  it('refuses a Memlog entry without a graph row id and writes nothing', async () => {
    const path = join(await createDirectory(), 'memlog.md');

    await expect(
      appendMemlog(path, { timestamp: '2026-11-18T00:00:00.000Z', row_id: '', message: 'no row' }),
    ).rejects.toThrow();
    await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('leaves the append-only Tool-Call Log intact while reconciling Memlog', async () => {
    const directory = await createDirectory();
    const memlogPath = join(directory, 'memlog.md');
    const toolCallPath = join(directory, 'tool-calls.yml');
    await appendMemlog(memlogPath, {
      timestamp: '2026-11-18T00:00:00.000Z',
      row_id: 'G-1',
      message: 'one',
    });
    await appendToolCall(toolCallPath, {
      timestamp: '2026-11-18T00:00:00.000Z',
      tool: 'state_get',
      key: 'FAKE-1',
      ok: true,
    });
    const before = await readFile(toolCallPath, 'utf8');

    await reconcileMemlog(memlogPath, 0);

    expect(await readFile(memlogPath, 'utf8')).toBe('');
    expect(await readFile(toolCallPath, 'utf8')).toBe(before);
  });

  it('does not truncate when the recorded and actual Memlog lengths agree', async () => {
    const path = join(await createDirectory(), 'memlog.md');
    await appendMemlog(path, {
      timestamp: '2026-11-18T00:00:00.000Z',
      row_id: 'G-1',
      message: 'one',
    });
    const before = await readFile(path, 'utf8');
    await reconcileMemlog(path, countMemlogEntries(before), nodeFileLayer);
    expect(await readFile(path, 'utf8')).toBe(before);
  });
});
