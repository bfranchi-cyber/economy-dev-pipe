import { createHash, randomUUID } from 'node:crypto';
import { getRepoPaths } from '../workspace/paths.js';
import { nodeFileLayer, type FileLayer } from './file-layer.js';
import { isMissingFile } from './fs-error.js';

const HASH_PATTERN = /^[0-9a-f]{64}$/;

export interface BlobOptions {
  fileLayer?: FileLayer;
}

/** Stores bytes under their SHA-256 and returns the lowercase hex hash. Identical bytes are written once. */
export async function putBlob(
  home: string,
  repoId: string,
  ticketKey: string,
  bytes: Uint8Array,
  options: BlobOptions = {},
): Promise<string> {
  const fileLayer = options.fileLayer ?? nodeFileLayer;
  const hash = sha256Hex(bytes);
  const paths = getRepoPaths(home, repoId, ticketKey);
  const path = paths.blob(hash);
  const existing = await readBytesIfPresent(fileLayer, path);
  if (existing === undefined) {
    await writeAtomically(fileLayer, paths.blobs, paths.temporaryBlob(randomUUID()), path, bytes);
  } else if (sha256Hex(existing) !== hash) {
    throw corruptBlob(path, 'Existing content does not match its address.');
  }
  return hash;
}

/** Returns the blob bytes, verifying them against their address on every read. */
export async function getBlob(
  home: string,
  repoId: string,
  ticketKey: string,
  hash: string,
  options: BlobOptions = {},
): Promise<Buffer> {
  const fileLayer = options.fileLayer ?? nodeFileLayer;
  const paths = getRepoPaths(home, repoId, ticketKey);
  if (!HASH_PATTERN.test(hash)) throw corruptBlob(paths.blobs, 'Blob hash is malformed.');
  const path = paths.blob(hash);
  const bytes = await readBytesIfPresent(fileLayer, path);
  if (bytes === undefined) throw corruptBlob(path, 'Blob is missing.');
  if (sha256Hex(bytes) !== hash) throw corruptBlob(path, 'Blob content failed its SHA-256 check.');
  return bytes;
}

/** The hash name only ever appears complete: bytes go to a temporary file, then are renamed into place. */
async function writeAtomically(
  fileLayer: FileLayer,
  directory: string,
  temporary: string,
  destination: string,
  bytes: Uint8Array,
): Promise<void> {
  await fileLayer.mkdir(directory, { recursive: true });
  await fileLayer.writeBytes(temporary, bytes);
  try {
    await fileLayer.rename(temporary, destination);
  } catch (error) {
    await fileLayer.rm(temporary, { force: true });
    throw error;
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readBytesIfPresent(fileLayer: FileLayer, path: string): Promise<Buffer | undefined> {
  try {
    return await fileLayer.readBytes(path);
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }
}

function corruptBlob(path: string, reason: string): Error {
  const error = new Error(`${reason} ${path}`);
  Object.assign(error, { code: 'E_RECORD_CORRUPT' });
  return error;
}
