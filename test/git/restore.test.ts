import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServerRecord } from '../../src/engine/schemas.js';
import { createGitRunner, type ExecFunction, type GitResult } from '../../src/git/git.js';
import {
  executeGitEffect,
  GitEffectError,
  pinSnapshot,
  pinStartSnapshot,
  type GitEffect,
} from '../../src/git/restore.js';
import { createRepo, type Repo } from '../../src/git/repo.js';
import { diffSnapshots, takeSnapshot, type Snapshot } from '../../src/git/snapshot.js';
import { exec, type ExecOptions } from '../../src/run/exec.js';
import { createJournal } from '../../src/store/journal.js';
import { loadRecord } from '../../src/store/record.js';
import { createTempGitRepo, type TempGitRepo } from '../support/git-repo.js';

const CLOCK = { now: () => '2026-11-24T10:00:00.000Z' };
const RUN_ID = 'R-1';
const TICKET = 'FAKE-1';
const REPO_ID = 'repo-a';
const REF = 'refs/agentflow/FAKE-1/R-1';
const MISSING_TREE = 'f'.repeat(40);

const homes: string[] = [];

/** The value of a successful result; fails the test with git's message otherwise. */
function okValue<T>(result: GitResult<T>): T {
  if (!result.ok) throw new Error(`Expected success, got ${result.code}: ${result.message}`);
  return result.value;
}

function openRepo(temp: TempGitRepo, execFunction?: ExecFunction): Repo {
  const git = createGitRunner({ environment: temp.environment, exec: execFunction });
  return createRepo(temp.root, git);
}

/** Fails every git call whose argv names `subcommand`, and runs every other call for real. */
function failingExec(subcommand: string): ExecFunction {
  return (argv, options: ExecOptions) => {
    if (argv.includes(subcommand)) {
      return Promise.resolve({ timedOut: false, exitCode: 128, stdout: '', stderr: 'simulated' });
    }
    return exec(argv, options);
  };
}

/**
 * Runs `race` once, just before the first `for-each-ref` listing, and then answers that listing
 * as if the ref did not exist yet: the writer that lost the race sees an empty ref namespace.
 */
function raceOnFirstListing(race: () => Promise<void>): { execute: ExecFunction } {
  let raced = false;
  return {
    execute: async (argv, options: ExecOptions) => {
      if (!raced && argv.includes('for-each-ref')) {
        raced = true;
        await race();
        return { timedOut: false, exitCode: 0, stdout: '', stderr: '' };
      }
      return exec(argv, options);
    },
  };
}

function makeRecord(): ServerRecord {
  return {
    state: { stage: 'spec', waits: [], runs: {} },
    boot_id: 'boot-1',
    counters: { phase: {}, goal: {}, ticket: { patch_loops: 0, ask_human: 0 }, gate: {} },
    next_ids: {},
    pending: [],
    memlog_entries: 0,
    approved_versions: {},
    config_digest: 'a'.repeat(64),
    gate_records: [],
    pending_gates: [],
    run_reports: {},
    snapshots: {},
    overrides: {},
    review_bundles: {},
    handoffs: {},
  };
}

async function createHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'agentflow-restore-home-'));
  homes.push(home);
  return home;
}

/** What the real index and the worktree expose, read without running any git command. */
async function observeRealState(temp: TempGitRepo, files: readonly string[]) {
  const worktree: Record<string, string | null> = {};
  for (const file of files) {
    const path = join(temp.root, file);
    worktree[file] = existsSync(path) ? await readFile(path, 'utf8') : null;
  }
  return {
    indexBytes: await readFile(join(temp.root, '.git', 'index')),
    indexEntries: await temp.git(['ls-files', '-s']),
    stagedNames: await temp.git(['diff', '--cached', '--name-only']),
    worktree,
  };
}

interface RunScenario {
  temp: TempGitRepo;
  repo: Repo;
  start: Snapshot;
  end: Snapshot;
  delta: string[];
}

/**
 * A real repository in the state a Run starts from, then the edits a failed Run leaves behind:
 * a tracked change, a tracked deletion and an untracked addition. An unrelated staged file, an
 * ignored file and `.agentflow/` data sit beside them and must survive any restore.
 */
async function arrangeFailedRun(): Promise<RunScenario> {
  const temp = await createTempGitRepo();
  await temp.writeFile('.gitignore', 'ignored.log\n');
  await temp.writeFile('keep.txt', 'original keep\n');
  await temp.writeFile('doomed.txt', 'doomed original\n');
  await temp.git(['add', '.gitignore', 'keep.txt', 'doomed.txt']);
  await temp.git(['commit', '-m', 'Seed files']);

  await temp.writeFile('staged.txt', 'staged v1\n');
  await temp.git(['add', 'staged.txt']);
  await temp.writeFile('ignored.log', 'ignored data\n');
  await temp.writeFile('.agentflow/state.yml', 'pipeline data\n');

  const repo = openRepo(temp);
  const start = okValue(await takeSnapshot(repo, CLOCK));

  await temp.writeFile('keep.txt', 'run changed\n');
  await rm(join(temp.root, 'doomed.txt'));
  await temp.writeFile('run-new.txt', 'run added\n');

  const end = okValue(await takeSnapshot(repo, CLOCK));
  const delta = okValue(await diffSnapshots(repo, start.id, end.id));
  return { temp, repo, start, end, delta };
}

const UNRELATED_FILES = [
  'staged.txt',
  'ignored.log',
  '.agentflow/state.yml',
  'keep.txt',
  'doomed.txt',
  'run-new.txt',
];

describe('discard ref effect', () => {
  let scenario: RunScenario;

  beforeEach(async () => {
    scenario = await arrangeFailedRun();
  });

  afterEach(async () => {
    await scenario.temp.cleanup();
  });

  it('keeps the failed Run tree under its ref and leaves the index, worktree and ignored data untouched', async () => {
    const { temp, repo, end } = scenario;
    const before = await observeRealState(temp, UNRELATED_FILES);
    const headBefore = (await temp.git(['rev-parse', 'HEAD'])).trim();

    await executeGitEffect(repo, discardEffect(end.id));

    expect((await temp.git(['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    expect((await temp.git(['cat-file', '-t', REF])).trim()).toBe('commit');
    expect((await temp.git(['rev-parse', `${REF}^{tree}`])).trim()).toBe(end.id);
    expect(await temp.git(['show', `${REF}:keep.txt`])).toBe('run changed');
    expect(await observeRealState(temp, UNRELATED_FILES)).toEqual(before);
  });

  it('runs commit-tree with no signing override in its arguments', async () => {
    const { temp, end } = scenario;
    const calls: string[][] = [];
    const recording: ExecFunction = (argv, options) => {
      calls.push([...argv]);
      return exec(argv, options);
    };

    await executeGitEffect(openRepo(temp, recording), discardEffect(end.id));

    const commitTree = calls.find((argv) => argv.includes('commit-tree'));
    expect(commitTree).toBeDefined();
    expect(calls.flat().some((arg) => /gpg|sign/i.test(arg) || arg === '-S')).toBe(false);
  });

  it('does not read commit.gpgsign: git commit-tree signs only on an explicit -S, so the discard completes unsigned', async () => {
    const { temp, end } = scenario;
    const signingConfig = join(temp.root, '..', 'signing.gitconfig');
    await writeFile(
      signingConfig,
      '[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = agentflow-missing-signer\n',
    );
    const signed = createRepo(
      temp.root,
      createGitRunner({ environment: { ...temp.environment, GIT_CONFIG_GLOBAL: signingConfig } }),
    );

    await executeGitEffect(signed, discardEffect(end.id));

    expect((await temp.git(['rev-parse', `${REF}^{tree}`])).trim()).toBe(end.id);
    expect(await temp.git(['cat-file', '-p', REF])).not.toContain('gpgsig');
  });

  it('repeats as a no-op when the ref already holds the same tree, without moving the ref', async () => {
    const { temp, repo, end } = scenario;

    await executeGitEffect(repo, discardEffect(end.id));
    const firstTarget = (await temp.git(['rev-parse', REF])).trim();
    await executeGitEffect(repo, discardEffect(end.id));

    expect((await temp.git(['rev-parse', REF])).trim()).toBe(firstTarget);
  });

  it('accepts an existing ref whose commit has the same tree, comparing trees rather than ref SHAs', async () => {
    const { temp, repo, end } = scenario;
    const sameTreeCommit = (
      await temp.git(['commit-tree', end.id, '-m', 'written by another writer'])
    ).trim();
    await temp.git(['update-ref', REF, sameTreeCommit]);

    await executeGitEffect(repo, discardEffect(end.id));

    expect((await temp.git(['rev-parse', REF])).trim()).toBe(sameTreeCommit);
  });

  it('accepts a racing writer that created the ref with the same tree, and keeps its ref', async () => {
    const { temp, end } = scenario;
    const racer = raceOnFirstListing(async () => {
      await temp.git([
        'update-ref',
        REF,
        (await temp.git(['commit-tree', end.id, '-m', 'racer'])).trim(),
      ]);
    });
    const repo = openRepo(temp, racer.execute);

    await executeGitEffect(repo, discardEffect(end.id));

    expect((await temp.git(['rev-parse', `${REF}^{tree}`])).trim()).toBe(end.id);
  });

  it('refuses when a racing writer created the ref with a different tree, and keeps that ref', async () => {
    const { temp, start, end } = scenario;
    const racer = raceOnFirstListing(async () => {
      await temp.git([
        'update-ref',
        REF,
        (await temp.git(['commit-tree', start.id, '-m', 'racer'])).trim(),
      ]);
    });
    const repo = openRepo(temp, racer.execute);

    await expect(executeGitEffect(repo, discardEffect(end.id))).rejects.toMatchObject({
      code: 'E_GIT_FAILED',
    });
    expect((await temp.git(['rev-parse', `${REF}^{tree}`])).trim()).toBe(start.id);
  });

  it('refuses to overwrite a ref that holds different content and keeps the existing value', async () => {
    const { temp, repo, start, end } = scenario;
    await temp.git(['update-ref', REF, start.id]);

    const attempt = executeGitEffect(repo, discardEffect(end.id));

    await expect(attempt).rejects.toMatchObject({ name: 'GitEffectError', code: 'E_GIT_FAILED' });
    expect((await temp.git(['rev-parse', REF])).trim()).toBe(start.id);
  });

  it('refuses a tree id that names no tree object and creates no ref', async () => {
    const { temp, repo } = scenario;

    await expect(executeGitEffect(repo, discardEffect(MISSING_TREE))).rejects.toBeInstanceOf(
      GitEffectError,
    );
    await expect(temp.git(['rev-parse', '--verify', '--quiet', REF])).rejects.toThrow();
  });
});

describe('restore snapshot effect', () => {
  let scenario: RunScenario;

  beforeEach(async () => {
    scenario = await arrangeFailedRun();
  });

  afterEach(async () => {
    await scenario.temp.cleanup();
  });

  it('returns exactly the journaled Run paths to the start tree, restoring deletions and removing additions', async () => {
    const { temp, repo, start, delta } = scenario;
    expect(delta).toEqual(['doomed.txt', 'keep.txt', 'run-new.txt']);

    await executeGitEffect(repo, restoreEffect(start.id, delta));

    expect(await observeRealState(temp, ['keep.txt', 'doomed.txt', 'run-new.txt'])).toMatchObject({
      worktree: {
        'keep.txt': 'original keep\n',
        'doomed.txt': 'doomed original\n',
        'run-new.txt': null,
      },
    });
  });

  it('restores a file that was untracked at the start and that the Run deleted', async () => {
    const temp = await createTempGitRepo();
    try {
      await temp.writeFile('notes.txt', 'untracked at start\n');
      const repo = openRepo(temp);
      const start = okValue(await takeSnapshot(repo, CLOCK));
      await rm(join(temp.root, 'notes.txt'));
      const end = okValue(await takeSnapshot(repo, CLOCK));
      const delta = okValue(await diffSnapshots(repo, start.id, end.id));
      expect(delta).toEqual(['notes.txt']);

      await executeGitEffect(repo, restoreEffect(start.id, delta));

      expect(await observeRealState(temp, ['notes.txt'])).toMatchObject({
        worktree: { 'notes.txt': 'untracked at start\n' },
      });
      expect(await temp.git(['ls-files', 'notes.txt'])).toBe('');
    } finally {
      await temp.cleanup();
    }
  });

  it('keeps the real index byte-for-byte and leaves the unrelated staged file alone', async () => {
    const { temp, repo, start, delta } = scenario;
    await temp.writeFile('staged.txt', 'staged v2 in worktree\n');
    const before = await observeRealState(temp, UNRELATED_FILES);

    await executeGitEffect(repo, restoreEffect(start.id, delta));

    const after = await observeRealState(temp, UNRELATED_FILES);
    expect(after.indexBytes).toEqual(before.indexBytes);
    expect(after.indexEntries).toBe(before.indexEntries);
    expect(after.stagedNames).toBe(before.stagedNames);
    expect(after.worktree['staged.txt']).toBe('staged v2 in worktree\n');
  });

  it('refuses a journaled ignored path with E_GIT_FAILED and changes no file, not even the Run work', async () => {
    const { temp, repo, start, delta } = scenario;
    const before = await observeRealState(temp, UNRELATED_FILES);

    await expect(
      executeGitEffect(repo, restoreEffect(start.id, [...delta, 'ignored.log'])),
    ).rejects.toMatchObject({ name: 'GitEffectError', code: 'E_GIT_FAILED' });

    expect(await observeRealState(temp, UNRELATED_FILES)).toEqual(before);
  });

  it('refuses a journaled .agentflow path before touching any other file', async () => {
    const { temp, repo, start, delta } = scenario;
    const before = await observeRealState(temp, UNRELATED_FILES);

    await expect(
      executeGitEffect(repo, restoreEffect(start.id, [...delta, '.agentflow/state.yml'])),
    ).rejects.toMatchObject({ code: 'E_BAD_INPUT' });

    expect(await observeRealState(temp, UNRELATED_FILES)).toEqual(before);
  });

  it('is idempotent: a repeated restore leaves the same worktree and index', async () => {
    const { temp, repo, start, delta } = scenario;

    await executeGitEffect(repo, restoreEffect(start.id, delta));
    const once = await observeRealState(temp, UNRELATED_FILES);
    await executeGitEffect(repo, restoreEffect(start.id, delta));

    expect(await observeRealState(temp, UNRELATED_FILES)).toEqual(once);
  });

  it('fails before touching any file when the start tree is missing', async () => {
    const { temp, repo, delta } = scenario;
    const before = await observeRealState(temp, UNRELATED_FILES);

    await expect(executeGitEffect(repo, restoreEffect(MISSING_TREE, delta))).rejects.toBeInstanceOf(
      GitEffectError,
    );

    expect(await observeRealState(temp, UNRELATED_FILES)).toEqual(before);
  });

  it('surfaces a git failure as a GitEffectError so the journal keeps the effect pending', async () => {
    const { temp, start, delta } = scenario;
    const failing = openRepo(temp, failingExec('restore'));

    await expect(executeGitEffect(failing, restoreEffect(start.id, delta))).rejects.toMatchObject({
      name: 'GitEffectError',
      code: 'E_GIT_FAILED',
    });
  });
});

describe('crash and replay through the ordered journal', () => {
  let scenario: RunScenario;

  beforeEach(async () => {
    scenario = await arrangeFailedRun();
  });

  afterEach(async () => {
    await scenario.temp.cleanup();
    await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
  });

  it('replays the restore after a crash between the saved ref and the restore, with the Run tree still kept', async () => {
    const { temp, repo, start, end, delta } = scenario;
    const home = await createHome();
    const discard = { kind: 'discard_ref' as const, payload: discardEffect(end.id).payload };
    const restore = {
      kind: 'restore_snapshot' as const,
      payload: restoreEffect(start.id, delta).payload,
    };
    const crashing = createJournal({
      home,
      repoId: REPO_ID,
      makeKey: sequence(),
      execute: async (effect) => {
        if (effect.kind === 'restore_snapshot') throw new Error('crash before restore');
        await executeGitEffect(repo, effect);
      },
    });

    await expect(
      crashing.commitTransition(TICKET, makeRecord(), [discard, restore]),
    ).rejects.toThrow('crash before restore');
    expect(await loadRecord(home, REPO_ID, TICKET)).toMatchObject({
      ok: true,
      data: {
        pending: [
          { kind: 'discard_ref', done: true, payload: discard.payload },
          { kind: 'restore_snapshot', done: false, payload: restore.payload },
        ],
      },
    });

    const fresh = createJournal({
      home,
      repoId: REPO_ID,
      execute: (effect) => executeGitEffect(repo, effect),
    });
    await fresh.resumePending(TICKET);

    expect((await temp.git(['rev-parse', `${REF}^{tree}`])).trim()).toBe(end.id);
    expect(await observeRealState(temp, ['keep.txt', 'doomed.txt', 'run-new.txt'])).toMatchObject({
      worktree: { 'keep.txt': 'original keep\n', 'run-new.txt': null },
    });
  });

  it('keeps a restore row that names an ignored path pending, with no partial restore', async () => {
    const { repo, start, delta } = scenario;
    const home = await createHome();
    const journal = createJournal({
      home,
      repoId: REPO_ID,
      makeKey: sequence(),
      execute: (effect) => executeGitEffect(repo, effect),
    });

    await expect(
      journal.commitTransition(TICKET, makeRecord(), [
        {
          kind: 'restore_snapshot',
          payload: restoreEffect(start.id, [...delta, 'ignored.log']).payload,
        },
      ]),
    ).rejects.toMatchObject({ code: 'E_GIT_FAILED' });

    expect(await loadRecord(home, REPO_ID, TICKET)).toMatchObject({
      ok: true,
      data: { pending: [{ kind: 'restore_snapshot', done: false }] },
    });
  });

  it('re-runs the saved discard after a crash before its done mark, then completes the restore', async () => {
    const { temp, repo, start, end, delta } = scenario;
    const home = await createHome();
    const executed: string[] = [];
    const crashing = createJournal({
      home,
      repoId: REPO_ID,
      makeKey: sequence(),
      execute: async (effect) => {
        executed.push(effect.kind);
        await executeGitEffect(repo, effect);
        if (effect.kind === 'discard_ref') throw new Error('crash after ref saved');
      },
    });

    await expect(
      crashing.commitTransition(TICKET, makeRecord(), [
        { kind: 'discard_ref', payload: discardEffect(end.id).payload },
        { kind: 'restore_snapshot', payload: restoreEffect(start.id, delta).payload },
      ]),
    ).rejects.toThrow('crash after ref saved');

    const replayed: string[] = [];
    const fresh = createJournal({
      home,
      repoId: REPO_ID,
      execute: async (effect) => {
        replayed.push(effect.kind);
        await executeGitEffect(repo, effect);
      },
    });
    await fresh.resumePending(TICKET);

    expect(executed).toEqual(['discard_ref']);
    expect(replayed).toEqual(['discard_ref', 'restore_snapshot']);
    expect((await temp.git(['rev-parse', `${REF}^{tree}`])).trim()).toBe(end.id);
    expect(await observeRealState(temp, ['keep.txt', 'run-new.txt'])).toMatchObject({
      worktree: { 'keep.txt': 'original keep\n', 'run-new.txt': null },
    });
  });
});

describe('snapshot pin helper', () => {
  const PIN_REF = 'refs/agentflow-snapshots/FAKE-1/R-1/start';
  let scenario: RunScenario;

  beforeEach(async () => {
    scenario = await arrangeFailedRun();
  });

  afterEach(async () => {
    await scenario.temp.cleanup();
  });

  it('pins the start tree as a commit under its own namespace, beside the discard ref', async () => {
    const { temp, repo, start, end } = scenario;

    await executeGitEffect(repo, discardEffect(end.id));
    okValue(await pinStartSnapshot(repo, 'FAKE-1', RUN_ID, start.id));

    expect((await temp.git(['cat-file', '-t', PIN_REF])).trim()).toBe('commit');
    expect((await temp.git(['rev-parse', `${PIN_REF}^{tree}`])).trim()).toBe(start.id);
    expect((await temp.git(['rev-parse', `${REF}^{tree}`])).trim()).toBe(end.id);
  });

  it('pins the end tree with the same helper, and replays the same tree without moving the ref', async () => {
    const { temp, repo, end } = scenario;
    const endRef = 'refs/agentflow-snapshots/FAKE-1/R-1/end';

    okValue(await pinSnapshot(repo, 'FAKE-1', RUN_ID, 'end', end.id));
    const first = (await temp.git(['rev-parse', endRef])).trim();
    okValue(await pinSnapshot(repo, 'FAKE-1', RUN_ID, 'end', end.id));

    expect((await temp.git(['rev-parse', endRef])).trim()).toBe(first);
  });

  it('refuses to repin a start ref to a different tree', async () => {
    const { temp, repo, start, end } = scenario;
    okValue(await pinStartSnapshot(repo, 'FAKE-1', RUN_ID, start.id));

    const attempt = await pinStartSnapshot(repo, 'FAKE-1', RUN_ID, end.id);

    expect(attempt).toMatchObject({ ok: false, code: 'E_GIT_FAILED' });
    expect((await temp.git(['rev-parse', `${PIN_REF}^{tree}`])).trim()).toBe(start.id);
  });

  it('rejects an invalid Ticket key, Run id or tree before writing any ref', async () => {
    const { temp, repo, start } = scenario;

    expect(await pinStartSnapshot(repo, 'fake', RUN_ID, start.id)).toMatchObject({
      ok: false,
      code: 'E_BAD_INPUT',
    });
    expect(await pinStartSnapshot(repo, 'FAKE-1', '../escape', start.id)).toMatchObject({
      ok: false,
      code: 'E_BAD_INPUT',
    });
    expect(await pinStartSnapshot(repo, 'FAKE-1', RUN_ID, MISSING_TREE)).toMatchObject({
      ok: false,
      code: 'E_GIT_FAILED',
    });
    expect(await temp.git(['for-each-ref', 'refs/agentflow-snapshots'])).toBe('');
  });
});

function sequence(): () => string {
  let key = 0;
  return () => `E-${++key}`;
}

function discardEffect(tree: string): Extract<GitEffect, { kind: 'discard_ref' }> {
  return {
    kind: 'discard_ref',
    key: 'E-1',
    done: false,
    payload: { run_id: RUN_ID, tree, ref: REF },
  };
}

function restoreEffect(
  snapshot: string,
  paths: string[],
): Extract<GitEffect, { kind: 'restore_snapshot' }> {
  return {
    kind: 'restore_snapshot',
    key: 'E-2',
    done: false,
    payload: { run_id: RUN_ID, snapshot, paths },
  };
}
