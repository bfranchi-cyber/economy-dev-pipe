import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isMissingFile } from '../store/fs-error.js';

/** Reads `<root>/.agentflow/<name>`. A missing file is `undefined`; any other read error is rethrown. */
export async function readAgentflowFile(root: string, name: string): Promise<string | undefined> {
  try {
    return await readFile(join(root, '.agentflow', name), 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }
}

/** The first line of a parser error: YAML errors may quote the surrounding source, which can hold a secret. */
export function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n')[0] ?? '';
}
