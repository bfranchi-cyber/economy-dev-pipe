import { join, win32 } from 'node:path';

/** Every file and folder of one Ticket, plus the repo-level lock. Nothing else builds these paths. */
export interface RepoPaths {
  ticketDirectory: string;
  record: string;
  memlog: string;
  toolCalls: string;
  blobs: string;
  lock: string;
  metrics: string;
  /** The file one blob is stored under, named by its SHA-256 hash. */
  blob(hash: string): string;
  /** The temporary file a record is written to before its rename. */
  temporaryRecord(token: string): string;
  /** The temporary file a blob is written to before its rename to its hash name. */
  temporaryBlob(token: string): string;
}

type Joiner = (...parts: string[]) => string;

/** Drive-letter homes use Windows separators on every platform; other homes use the host's. */
function joinerFor(home: string): Joiner {
  return /^[A-Za-z]:[\\/]/.test(home) ? win32.join : join;
}

/** Ids become folder names, so a separator or a dot segment would escape the repo folder. */
function assertSegment(name: string, value: string): void {
  if (!value.trim()) throw new Error(`${name} is required to build storage paths.`);
  if (value === '.' || value === '..' || /[\\/]/.test(value)) {
    throw new Error(`${name} must be a single path segment, got "${value}".`);
  }
}

function assertRepoSegments(home: string, repoId: string): void {
  if (!home.trim()) throw new Error('Home is required to build storage paths.');
  assertSegment('Repository id', repoId);
}

/** The repo-level lock file, `<home>/<repo-id>/lock`. */
export function repoLockPath(home: string, repoId: string): string {
  assertRepoSegments(home, repoId);
  return joinerFor(home)(home, repoId, 'lock');
}

export function getRepoPaths(home: string, repoId: string, ticketKey: string): RepoPaths {
  assertRepoSegments(home, repoId);
  assertSegment('Ticket key', ticketKey);
  const joinPath = joinerFor(home);
  const ticketDirectory = joinPath(home, repoId, ticketKey);
  const blobs = joinPath(ticketDirectory, 'blobs');
  return {
    ticketDirectory,
    record: joinPath(ticketDirectory, 'record.yml'),
    memlog: joinPath(ticketDirectory, 'memlog.md'),
    toolCalls: joinPath(ticketDirectory, 'tool-calls.yml'),
    blobs,
    lock: repoLockPath(home, repoId),
    metrics: joinPath(ticketDirectory, 'metrics.yml'),
    blob: (hash) => joinPath(blobs, hash),
    temporaryRecord: (token) => joinPath(ticketDirectory, `.record-${token}.tmp`),
    temporaryBlob: (token) => joinPath(blobs, `.blob-${token}.tmp`),
  };
}

const ARCHIVE_MARK = '.archived-';
/** The key part is the same pattern as `TicketKeySchema` in `engine/schemas.ts`. */
const TICKET_FOLDER_PATTERN = /^([A-Z][A-Z0-9_]+-\d+)(?:\.archived-.+)?$/;

/** The folder holding every Ticket record of one repository, `<home>/<repo-id>`. */
export function repoFolder(home: string, repoId: string): string {
  assertRepoSegments(home, repoId);
  return joinerFor(home)(home, repoId);
}

/**
 * The folder a restart renames an old Ticket folder to: `<KEY>.archived-<timestamp>`, with `:` and `.`
 * in the timestamp made `-`, and a `-<copy>` suffix from the second archive in the same instant.
 */
export function archivedTicketDirectory(
  home: string,
  repoId: string,
  ticketKey: string,
  timestamp: string,
  copy = 1,
): string {
  assertRepoSegments(home, repoId);
  assertSegment('Ticket key', ticketKey);
  const stamp = timestamp.replace(/[:.]/g, '-');
  assertSegment('Archive timestamp', stamp);
  const suffix = copy > 1 ? `-${copy}` : '';
  return joinerFor(home)(repoFolder(home, repoId), `${ticketKey}${ARCHIVE_MARK}${stamp}${suffix}`);
}

/** The Ticket key a folder in the repo folder belongs to, active (`KEY`) or archived; undefined otherwise. */
export function ticketKeyOfFolder(name: string): string | undefined {
  return TICKET_FOLDER_PATTERN.exec(name)?.[1];
}

export interface TicketWorkspacePaths {
  ticketDirectory: string;
  document(name: string): string;
  temporaryDocument(token: string): string;
}

/** Paths for server-owned artifacts inside `<root>/.agentflow/tickets/<KEY>/`. */
export function ticketWorkspacePaths(root: string, ticketKey: string): TicketWorkspacePaths {
  if (!root.trim()) throw new Error('Workspace root is required to build Ticket Workspace paths.');
  assertSegment('Ticket key', ticketKey);
  const joinPath = joinerFor(root);
  const ticketDirectory = joinPath(root, '.agentflow', 'tickets', ticketKey);
  return {
    ticketDirectory,
    document: (name) => joinPath(ticketDirectory, name),
    temporaryDocument: (token) => joinPath(ticketDirectory, `.document-${token}.tmp`),
  };
}
