import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ErrorCodeSchema } from '../../src/engine/schemas.js';
import {
  createGitRunner,
  INDEX_LOCK_ATTEMPTS,
  type ExecFunction,
  type GitRunnerOptions,
} from '../../src/git/git.js';
import { createRepo, isProtected, requireUnprotected, type Repo } from '../../src/git/repo.js';
import { exec, type ExecOptions } from '../../src/run/exec.js';
import { required } from '../support/required.js';
import { createTempGitRepo, type TempGitRepo } from '../support/git-repo.js';

const PROTECTED = ['main', 'master', 'develop'];

interface RecordedCall {
  argv: readonly [string, ...string[]];
  options: ExecOptions;
}

function recordingExec(calls: RecordedCall[]): ExecFunction {
  return (argv, options) => {
    calls.push({ argv, options });
    return exec(argv, options);
  };
}

function openRepo(temp: TempGitRepo, options: Omit<GitRunnerOptions, 'environment'> = {}): Repo {
  return createRepo(temp.root, createGitRunner({ ...options, environment: temp.environment }));
}

describe('git runner', () => {
  let temp: TempGitRepo;

  beforeEach(async () => {
    temp = await createTempGitRepo();
  });

  afterEach(async () => {
    await temp.cleanup();
  });

  it('runs every git call through exec with the git profile and pinned CRLF settings', async () => {
    const calls: RecordedCall[] = [];
    const result = await openRepo(temp, { exec: recordingExec(calls) }).headSha();

    expect(result).toEqual({ ok: true, value: (await temp.git(['rev-parse', 'HEAD'])).trim() });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toEqual([
      'git',
      '-c',
      'core.autocrlf=false',
      '-c',
      'core.safecrlf=false',
      'rev-parse',
      '--verify',
      'HEAD',
    ]);
    expect(calls[0]?.options).toMatchObject({ envProfile: 'git', cwd: temp.root });
  });

  it('passes the identity and keeps JIRA_* and GITHUB_TOKEN out of the child', async () => {
    const calls: RecordedCall[] = [];
    const repo = openRepo(temp, { exec: recordingExec(calls) });

    const committed = await repo.run(['commit', '--allow-empty', '-m', 'identity probe']);
    expect(committed.ok).toBe(true);
    expect((await temp.git(['log', '-1', '--format=%an <%ae>'])).trim()).toBe(
      'Test Identity <test@example.invalid>',
    );

    // Run a Node child with exactly the options the runner sent to exec for the commit.
    const probe = await exec(
      [process.execPath, '-e', 'process.stdout.write(Object.keys(process.env).join("\\n"))'],
      required(calls[0], 'the recorded commit call').options,
    );
    const childKeys = probe.stdout.split('\n');
    expect(childKeys).toContain('GIT_CONFIG_GLOBAL');
    expect(childKeys).not.toContain('JIRA_API_TOKEN');
    expect(childKeys).not.toContain('JIRA_BASE_URL');
    expect(childKeys).not.toContain('GITHUB_TOKEN');
  });

  it("returns E_GIT_FAILED carrying git's own message", async () => {
    const result = await openRepo(temp).run(['log', '-1', 'no-such-ref']);

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        code: 'E_GIT_FAILED',
        message: expect.stringContaining('no-such-ref'),
      }),
    );
  });

  it('returns E_GIT_FAILED when git does not finish within the timeout', async () => {
    const timedOut: ExecFunction = async () => ({
      timedOut: true,
      exitCode: null,
      stdout: '',
      stderr: '',
    });
    const result = await openRepo(temp, { exec: timedOut }).headSha();

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        code: 'E_GIT_FAILED',
        message: expect.stringContaining('timed out'),
      }),
    );
  });

  it('retries index.lock contention a bounded number of times, then fails', async () => {
    const sleeps: number[] = [];
    const lockPath = join(temp.root, '.git', 'index.lock');
    await writeFile(lockPath, '');

    const result = await openRepo(temp, {
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
    }).run(['add', '.']);

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        code: 'E_GIT_FAILED',
        message: expect.stringMatching(/index\.lock/),
      }),
    );
    expect(sleeps).toHaveLength(INDEX_LOCK_ATTEMPTS - 1);
    await rm(lockPath, { force: true });
  });

  it('stops retrying as soon as the index.lock is released', async () => {
    const sleeps: number[] = [];
    const lockPath = join(temp.root, '.git', 'index.lock');
    await writeFile(lockPath, '');

    const result = await openRepo(temp, {
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
        await rm(lockPath, { force: true });
      },
    }).run(['add', '.']);

    expect(result).toEqual({ ok: true, value: '' });
    expect(sleeps).toHaveLength(1);
  });

  it('does not retry a failure that is not index.lock contention', async () => {
    const sleeps: number[] = [];
    const result = await openRepo(temp, {
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
    }).run(['log', '-1', 'no-such-ref']);

    expect(result).toEqual(expect.objectContaining({ ok: false, code: 'E_GIT_FAILED' }));
    expect(sleeps).toEqual([]);
  });
});

describe('repository state', () => {
  let temp: TempGitRepo;

  beforeEach(async () => {
    temp = await createTempGitRepo();
  });

  afterEach(async () => {
    await temp.cleanup();
  });

  it('reads the current branch and the HEAD commit', async () => {
    const repo = openRepo(temp);

    expect(await repo.currentBranch()).toEqual({ ok: true, value: 'main' });
    expect(await repo.headSha()).toEqual({
      ok: true,
      value: (await temp.git(['rev-parse', 'HEAD'])).trim(),
    });
  });

  it('isProtected matches branches in the configured list only', () => {
    expect(isProtected('main', PROTECTED)).toBe(true);
    expect(isProtected('develop', PROTECTED)).toBe(true);
    expect(isProtected('agentflow/FAKE-1', PROTECTED)).toBe(false);
  });

  it('requireUnprotected refuses a protected branch with E_PROTECTED_BRANCH', () => {
    expect(requireUnprotected('develop', PROTECTED)).toEqual(
      expect.objectContaining({ ok: false, code: 'E_PROTECTED_BRANCH' }),
    );
    expect(requireUnprotected('agentflow/FAKE-1', PROTECTED)).toEqual({
      ok: true,
      value: undefined,
    });
  });
});

describe('clean-tree check', () => {
  let temp: TempGitRepo;

  beforeEach(async () => {
    temp = await createTempGitRepo();
  });

  afterEach(async () => {
    await temp.cleanup();
  });

  it('reports no uncommitted paths in a clean repository', async () => {
    expect(await openRepo(temp).uncommittedPaths()).toEqual({ ok: true, value: [] });
  });

  it('lists modified, untracked, staged and nested changes with / separators', async () => {
    await temp.writeFile('README.md', 'changed\n');
    await temp.writeFile('src/new.ts', 'export {};\n');
    await temp.writeFile('staged.txt', 'staged\n');
    await temp.git(['add', 'staged.txt']);

    expect(await openRepo(temp).uncommittedPaths()).toEqual({
      ok: true,
      value: ['README.md', 'src/new.ts', 'staged.txt'],
    });
  });

  it('lists a staged rename by its new path only', async () => {
    await temp.writeFile('old-name.txt', 'body\n');
    await temp.git(['add', 'old-name.txt']);
    await temp.git(['commit', '-m', 'add old name']);
    await temp.git(['mv', 'old-name.txt', 'new-name.txt']);

    expect(await openRepo(temp).uncommittedPaths()).toEqual({
      ok: true,
      value: ['new-name.txt'],
    });
  });

  it('ignores git-ignored files and anything under .agentflow/', async () => {
    await temp.writeFile('.gitignore', '*.log\n');
    await temp.git(['add', '.gitignore']);
    await temp.git(['commit', '-m', 'ignore logs']);
    await temp.writeFile('build.log', 'ignored\n');
    await temp.writeFile('.agentflow/tickets/FAKE-1/ticket.json', '{}\n');
    await temp.writeFile('notes.txt', 'real change\n');

    expect(await openRepo(temp).uncommittedPaths()).toEqual({
      ok: true,
      value: ['notes.txt'],
    });
  });

  it('checkCleanTree refuses a dirty tree with E_TREE_DIRTY naming the files', async () => {
    await temp.writeFile('notes.txt', 'real change\n');

    expect(await openRepo(temp).checkCleanTree()).toEqual(
      expect.objectContaining({
        ok: false,
        code: 'E_TREE_DIRTY',
        message: expect.stringContaining('notes.txt'),
      }),
    );
  });
});

describe('feature branch', () => {
  let temp: TempGitRepo;

  beforeEach(async () => {
    temp = await createTempGitRepo();
  });

  afterEach(async () => {
    await temp.cleanup();
  });

  it('creates agentflow/<KEY> from the base and checks it out', async () => {
    const repo = openRepo(temp);
    const mainSha = (await temp.git(['rev-parse', 'main'])).trim();

    expect(await repo.ensureFeatureBranch('FAKE-1', 'main')).toEqual({
      ok: true,
      value: 'agentflow/FAKE-1',
    });
    expect(await repo.currentBranch()).toEqual({ ok: true, value: 'agentflow/FAKE-1' });
    expect(await repo.headSha()).toEqual({ ok: true, value: mainSha });
  });

  it('checks out an existing feature branch without resetting it', async () => {
    await temp.git(['switch', '-c', 'agentflow/FAKE-1', 'main']);
    await temp.writeFile('feature.txt', 'work\n');
    await temp.git(['add', 'feature.txt']);
    await temp.git(['commit', '-m', 'feature work']);
    const featureSha = (await temp.git(['rev-parse', 'HEAD'])).trim();
    await temp.git(['switch', 'main']);

    const repo = openRepo(temp);
    expect(await repo.ensureFeatureBranch('FAKE-1', 'main')).toEqual({
      ok: true,
      value: 'agentflow/FAKE-1',
    });
    expect(await repo.currentBranch()).toEqual({ ok: true, value: 'agentflow/FAKE-1' });
    expect(await repo.headSha()).toEqual({ ok: true, value: featureSha });
  });

  it('fails when the base does not exist and creates no branch', async () => {
    const repo = openRepo(temp);

    expect(await repo.ensureFeatureBranch('FAKE-1', 'no-such-base')).toEqual(
      expect.objectContaining({ ok: false, code: 'E_GIT_FAILED' }),
    );
    expect(await repo.currentBranch()).toEqual({ ok: true, value: 'main' });
    expect((await temp.git(['for-each-ref', 'refs/heads/agentflow'])).trim()).toBe('');
  });

  it('refuses an invalid Ticket key or a base that looks like an option', async () => {
    const repo = openRepo(temp);

    expect(await repo.ensureFeatureBranch('not a key', 'main')).toEqual(
      expect.objectContaining({ ok: false, code: 'E_BAD_INPUT' }),
    );
    expect(await repo.ensureFeatureBranch('FAKE-1', '--force')).toEqual(
      expect.objectContaining({ ok: false, code: 'E_BAD_INPUT' }),
    );
  });
});

describe('error codes', () => {
  it('ErrorCodeSchema includes the git codes', () => {
    expect(ErrorCodeSchema.options).toEqual(
      expect.arrayContaining(['E_GIT_FAILED', 'E_TREE_DIRTY', 'E_PROTECTED_BRANCH']),
    );
  });
});
