import { afterEach, describe, expect, it } from 'vitest';
import { createGitRunner } from '../../src/git/git.js';
import { createRepo } from '../../src/git/repo.js';
import { takeSnapshot } from '../../src/git/snapshot.js';
import { createTempGitRepo, type TempGitRepo } from '../support/git-repo.js';

/**
 * The pipeline folder is git-ignored in a real project (FR-43). A Snapshot must still be taken, must not
 * contain any `.agentflow/` content, and must not change the real index or track anything.
 */

let temp: TempGitRepo | undefined;

afterEach(async () => {
  await temp?.cleanup();
  temp = undefined;
});

async function repoWithIgnoredPipelineFolder(): Promise<{
  repo: TempGitRepo;
  git: ReturnType<typeof createRepo>;
}> {
  const repo = await createTempGitRepo();
  temp = repo;
  await repo.writeFile('.gitignore', '.agentflow/\n');
  await repo.git(['add', '.gitignore']);
  await repo.git(['commit', '-m', 'Ignore the pipeline folder']);
  await repo.writeFile('.agentflow/config.yml', 'checkpoint:\n  n: 3\n');
  await repo.writeFile('src/app.txt', 'one\n');
  const git = createRepo(repo.root, createGitRunner({ environment: repo.environment }));
  return { repo, git };
}

describe('a Snapshot of a repository whose pipeline folder is git-ignored', () => {
  it('takes the Snapshot without failing, excluding every .agentflow file and the ignored file itself', async () => {
    const { repo, git } = await repoWithIgnoredPipelineFolder();
    const indexBefore = await repo.git(['ls-files', '-s']);

    const snapshot = await takeSnapshot(git, { now: () => '2026-12-01T10:00:00.000Z' });

    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) return;
    expect(snapshot.value.paths).toEqual(['src/app.txt']);
    const tree = await repo.git(['ls-tree', '-r', '--name-only', snapshot.value.id]);
    expect(tree.split('\n').filter((line) => line.length > 0)).toEqual(
      expect.not.arrayContaining(['.agentflow/config.yml']),
    );
    // The real index is untouched and the ignored folder is still not tracked.
    expect(await repo.git(['ls-files', '-s'])).toBe(indexBefore);
    expect(await repo.git(['ls-files', '.agentflow'])).toBe('');
  });
});
