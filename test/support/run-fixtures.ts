import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GitResult } from '../../src/git/git.js';
import { createGitRunner } from '../../src/git/git.js';
import { createRepo, type Repo } from '../../src/git/repo.js';
import { takeSnapshot, type Snapshot } from '../../src/git/snapshot.js';
import { renderPlan } from '../../src/engine/docs.js';
import type { Plan, Run, ServerRecord, State } from '../../src/engine/schemas.js';
import { isMissingFile } from '../../src/store/fs-error.js';
import { commitRecord, loadRecord } from '../../src/store/record.js';
import { initialRecord } from '../../src/tools/tool-support.js';
import { getRepoPaths } from '../../src/workspace/paths.js';
import { writeDocument } from '../../src/workspace/documents.js';
import { createTempGitRepo, type TempGitRepo } from './git-repo.js';

export const RUN_REPO_ID = 'repo-run';
export const RUN_BOOT_ID = 'boot-run';
export const RUN_KEY = 'PROJ-1';
export const RUN_NOW = '2026-12-01T10:00:00.000Z';

const TEMPLATE_DIR = fileURLToPath(new URL('../../template/agentflow', import.meta.url));

/**
 * Copies the shipped persona template into `<root>/.agentflow`, filling the model placeholders the
 * installer fills. Tests load the real shipped roster rather than a second copy in test code.
 */
export async function installPersonas(root: string): Promise<void> {
  const target = join(root, '.agentflow');
  await cp(TEMPLATE_DIR, target, { recursive: true });
  const personasFile = join(target, 'personas.yml');
  const template = await readFile(personasFile, 'utf8');
  await writeFile(
    personasFile,
    template.replace('<medium-model-id>', 'medium-model').replace('<high-model-id>', 'high-model'),
    'utf8',
  );
}

export interface RunHarness {
  readonly repo: TempGitRepo;
  readonly gitRepo: Repo;
  readonly home: string;
  readonly root: string;
}

const openHarnesses: RunHarness[] = [];

/** A real temporary Git repository with the shipped personas, and a temporary home for records. */
export async function createRunHarness(): Promise<RunHarness> {
  const repo = await createTempGitRepo();
  const home = await mkdtemp(join(tmpdir(), 'agentflow-run-home-'));
  await installPersonas(repo.root);
  // Work happens on the Feature Branch start_ticket would create; main is protected by default.
  await repo.git(['switch', '-c', 'agentflow/PROJ-1']);
  const harness: RunHarness = {
    repo,
    gitRepo: createRepo(repo.root, createGitRunner({ environment: repo.environment })),
    home,
    root: repo.root,
  };
  openHarnesses.push(harness);
  return harness;
}

/** Removes every repository and home a test opened. Call from afterEach. */
export async function disposeRunHarnesses(): Promise<void> {
  for (const { repo, home } of openHarnesses.splice(0)) {
    await repo.cleanup();
    await rm(home, { recursive: true, force: true });
  }
}

/** The options every tool factory in these tests shares. */
export function runToolOptions(harness: RunHarness) {
  return {
    home: harness.home,
    repoId: RUN_REPO_ID,
    bootId: RUN_BOOT_ID,
    workspaceRoot: harness.root,
    repo: harness.gitRepo,
    now: () => RUN_NOW,
  };
}

/** Throws the git failure message, or returns the value. */
export function unwrap<T>(result: GitResult<T>): T {
  if (!result.ok) throw new Error(result.message);
  return result.value;
}

export function runOf(run: Pick<Run, 'id' | 'stage' | 'persona'> & { boot_id?: string }): Run {
  return { boot_id: RUN_BOOT_ID, ...run };
}

export type RunCursor = NonNullable<State['cursor']>;

export const GOAL_CURSOR: RunCursor = {
  wave: 1,
  goal: 'G1',
  phase: 'green',
  goals: { G1: 'in_progress' },
};

export interface RecordSeed {
  stage: State['stage'];
  runs: readonly Run[];
  cursor?: RunCursor;
  snapshots?: Record<string, Snapshot>;
  runReports?: ServerRecord['run_reports'];
}

/** The Ticket record a Persona tool test starts from: the given Stage, Runs and cursor, stored and validated. */
export async function seedRecord(
  harness: RunHarness,
  key: string,
  seed: RecordSeed,
): Promise<ServerRecord> {
  const record: ServerRecord = {
    ...initialRecord(RUN_BOOT_ID),
    state: {
      stage: seed.stage,
      runs: Object.fromEntries(seed.runs.map((run) => [run.id, run])),
      waits: [],
      ...(seed.cursor === undefined ? {} : { cursor: seed.cursor }),
    },
    snapshots: seed.snapshots ?? {},
    run_reports: seed.runReports ?? {},
  };
  return persist(harness, key, record);
}

/** Stores a record through the record store, which validates it. */
export async function persist(
  harness: RunHarness,
  key: string,
  record: ServerRecord,
): Promise<ServerRecord> {
  const saved = await commitRecord(harness.home, RUN_REPO_ID, key, record);
  if (!saved.ok) throw new Error(saved.error.message);
  return saved.data;
}

export async function recordOf(harness: RunHarness, key: string): Promise<ServerRecord> {
  const loaded = await loadRecord(harness.home, RUN_REPO_ID, key);
  if (!loaded.ok) throw new Error(loaded.error.message);
  return loaded.data;
}

/** Takes the Run's start Snapshot of the working tree now, as `start_ticket` would at issue. */
export async function startSnapshotFor(
  harness: RunHarness,
  runId: string,
): Promise<Record<string, Snapshot>> {
  const start = unwrap(await takeSnapshot(harness.gitRepo, { now: () => RUN_NOW }));
  return { [`${runId}:start`]: start };
}

/** The Ticket's Tool-Call Log, or an empty string while no call has been logged on it. */
export async function toolCallLog(harness: RunHarness, key: string): Promise<string> {
  try {
    return await readFile(getRepoPaths(harness.home, RUN_REPO_ID, key).toolCalls, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return '';
    throw error;
  }
}

export async function writePlan(harness: RunHarness, key: string, plan: Plan): Promise<void> {
  await writeDocument(harness.root, key, 'plan.md', renderPlan(plan), {});
}

/** A seeded Green Run for Goal G1 whose start Snapshot is taken from the current working tree. */
export async function seedGreenRun(
  harness: RunHarness,
  runId = 'R-1',
  persona = 'implementer',
): Promise<void> {
  await seedRecord(harness, RUN_KEY, {
    stage: 'implement:green',
    runs: [runOf({ id: runId, stage: 'implement:green', persona })],
    cursor: GOAL_CURSOR,
    snapshots: await startSnapshotFor(harness, runId),
  });
}
