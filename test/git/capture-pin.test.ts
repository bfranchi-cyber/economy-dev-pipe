import { afterEach, describe, expect, it } from 'vitest';
import { createGitRunner } from '../../src/git/git.js';
import { pinCapture } from '../../src/git/restore.js';
import { createRepo } from '../../src/git/repo.js';
import { takeSnapshot } from '../../src/git/snapshot.js';
import { createTempGitRepo, type TempGitRepo } from '../support/git-repo.js';

/**
 * A capture pin is named by its tree, so a capture taken before a journal commit that is then refused
 * never blocks a retry on a changed tree: the retry pins its own tree under its own name.
 */

let temp: TempGitRepo | undefined;

afterEach(async () => {
  await temp?.cleanup();
  temp = undefined;
});

describe('content-addressed capture pins', () => {
  it('pins a changed tree under a new name, keeps the earlier capture reachable, and replays the same tree as a no-op', async () => {
    const repo = await createTempGitRepo();
    temp = repo;
    const git = createRepo(repo.root, createGitRunner({ environment: repo.environment }));
    await repo.writeFile('src/app.txt', 'one\n');
    const first = await takeSnapshot(git, { now: () => '2026-12-01T10:00:00.000Z' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect((await pinCapture(git, 'PROJ-1', 'R-1', first.value.id)).ok).toBe(true);

    // The first capture is refused or abandoned; the tree then changes, and the retry captures the new tree.
    await repo.writeFile('src/app.txt', 'two\n');
    const second = await takeSnapshot(git, { now: () => '2026-12-01T10:00:01.000Z' });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect((await pinCapture(git, 'PROJ-1', 'R-1', second.value.id)).ok).toBe(true);
    expect((await pinCapture(git, 'PROJ-1', 'R-1', second.value.id)).ok).toBe(true);

    const refs = await repo.git([
      'for-each-ref',
      '--format=%(refname)',
      'refs/agentflow-snapshots',
    ]);
    expect(refs.trim().split('\n')).toEqual(
      expect.arrayContaining([
        `refs/agentflow-snapshots/PROJ-1/R-1/capture-${first.value.id}`,
        `refs/agentflow-snapshots/PROJ-1/R-1/capture-${second.value.id}`,
      ]),
    );
  });
});
