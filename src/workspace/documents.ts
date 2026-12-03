import { createHash, randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { nodeFileLayer, type FileLayer } from '../store/file-layer.js';
import { ticketWorkspacePaths } from './paths.js';

/** Server-written documents: the Spec, Plan, Ticket snapshot, the Trace matrix, the verdict and the latest test or Check output. */
const DOCUMENT_NAMES = new Set([
  'requirements.md',
  'plan.md',
  'ticket.json',
  'trace.yml',
  'verdict.yml',
  'latest-output.md',
]);
const NUMBERED_DOCUMENT_PATTERNS = [
  /^patch-[1-9]\d*\.md$/,
  /^correct-course-[1-9]\d*\.md$/,
  /^handoffs\/H-[1-9]\d*\.yml$/,
  /^review-bundle-[1-9]\d*\.md$/,
];

export interface DocumentOptions {
  fileLayer?: FileLayer;
  id?: () => string;
}

export interface WrittenDocument {
  path: string;
  hash: string;
}

function assertDocumentName(name: string): void {
  if (
    DOCUMENT_NAMES.has(name) ||
    NUMBERED_DOCUMENT_PATTERNS.some((pattern) => pattern.test(name))
  ) {
    return;
  }
  throw new Error(`Document name is not server-writable: ${name}.`);
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Atomically writes one server-owned Ticket Workspace document and returns its exact-byte hash. */
export async function writeDocument(
  root: string,
  ticketKey: string,
  name: string,
  contents: string | Uint8Array,
  options: DocumentOptions = {},
): Promise<WrittenDocument> {
  assertDocumentName(name);
  const fileLayer = options.fileLayer ?? nodeFileLayer;
  const bytes =
    typeof contents === 'string' ? Buffer.from(contents, 'utf8') : Buffer.from(contents);
  const paths = ticketWorkspacePaths(root, ticketKey);
  const path = paths.document(name);
  const temporary = paths.temporaryDocument((options.id ?? randomUUID)());
  await fileLayer.mkdir(dirname(path), { recursive: true });
  await fileLayer.writeBytes(temporary, bytes);
  try {
    await fileLayer.rename(temporary, path);
  } catch (error) {
    await fileLayer.rm(temporary, { force: true });
    throw error;
  }
  return { path, hash: sha256(bytes) };
}

/** Reads the exact bytes of a server-owned Ticket Workspace document. */
export async function readDocument(
  root: string,
  ticketKey: string,
  name: string,
  options: Pick<DocumentOptions, 'fileLayer'> = {},
): Promise<Buffer> {
  assertDocumentName(name);
  return (options.fileLayer ?? nodeFileLayer).readBytes(
    ticketWorkspacePaths(root, ticketKey).document(name),
  );
}

/** Lists workspace-relative files for deterministic glob matching by the scheduler. */
export async function listWorkspacePaths(root: string): Promise<string[]> {
  async function walk(directory: string): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(join(root, directory), { withFileTypes: true });
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')
        return [];
      throw error;
    }
    const nested = await Promise.all(
      entries.map(async (entry) => {
        const path = posix.join(directory.replaceAll('\\', '/'), entry.name);
        if (entry.isDirectory()) return walk(path);
        return entry.isFile() ? [path] : [];
      }),
    );
    return nested.flat();
  }
  return walk('.');
}
