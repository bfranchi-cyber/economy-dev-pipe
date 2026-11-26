import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  diffSnapshots,
  takeSnapshot,
  unattributedChanges,
  verifyCommitTree,
} from '../../src/git/snapshot.js';
import { createGitRunner, type ExecFunction, type GitResult } from '../../src/git/git.js';
import { createRepo, type Repo } from '../../src/git/repo.js';
import { exec, type ExecOptions } from '../../src/run/exec.js';
import { createTempGitRepo, type TempGitRepo } from '../support/git-repo.js';
import { required } from '../support/required.js';

const FIXED_NOW = '2026-11-24T10:00:00.000Z';
const CLOCK = { now: () => FIXED_NOW };
const TREE_ID = /^[0-9a-f]{40}$/;

interface RecordedCall {
  argv: readonly [string, ...string[]];
  options: ExecOptions;
}

/** Records every git call; optionally fails the call whose argv names `failSubcommand`. */
function recordingExec(calls: RecordedCall[], failSubcommand?: string): ExecFunction {
  return (argv, options) => {
    calls.push({ argv, options });
    if (failSubcommand !== undefined && argv.includes(failSubcommand)) {
      return Promise.resolve({
        timedOut: false,
        exitCode: 128,
        stdout: '',
        stderr: 'simulated failure',
      });
    }
    return exec(argv, options);
  };
}

function openRepo(temp: TempGitRepo, execFunction?: ExecFunction): Repo {
  const git = createGitRunner({ environment: temp.environment, exec: execFunction });
  return createRepo(temp.root, git);
}

/** The value of a successful result; fails the test with git's message otherwise. */
function okValue<T>(result: GitResult<T>): T {
  if (!result.ok) throw new Error(`Expected success, got ${result.code}: ${result.message}`);
  return result.value;
}

function temporaryIndexOf(calls: readonly RecordedCall[]): string {
  const index = calls
    .map((call) => call.options.env?.GIT_INDEX_FILE)
    .find((value) => value !== undefined);
  if (index === undefined) throw new Error('No git call used a temporary index.');
  return index;
}

/** What the real index and working tree expose, so a Snapshot can be shown not to change them. */
async function observeRealState(temp: TempGitRepo, files: readonly string[]) {
  const bytes: Record<string, string> = {};
  for (const file of files) {
    bytes[file] = await readFile(join(temp.root, file), 'utf8');
  }
  return {
    indexEntries: await temp.git(['ls-files', '-s']),
    status: await temp.git(['status', '--porcelain']),
    bytes,
  };
}

describe('takeSnapshot', () => {
  let temp: TempGitRepo;

  beforeEach(async () => {
    temp = await createTempGitRepo();
  });

  afterEach(async () => {
    await temp.cleanup();
  });

  it('returns the tree id and leaves the real index, working tree and status unchanged', async () => {
    await temp.writeFile('staged.txt', 'staged content\n');
    await temp.git(['add', 'staged.txt']);
    await temp.writeFile('untracked.txt', 'untracked content\n');
    const watched = ['README.md', 'staged.txt', 'untracked.txt'];
    const before = await observeRealState(temp, watched);

    const snapshot = okValue(await takeSnapshot(openRepo(temp), CLOCK));

    expect(snapshot.id).toMatch(TREE_ID);
    expect(await observeRealState(temp, watched)).toEqual(before);
    expect(before.status).toContain('A  staged.txt');
    expect(before.status).toContain('?? untracked.txt');
  });

  it('returns id, head, created_at and the paths that differ from HEAD when taken', async () => {
    await temp.writeFile('staged.txt', 'staged content\n');
    await temp.git(['add', 'staged.txt']);
    await temp.writeFile('untracked.txt', 'untracked content\n');
    const head = (await temp.git(['rev-parse', 'HEAD'])).trim();

    const snapshot = okValue(await takeSnapshot(openRepo(temp), CLOCK));

    expect(snapshot).toEqual({
      id: expect.stringMatching(TREE_ID),
      head,
      created_at: FIXED_NOW,
      paths: ['staged.txt', 'untracked.txt'],
    });
  });

  it('gives the same tree id whatever the user core.autocrlf is', async () => {
    await temp.writeFile('crlf.txt', 'line one\r\nline two\r\n');
    const repo = openRepo(temp);
    const first = okValue(await takeSnapshot(repo, CLOCK));

    const globalConfig = required(temp.environment.GIT_CONFIG_GLOBAL, 'GIT_CONFIG_GLOBAL');
    await writeFile(globalConfig, '[core]\n\tautocrlf = true\n\tsafecrlf = true\n');
    const second = okValue(await takeSnapshot(repo, CLOCK));

    expect(second.id).toBe(first.id);
  });

  it('excludes .agentflow/ and git-ignored files from the tree', async () => {
    await temp.writeFile('.gitignore', '*.log\n');
    await temp.writeFile('debug.log', 'ignored\n');
    await temp.writeFile('.agentflow/tickets/PROJ-1/ticket.json', '{}\n');
    await temp.writeFile('src/app.ts', 'export const app = 1;\n');

    const snapshot = okValue(await takeSnapshot(openRepo(temp), CLOCK));

    const files = (await temp.git(['ls-tree', '-r', '--name-only', snapshot.id])).split('\n');
    expect(files).toContain('src/app.ts');
    expect(files).toContain('.gitignore');
    expect(files).not.toContain('debug.log');
    expect(files.some((file) => file.startsWith('.agentflow/'))).toBe(false);
  });

  it('uses a temporary index outside the repository and removes it after the Snapshot', async () => {
    await temp.writeFile('new.txt', 'new\n');
    const calls: RecordedCall[] = [];

    okValue(await takeSnapshot(openRepo(temp, recordingExec(calls)), CLOCK));

    const index = temporaryIndexOf(calls);
    expect(index.startsWith(temp.root)).toBe(false);
    expect(existsSync(index)).toBe(false);
  });

  it('removes the temporary index even when a step fails', async () => {
    await temp.writeFile('new.txt', 'new\n');
    const calls: RecordedCall[] = [];

    const result = await takeSnapshot(openRepo(temp, recordingExec(calls, 'write-tree')), CLOCK);

    expect(result.ok).toBe(false);
    expect(existsSync(temporaryIndexOf(calls))).toBe(false);
  });
});

describe('diffSnapshots and unattributedChanges', () => {
  let temp: TempGitRepo;

  beforeEach(async () => {
    temp = await createTempGitRepo();
    for (const file of ['keep.txt', 'change.txt', 'gone.txt']) {
      await temp.writeFile(file, `${file}\n`);
    }
    await temp.git(['add', '.']);
    await temp.git(['commit', '-m', 'Add files']);
  });

  afterEach(async () => {
    await temp.cleanup();
  });

  it('lists added, changed and deleted paths with / separators and nothing else', async () => {
    const repo = openRepo(temp);
    const first = okValue(await takeSnapshot(repo, CLOCK));
    await temp.writeFile('change.txt', 'changed\n');
    await rm(join(temp.root, 'gone.txt'));
    await temp.writeFile('docs/new.md', 'added\n');
    const second = okValue(await takeSnapshot(repo, CLOCK));

    expect(await diffSnapshots(repo, first.id, second.id)).toEqual({
      ok: true,
      value: ['change.txt', 'docs/new.md', 'gone.txt'],
    });
  });

  it('lists paths that differ from the previous end Snapshot, and none when nothing differs', async () => {
    const repo = openRepo(temp);
    const last = okValue(await takeSnapshot(repo, CLOCK));
    await temp.writeFile('change.txt', 'changed by hand\n');
    const current = okValue(await takeSnapshot(repo, CLOCK));

    expect(await unattributedChanges(repo, current.id, last.id)).toEqual({
      ok: true,
      value: ['change.txt'],
    });
    expect(await unattributedChanges(repo, last.id, last.id)).toEqual({ ok: true, value: [] });
  });
});

describe('verifyCommitTree', () => {
  let temp: TempGitRepo;

  beforeEach(async () => {
    temp = await createTempGitRepo();
  });

  afterEach(async () => {
    await temp.cleanup();
  });

  it('is true when the commit tree equals the Snapshot and false after a later edit', async () => {
    const repo = openRepo(temp);
    await temp.writeFile('feature.txt', 'first\n');
    await temp.git(['add', 'feature.txt']);
    await temp.git(['commit', '-m', 'Add feature']);
    const head = (await temp.git(['rev-parse', 'HEAD'])).trim();
    const atCommit = okValue(await takeSnapshot(repo, CLOCK));

    expect(await verifyCommitTree(repo, head, atCommit.id)).toEqual({ ok: true, value: true });

    await temp.writeFile('feature.txt', 'edited after the commit\n');
    const later = okValue(await takeSnapshot(repo, CLOCK));

    expect(await verifyCommitTree(repo, head, later.id)).toEqual({ ok: true, value: false });
  });
});
