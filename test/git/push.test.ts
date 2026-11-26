import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGitRunner, type ExecFunction, type GitResult } from '../../src/git/git.js';
import { pushFastForward } from '../../src/git/push.js';
import { createRepo, type Repo } from '../../src/git/repo.js';
import { exec, type ExecOptions } from '../../src/run/exec.js';
import { createTempGitRepo, type TempGitRepo } from '../support/git-repo.js';

const BRANCH = 'agentflow/PROJ-1';
const REF = `refs/heads/${BRANCH}`;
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

/** True for any argument that would force a push: `-f`, `--force*`, or a `+` refspec. */
function isForceArgument(argument: string): boolean {
  return (
    argument === '-f' ||
    argument.startsWith('--force') ||
    argument.startsWith('+') ||
    argument.includes(':+')
  );
}

/** The value of a successful result; fails the test with git's message otherwise. */
function okValue<T>(result: GitResult<T>): T {
  if (!result.ok) throw new Error(`Expected success, got ${result.code}: ${result.message}`);
  return result.value;
}

describe('pushFastForward', () => {
  let temp: TempGitRepo;
  let remoteDir: string;
  let calls: RecordedCall[];
  let repo: Repo;
  const options = { protectedBranches: PROTECTED, remote: 'origin' };

  beforeEach(async () => {
    temp = await createTempGitRepo();
    remoteDir = await mkdtemp(join(tmpdir(), 'agentflow-remote-'));
    await temp.git(['init', '--bare', remoteDir]);
    await temp.git(['remote', 'add', 'origin', remoteDir]);
    await temp.git(['switch', '-c', BRANCH]);
    calls = [];
    const git = createGitRunner({ environment: temp.environment, exec: recordingExec(calls) });
    repo = createRepo(temp.root, git);
  });

  afterEach(async () => {
    await temp.cleanup();
    await rm(remoteDir, { recursive: true, force: true, maxRetries: 5 });
  });

  async function commitOn(name: string, content: string): Promise<string> {
    await temp.writeFile(name, content);
    await temp.git(['add', name]);
    await temp.git(['commit', '-m', `Add ${name}`]);
    return (await temp.git(['rev-parse', 'HEAD'])).trim();
  }

  /** The sha the bare remote holds for the Feature Branch, or an empty string when it has none. */
  async function remoteSha(): Promise<string> {
    return (await temp.git(['ls-remote', 'origin', REF])).trim().split('\t')[0] ?? '';
  }

  it('pushes the exact SHA to the Feature Branch ref on the remote', async () => {
    const sha = await commitOn('first.txt', 'first\n');

    const result = await pushFastForward(repo, sha, 'PROJ-1', options);

    expect(result).toEqual({ ok: true, value: { status: 'pushed', sha, ref: REF } });
    expect(await remoteSha()).toBe(sha);
  });

  it('is a no-op when the remote already has that SHA', async () => {
    const sha = await commitOn('first.txt', 'first\n');
    okValue(await pushFastForward(repo, sha, 'PROJ-1', options));
    calls.length = 0;

    const result = await pushFastForward(repo, sha, 'PROJ-1', options);

    expect(result).toEqual({ ok: true, value: { status: 'up-to-date', sha, ref: REF } });
    expect(calls.some((call) => call.argv.includes('push'))).toBe(false);
  });

  it('refuses a non-fast-forward push with E_GIT_FAILED, remote unchanged', async () => {
    const pushed = await commitOn('first.txt', 'first\n');
    okValue(await pushFastForward(repo, pushed, 'PROJ-1', options));
    await temp.git(['switch', '-c', 'divergent', 'main']);
    const divergent = await commitOn('second.txt', 'divergent history\n');

    const result = await pushFastForward(repo, divergent, 'PROJ-1', options);

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        code: 'E_GIT_FAILED',
        message: expect.stringContaining('rejected'),
      }),
    );
    expect(await remoteSha()).toBe(pushed);
  });

  it('refuses a protected target branch with E_PROTECTED_BRANCH before any git call', async () => {
    const sha = await commitOn('first.txt', 'first\n');

    const result = await pushFastForward(repo, sha, 'PROJ-1', {
      protectedBranches: [BRANCH],
      remote: 'origin',
    });

    expect(result).toEqual(expect.objectContaining({ ok: false, code: 'E_PROTECTED_BRANCH' }));
    expect(calls).toHaveLength(0);
  });

  it('refuses a non-commit SHA or an option-like remote name with E_BAD_INPUT', async () => {
    const sha = await commitOn('first.txt', 'first\n');

    const badSha = await pushFastForward(repo, '--mirror', 'PROJ-1', options);
    const badRemote = await pushFastForward(repo, sha, 'PROJ-1', {
      ...options,
      remote: '--mirror',
    });

    expect(badSha).toEqual(expect.objectContaining({ ok: false, code: 'E_BAD_INPUT' }));
    expect(badRemote).toEqual(expect.objectContaining({ ok: false, code: 'E_BAD_INPUT' }));
    expect(calls).toHaveLength(0);
  });

  it('never runs git with a force argument, in a push, a rejected push or a no-op', async () => {
    const pushed = await commitOn('first.txt', 'first\n');
    okValue(await pushFastForward(repo, pushed, 'PROJ-1', options));
    okValue(await pushFastForward(repo, pushed, 'PROJ-1', options));
    await temp.git(['switch', '-c', 'divergent', 'main']);
    const divergent = await commitOn('second.txt', 'divergent history\n');
    await pushFastForward(repo, divergent, 'PROJ-1', options);

    expect(calls.some((call) => call.argv.includes('push'))).toBe(true);
    for (const call of calls) {
      expect(call.argv.filter(isForceArgument)).toEqual([]);
    }
  });
});
