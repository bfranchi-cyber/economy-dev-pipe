import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readDocument, writeDocument } from '../../src/workspace/documents.js';
import { nodeFileLayer } from '../../src/store/file-layer.js';
import { ticketWorkspacePaths } from '../../src/workspace/paths.js';

const directories: string[] = [];

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentflow-documents-test-'));
  directories.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('Ticket Workspace documents', () => {
  it('builds paths under .agentflow/tickets and rejects unsafe Ticket keys', () => {
    const paths = ticketWorkspacePaths('C:/work/repo', 'ABC-123');

    expect(paths.ticketDirectory).toBe('C:\\work\\repo\\.agentflow\\tickets\\ABC-123');
    expect(paths.document('requirements.md')).toBe(`${paths.ticketDirectory}\\requirements.md`);
    expect(() => ticketWorkspacePaths('/repo', '../escape')).toThrow();
    expect(() => ticketWorkspacePaths('/repo', 'A/B')).toThrow();
  });

  it.each(['requirements.md', 'plan.md', 'patch-1.md', 'correct-course-2.md', 'ticket.json'])(
    'writes the server-owned document %s and hashes its exact bytes',
    async (name) => {
      const root = await createRoot();
      const bytes = Buffer.from('# Exact bytes\r\n\u0000', 'utf8');

      const written = await writeDocument(root, 'ABC-123', name, bytes);

      expect(written.path).toBe(ticketWorkspacePaths(root, 'ABC-123').document(name));
      expect(written.hash).toBe(createHash('sha256').update(bytes).digest('hex'));
      expect(await readFile(written.path)).toEqual(bytes);
    },
  );

  it('writes through a temporary file and renames it to the final document path', async () => {
    const root = await createRoot();
    const operations: Array<{ op: string; path: string; destination?: string }> = [];
    const fileLayer = {
      ...nodeFileLayer,
      writeBytes: async (path: string, bytes: Uint8Array) => {
        operations.push({ op: 'writeBytes', path });
        return nodeFileLayer.writeBytes(path, bytes);
      },
      rename: async (source: string, destination: string) => {
        operations.push({ op: 'rename', path: source, destination });
        return nodeFileLayer.rename(source, destination);
      },
    };

    const written = await writeDocument(root, 'ABC-123', 'plan.md', 'plan', {
      fileLayer,
      id: () => 'test-token',
    });

    expect(operations).toEqual([
      { op: 'writeBytes', path: expect.stringContaining('.document-test-token.tmp') },
      {
        op: 'rename',
        path: expect.stringContaining('.document-test-token.tmp'),
        destination: written.path,
      },
    ]);
    expect(await readFile(written.path, 'utf8')).toBe('plan');
  });

  it('refuses names outside the server-written document set and malformed numbered names', async () => {
    const root = await createRoot();

    await expect(writeDocument(root, 'ABC-123', 'notes.md', 'no')).rejects.toThrow();
    await expect(writeDocument(root, 'ABC-123', 'patch-0.md', 'no')).rejects.toThrow();
    await expect(writeDocument(root, 'ABC-123', 'correct-course-x.md', 'no')).rejects.toThrow();
  });

  it('reads exact file bytes without newline or encoding normalization', async () => {
    const root = await createRoot();
    const path = ticketWorkspacePaths(root, 'ABC-123').document('requirements.md');
    const bytes = Buffer.from([0x23, 0x20, 0x41, 0x0d, 0x0a, 0xff]);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);

    expect(await readDocument(root, 'ABC-123', 'requirements.md')).toEqual(bytes);
  });

  it('removes the temporary document and propagates a failed atomic rename', async () => {
    const root = await createRoot();
    const fileLayer = {
      ...nodeFileLayer,
      rename: async () => {
        throw new Error('rename failed');
      },
    };

    await expect(
      writeDocument(root, 'ABC-123', 'plan.md', 'plan', { fileLayer, id: () => 'failed' }),
    ).rejects.toThrow('rename failed');
    const directory = ticketWorkspacePaths(root, 'ABC-123').ticketDirectory;
    await expect(readFile(join(directory, '.document-failed.tmp'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
