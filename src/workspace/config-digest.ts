import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';

const CONFIG_FILES = [
  '.agentflow/config.yml',
  '.agentflow/stage-graph.yml',
  '.agentflow/personas.yml',
] as const;
const TOOLS_DIRECTORY = '.agentflow/tools';
const TREE_DIRECTORIES = ['.agentflow/prompts', '.agentflow/templates'] as const;

interface ConfigFile {
  path: string;
  bytes: Buffer;
}

/**
 * SHA-256 over the FR-10 set: the config files, `tools/*.yml` at the top level, and every
 * file under `prompts/` and `templates/`. Files are sorted by code-unit `/`-normalized path,
 * and each contributes path, NUL, exact bytes, NUL. Missing files are skipped, not errors.
 */
export async function calculateConfigDigest(root: string): Promise<string> {
  const paths = [
    ...CONFIG_FILES,
    ...(await listToolFiles(root)),
    ...(await Promise.all(TREE_DIRECTORIES.map((directory) => listTree(root, directory)))).flat(),
  ];
  const files = (await Promise.all(paths.map((path) => readIfPresent(root, path)))).filter(
    isPresent,
  );
  files.sort(byPath);

  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file.path, 'utf8').update('\0', 'utf8').update(file.bytes).update('\0', 'utf8');
  }
  return hash.digest('hex');
}

async function readDirectory(root: string, directory: string): Promise<Dirent[]> {
  try {
    return await readdir(join(root, directory), { withFileTypes: true });
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }
}

async function listToolFiles(root: string): Promise<string[]> {
  const entries = await readDirectory(root, TOOLS_DIRECTORY);
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.yml'))
    .map((entry) => posix.join(TOOLS_DIRECTORY, entry.name));
}

async function listTree(root: string, directory: string): Promise<string[]> {
  const entries = await readDirectory(root, directory);
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = posix.join(directory, entry.name);
      if (entry.isDirectory()) return listTree(root, path);
      return entry.isFile() ? [path] : [];
    }),
  );
  return nested.flat();
}

async function readIfPresent(root: string, path: string): Promise<ConfigFile | undefined> {
  try {
    return { path, bytes: await readFile(join(root, path)) };
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function isPresent(file: ConfigFile | undefined): file is ConfigFile {
  return file !== undefined;
}

function byPath(left: ConfigFile, right: ConfigFile): number {
  if (left.path === right.path) return 0;
  return left.path < right.path ? -1 : 1;
}
