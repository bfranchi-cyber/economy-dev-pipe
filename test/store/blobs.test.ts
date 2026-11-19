import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { getBlob, putBlob } from '../../src/store/blobs.js';
import { commitRecord } from '../../src/store/record.js';
import { makeRecord } from './record-fixtures.js';
import { recordingFileLayer, type FileOperation } from './recording-file-layer.js';

const directories: string[] = [];

async function createHome(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'agentflow-blobs-test-'));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('approved version blobs', () => {
  it('stores content by lowercase SHA-256 and returns the existing hash for duplicates', async () => {
    const home = await createHome();
    const content = Buffer.from('approved spec bytes');
    const expected = createHash('sha256').update(content).digest('hex');

    expect(await putBlob(home, 'repo-a', 'FAKE-1', content)).toBe(expected);
    expect(await putBlob(home, 'repo-a', 'FAKE-1', content)).toBe(expected);
    expect(await getBlob(home, 'repo-a', 'FAKE-1', expected)).toEqual(content);
  });

  it('rejects malformed hashes and detects a tampered blob', async () => {
    const home = await createHome();
    const hash = await putBlob(home, 'repo-a', 'FAKE-1', Buffer.from('approved'));
    const path = join(home, 'repo-a', 'FAKE-1', 'blobs', hash);
    await writeFile(path, 'tampered', 'utf8');

    await expect(getBlob(home, 'repo-a', 'FAKE-1', hash)).rejects.toMatchObject({
      code: 'E_RECORD_CORRUPT',
    });
    await expect(getBlob(home, 'repo-a', 'FAKE-1', '../record.yml')).rejects.toMatchObject({
      code: 'E_RECORD_CORRUPT',
    });
  });

  it('writes identical content through the file layer only once', async () => {
    const home = await createHome();
    const operations: FileOperation[] = [];
    const fileLayer = recordingFileLayer(operations);
    const content = Buffer.from('approved spec bytes');

    const hash = await putBlob(home, 'repo-a', 'FAKE-1', content, { fileLayer });
    await putBlob(home, 'repo-a', 'FAKE-1', content, { fileLayer });

    const renamesIntoPlace = operations.filter(
      (operation) => operation.op === 'rename' && operation.destination?.endsWith(hash),
    );
    expect(operations.filter((operation) => operation.op === 'writeBytes')).toHaveLength(1);
    expect(renamesIntoPlace).toHaveLength(1);
  });

  it('writes the bytes to a temporary file and renames it to the hash name, never writing the hash name directly', async () => {
    const home = await createHome();
    const operations: FileOperation[] = [];
    const fileLayer = recordingFileLayer(operations);

    const hash = await putBlob(home, 'repo-a', 'FAKE-1', Buffer.from('approved spec'), {
      fileLayer,
    });

    const write = operations.findIndex((operation) => operation.op === 'writeBytes');
    const rename = operations.findIndex((operation) => operation.op === 'rename');
    expect(operations[write]?.path.endsWith(hash)).toBe(false);
    expect(operations[rename]?.destination?.endsWith(hash)).toBe(true);
    expect(rename).toBeGreaterThan(write);
  });

  it('puts the blob in place through the file layer before the record rename that references it', async () => {
    const home = await createHome();
    const operations: FileOperation[] = [];
    const fileLayer = recordingFileLayer(operations);

    const hash = await putBlob(home, 'repo-a', 'FAKE-1', Buffer.from('approved spec'), {
      fileLayer,
    });
    await commitRecord(
      home,
      'repo-a',
      'FAKE-1',
      makeRecord({ approved_versions: { spec: hash } }),
      { fileLayer },
    );

    const blobInPlace = operations.findIndex(
      (operation) => operation.op === 'rename' && operation.destination?.endsWith(hash),
    );
    const recordRename = operations.findIndex(
      (operation) => operation.op === 'rename' && operation.destination?.endsWith('record.yml'),
    );
    expect(blobInPlace).toBeGreaterThanOrEqual(0);
    expect(recordRename).toBeGreaterThan(blobInPlace);
  });
});
