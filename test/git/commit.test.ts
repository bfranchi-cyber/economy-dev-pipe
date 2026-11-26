import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commitRunDiff, type RunCommitRequest } from '../../src/git/commit.js';
import { createGitRunner, type GitResult } from '../../src/git/git.js';
import { createRepo, type Repo } from '../../src/git/repo.js';
import { takeSnapshot } from '../../src/git/snapshot.js';
import { createTempGitRepo, TEST_IDENTITY, type TempGitRepo } from '../support/git-repo.js';

const CLOCK = { now: () => '2026-11-24T10:00:00.000Z' };
const TICKET_BRANCH = 'agentflow/PROJ-1';
const PROTECTED = ['main', 'master', 'develop'];

/** The value of a successful result; fails the test with git's message otherwise. */
function okValue<T>(result: GitResult<T>): T {
  if (!result.ok) throw new Error(`Expected success, got ${result.code}: ${result.message}`);
  return result.value;
}

describe('commitRunDiff', () => {
  let temp: TempGitRepo;
  let repo: Repo;

  beforeEach(async () => {
    temp = await createTempGitRepo();
    await temp.git(['switch', '-c', TICKET_BRANCH]);
    repo = createRepo(temp.root, createGitRunner({ environment: temp.environment }));
  });

  afterEach(async () => {
    await temp.cleanup();
  });

  async function treeId(): Promise<string> {
    return okValue(await takeSnapshot(repo, CLOCK)).id;
  }

  async function headSha(): Promise<string> {
    return (await temp.git(['rev-parse', 'HEAD'])).trim();
  }

  function requestFor(
    startTree: string,
    endTree: string,
    overrides: Partial<RunCommitRequest> = {},
  ): RunCommitRequest {
    return {
      key: 'PROJ-1',
      goalId: 'G-2',
      phase: 'build',
      summary: 'add greeting',
      runId: 'run-1',
      goalFiles: ['src/**'],
      startTree,
      endTree,
      protectedBranches: PROTECTED,
      ...overrides,
    };
  }

  /** The paths the HEAD commit changed, sorted. */
  async function committedPaths(): Promise<string[]> {
    const listed = await temp.git(['show', '--name-only', '--format=', 'HEAD']);
    return listed
      .split('\n')
      .filter((line) => line.length > 0)
      .toSorted();
  }

  it('commits exactly the diff between the Snapshots, with the Run message', async () => {
    const start = await treeId();
    await temp.writeFile('src/greet.ts', 'export const greet = () => "hi";\n');
    const end = await treeId();

    const outcome = okValue(await commitRunDiff(repo, requestFor(start, end)));

    expect(outcome).toEqual({
      status: 'committed',
      sha: await headSha(),
      paths: ['src/greet.ts'],
      warnings: [],
    });
    expect(await committedPaths()).toEqual(['src/greet.ts']);
    expect((await temp.git(['log', '-1', '--format=%B'])).trim()).toBe(
      'PROJ-1 G-2 build: add greeting\n\nAgentflow-Run: run-1',
    );
  });

  it('does not commit a file that changed by hand before the Run started', async () => {
    await temp.writeFile('notes/hand.txt', 'edited by hand before the Run\n');
    const start = await treeId();
    await temp.writeFile('src/greet.ts', 'export const greet = () => "hi";\n');
    const end = await treeId();

    okValue(await commitRunDiff(repo, requestFor(start, end)));

    expect(await committedPaths()).toEqual(['src/greet.ts']);
    expect(await temp.git(['status', '--porcelain', '--untracked-files=all'])).toContain(
      '?? notes/hand.txt',
    );
  });

  it('leaves an unrelated file staged in the real index and does not commit it', async () => {
    await temp.writeFile('staged.txt', 'staged before the Run\n');
    await temp.git(['add', 'staged.txt']);
    const start = await treeId();
    await temp.writeFile('src/greet.ts', 'export const greet = () => "hi";\n');
    const end = await treeId();

    okValue(await commitRunDiff(repo, requestFor(start, end)));

    expect(await committedPaths()).toEqual(['src/greet.ts']);
    expect((await temp.git(['diff', '--cached', '--name-only'])).trim()).toBe('staged.txt');
    expect(await temp.git(['status', '--porcelain', '--untracked-files=all'])).not.toContain(
      'src/greet.ts',
    );
  });

  it('commits deletions and added files in the diff', async () => {
    const start = await treeId();
    await rm(join(temp.root, 'README.md'));
    await temp.writeFile('src/new.ts', 'export {};\n');
    const end = await treeId();

    const outcome = okValue(
      await commitRunDiff(repo, requestFor(start, end, { goalFiles: ['**'] })),
    );

    expect(outcome).toMatchObject({ status: 'committed', paths: ['README.md', 'src/new.ts'] });
    expect(await committedPaths()).toEqual(['README.md', 'src/new.ts']);
    expect((await temp.git(['ls-tree', '-r', '--name-only', 'HEAD'])).trim()).toBe('src/new.ts');
  });

  it('commits a path outside the Goal files and returns it as a warning', async () => {
    const start = await treeId();
    await temp.writeFile('docs/notes.md', 'outside the Goal\n');
    await temp.writeFile('src/greet.ts', 'export const greet = () => "hi";\n');
    const end = await treeId();

    const outcome = okValue(await commitRunDiff(repo, requestFor(start, end)));

    expect(outcome).toEqual({
      status: 'committed',
      sha: await headSha(),
      paths: ['docs/notes.md', 'src/greet.ts'],
      warnings: ['docs/notes.md is outside the files of Goal G-2; committed anyway.'],
    });
    expect(await committedPaths()).toEqual(['docs/notes.md', 'src/greet.ts']);
  });

  it('refuses a protected branch with E_PROTECTED_BRANCH and commits nothing', async () => {
    const start = await treeId();
    await temp.writeFile('src/greet.ts', 'export const greet = () => "hi";\n');
    const end = await treeId();
    const before = await headSha();

    const result = await commitRunDiff(
      repo,
      requestFor(start, end, { protectedBranches: [TICKET_BRANCH] }),
    );

    expect(result).toEqual(expect.objectContaining({ ok: false, code: 'E_PROTECTED_BRANCH' }));
    expect(await headSha()).toBe(before);
  });

  it('refuses a .agentflow/ path, names it, and commits nothing', async () => {
    const start = (await temp.git(['rev-parse', 'HEAD^{tree}'])).trim();
    await temp.writeFile('.agentflow/tickets/PROJ-1/ticket.json', '{}\n');
    await temp.git(['add', '-f', '.agentflow/tickets/PROJ-1/ticket.json']);
    await temp.git(['commit', '-m', 'Record ticket']);
    const before = await headSha();
    const end = (await temp.git(['rev-parse', 'HEAD^{tree}'])).trim();

    const result = await commitRunDiff(repo, requestFor(start, end));

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        code: 'E_BAD_INPUT',
        message: expect.stringContaining('.agentflow/tickets/PROJ-1/ticket.json'),
      }),
    );
    expect(await headSha()).toBe(before);
  });

  it('does nothing and says so when the diff is empty', async () => {
    const start = await treeId();
    const end = await treeId();
    const before = await headSha();

    const outcome = okValue(await commitRunDiff(repo, requestFor(start, end)));

    expect(outcome).toEqual({
      status: 'no-changes',
      message: 'Run run-1 changed no files; nothing to commit.',
    });
    expect(await headSha()).toBe(before);
  });

  it('finds the commit of a Run that was already committed and makes no new commit', async () => {
    const start = await treeId();
    await temp.writeFile('src/greet.ts', 'export const greet = () => "hi";\n');
    const end = await treeId();
    const first = okValue(await commitRunDiff(repo, requestFor(start, end)));
    const countBefore = (await temp.git(['rev-list', '--count', 'HEAD'])).trim();

    const second = okValue(await commitRunDiff(repo, requestFor(start, end)));

    expect(first.status).toBe('committed');
    expect(second).toEqual({ status: 'already-committed', sha: await headSha() });
    expect((await temp.git(['rev-list', '--count', 'HEAD'])).trim()).toBe(countBefore);
  });

  it('commits with the identity from the global git config', async () => {
    const start = await treeId();
    await temp.writeFile('src/greet.ts', 'export const greet = () => "hi";\n');
    const end = await treeId();

    okValue(await commitRunDiff(repo, requestFor(start, end)));

    expect((await temp.git(['log', '-1', '--format=%an <%ae>'])).trim()).toBe(
      `${TEST_IDENTITY.name} <${TEST_IDENTITY.email}>`,
    );
  });

  it('refuses a Run id that could inject a second trailer, with E_BAD_INPUT', async () => {
    const start = await treeId();
    await temp.writeFile('src/greet.ts', 'export const greet = () => "hi";\n');
    const end = await treeId();

    const result = await commitRunDiff(repo, requestFor(start, end, { runId: 'run-1\nX: y' }));

    expect(result).toEqual(expect.objectContaining({ ok: false, code: 'E_BAD_INPUT' }));
  });
});
