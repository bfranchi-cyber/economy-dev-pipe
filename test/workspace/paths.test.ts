import { describe, expect, it } from 'vitest';
import { getRepoPaths, repoLockPath } from '../../src/workspace/paths.js';

describe('Agentflow repository paths', () => {
  it('centralizes the Ticket root, record, Memlog, blobs, lock, and metrics paths', () => {
    const paths = getRepoPaths('C:/Users/dev/.agentflow', 'repo-id', 'FAKE-1');

    expect(paths.ticketDirectory).toBe('C:\\Users\\dev\\.agentflow\\repo-id\\FAKE-1');
    expect(paths.record).toBe('C:\\Users\\dev\\.agentflow\\repo-id\\FAKE-1\\record.yml');
    expect(paths.memlog).toBe('C:\\Users\\dev\\.agentflow\\repo-id\\FAKE-1\\memlog.md');
    expect(paths.toolCalls).toBe('C:\\Users\\dev\\.agentflow\\repo-id\\FAKE-1\\tool-calls.yml');
    expect(paths.blobs).toBe('C:\\Users\\dev\\.agentflow\\repo-id\\FAKE-1\\blobs');
    expect(paths.lock).toBe('C:\\Users\\dev\\.agentflow\\repo-id\\lock');
    expect(paths.metrics).toBe('C:\\Users\\dev\\.agentflow\\repo-id\\FAKE-1\\metrics.yml');
  });

  it('builds a blob file path and a temporary record path from the same Ticket root', () => {
    const paths = getRepoPaths('C:/Users/dev/.agentflow', 'repo-id', 'FAKE-1');

    expect(paths.blob('a'.repeat(64))).toBe(
      `C:\\Users\\dev\\.agentflow\\repo-id\\FAKE-1\\blobs\\${'a'.repeat(64)}`,
    );
    expect(paths.temporaryRecord('token-1')).toBe(
      'C:\\Users\\dev\\.agentflow\\repo-id\\FAKE-1\\.record-token-1.tmp',
    );
  });

  it('builds the temporary blob path inside the blobs folder, away from any blob hash', () => {
    const paths = getRepoPaths('C:/Users/dev/.agentflow', 'repo-id', 'FAKE-1');

    expect(paths.temporaryBlob('token-1')).toBe(
      'C:\\Users\\dev\\.agentflow\\repo-id\\FAKE-1\\blobs\\.blob-token-1.tmp',
    );
  });

  it('gives the repo lock path from one function that the Ticket paths also use', () => {
    expect(repoLockPath('C:/Users/dev/.agentflow', 'repo-id')).toBe(
      'C:\\Users\\dev\\.agentflow\\repo-id\\lock',
    );
    expect(getRepoPaths('C:/Users/dev/.agentflow', 'repo-id', 'FAKE-1').lock).toBe(
      repoLockPath('C:/Users/dev/.agentflow', 'repo-id'),
    );
  });

  it('rejects empty path components, including the repo id', () => {
    expect(() => getRepoPaths('', 'repo-id', 'FAKE-1')).toThrow();
    expect(() => getRepoPaths('C:/Users/dev/.agentflow', '', 'FAKE-1')).toThrow();
    expect(() => getRepoPaths('C:/Users/dev/.agentflow', 'repo-id', '')).toThrow();
    expect(() => repoLockPath('C:/Users/dev/.agentflow', '  ')).toThrow();
  });

  it('rejects separators and dot segments in identifiers so no path escapes the repo folder', () => {
    expect(() => getRepoPaths('C:/Users/dev/.agentflow', 'repo-id', '../FAKE-1')).toThrow();
    expect(() => getRepoPaths('C:/Users/dev/.agentflow', 'repo-id', 'a/b')).toThrow();
    expect(() => getRepoPaths('C:/Users/dev/.agentflow', '..', 'FAKE-1')).toThrow();
    expect(() => getRepoPaths('C:/Users/dev/.agentflow', 'a\\b', 'FAKE-1')).toThrow();
  });
});
