import { dirname } from 'node:path';
import { stringify } from 'yaml';
import { z } from 'zod';
import { nodeFileLayer, type FileLayer } from './file-layer.js';
import { isMissingFile } from './fs-error.js';

const MemlogEntrySchema = z
  .object({
    timestamp: z.iso.datetime(),
    row_id: z.string().min(1),
    message: z.string(),
  })
  .strict();
export type MemlogEntry = z.infer<typeof MemlogEntrySchema>;

export interface ToolCallEntry {
  timestamp: string;
  tool: string;
  key: string;
  ok: boolean;
  error_code?: string;
}

async function appendYamlDocument(
  path: string,
  entry: object,
  fileLayer: FileLayer,
): Promise<void> {
  await fileLayer.mkdir(dirname(path), { recursive: true });
  await fileLayer.appendFile(path, `---\n${stringify(entry)}`, 'utf8');
}

/** Appends one Memlog entry; every entry must carry the graph row id it was written for. */
export async function appendMemlog(
  path: string,
  entry: MemlogEntry,
  fileLayer: FileLayer = nodeFileLayer,
): Promise<void> {
  await appendYamlDocument(path, MemlogEntrySchema.parse(entry), fileLayer);
}

export function appendToolCall(
  path: string,
  entry: ToolCallEntry,
  fileLayer: FileLayer = nodeFileLayer,
): Promise<void> {
  return appendYamlDocument(path, entry, fileLayer);
}

/** Reads a Memlog; a log that does not exist yet reads as empty. */
export async function readMemlog(
  path: string,
  fileLayer: FileLayer = nodeFileLayer,
): Promise<string> {
  try {
    return await fileLayer.readFile(path, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return '';
    throw error;
  }
}

/** Offsets of each entry: a `---` line at column 0 starts one YAML document. */
function documentStarts(contents: string): number[] {
  const pattern = /^---\n/gm;
  const starts: number[] = [];
  for (let match = pattern.exec(contents); match; match = pattern.exec(contents)) {
    starts.push(match.index);
  }
  return starts;
}

/** The count recorded in record.yml as `memlog_entries`: the number of Memlog entries. */
export function countMemlogEntries(contents: string): number {
  return documentStarts(contents).length;
}

/** The entry count on disk, the figure every commit records as `memlog_entries`. */
export async function memlogEntryCount(
  path: string,
  fileLayer: FileLayer = nodeFileLayer,
): Promise<number> {
  return countMemlogEntries(await readMemlog(path, fileLayer));
}

/**
 * Reconciles a Memlog with the count recorded in record.yml on resume. A longer log is cut
 * back to the recorded entries; a shorter log, or a missing one, is refused as corrupt.
 */
export async function reconcileMemlog(
  path: string,
  recordedLines: number,
  fileLayer: FileLayer = nodeFileLayer,
): Promise<void> {
  const contents = await readMemlog(path, fileLayer);
  const starts = documentStarts(contents);
  if (starts.length < recordedLines) throw corruptMemlog(path, recordedLines, starts.length);
  if (starts.length > recordedLines) {
    const cut = recordedLines === 0 ? 0 : (starts[recordedLines] ?? contents.length);
    await fileLayer.truncate(path, Buffer.byteLength(contents.slice(0, cut), 'utf8'));
  }
}

function corruptMemlog(path: string, expectedLines: number, actualLines: number): Error {
  const error = new Error(
    `Memlog at ${path} has ${actualLines} entries; record.yml requires ${expectedLines}.`,
  );
  Object.assign(error, { code: 'E_RECORD_CORRUPT' });
  return error;
}
