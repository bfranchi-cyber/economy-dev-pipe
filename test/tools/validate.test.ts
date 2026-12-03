import { readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { renderSpec } from '../../src/engine/docs.js';
import type { Plan, ServerRecord, Stage } from '../../src/engine/schemas.js';
import { takeSnapshot } from '../../src/git/snapshot.js';
import { createRunTools } from '../../src/tools/run.js';
import { createStateTools } from '../../src/tools/state.js';
import {
  BASELINE_SNAPSHOT,
  LAST_END_SNAPSHOT,
  loadSettings,
} from '../../src/tools/tool-support.js';
import { getRepoPaths } from '../../src/workspace/paths.js';
import { writeDocument } from '../../src/workspace/documents.js';
import {
  RUN_KEY,
  RUN_NOW,
  RUN_REPO_ID,
  createRunHarness,
  disposeRunHarnesses,
  persist,
  recordOf,
  runToolOptions,
  seedRecord,
  unwrap,
  writePlan,
  type RunHarness,
} from '../support/run-fixtures.js';

afterEach(disposeRunHarnesses);

const SPEC = {
  acs: ['AC-1', 'AC-2'].map((id) => ({
    id,
    given: 'a reader',
    when: 'the feature runs',
    then: 'it answers',
    source: ['description' as const],
  })),
  out_of_scope: [],
};

/** Two Goals, each with one Scenario, one AC and one changed file of its own. */
function goal(id: 'G1' | 'G2', ac: string, file: string): Plan['goals'][number] {
  const n = id.slice(1);
  return {
    id,
    acs: [ac],
    depends_on: [],
    parallel_group: 'main',
    files: [file],
    items: [
      {
        id: '1',
        description: `Answer for ${id}`,
        scenarios: [
          {
            id: `S${n}.1.1`,
            tag: 'new',
            given: 'a reader',
            when: 'the feature runs',
            then: 'it answers',
            assertion: 'the answer is 42',
          },
        ],
      },
    ],
    status: 'in_progress',
  };
}

const PLAN: Plan = {
  goals: [goal('G1', 'AC-1', 'src/a.ts'), goal('G2', 'AC-2', 'src/b.ts')],
};

/** The Trace rows for the Plan, as trace.yml stores them: every Scenario covered, so the Trace is clean. */
const TRACE_ROWS = [
  { ac: 'AC-1', goal: 'G1', item: '1', scenario_id: 'S1.1.1', status: 'covered', titles: [] },
  { ac: 'AC-2', goal: 'G2', item: '1', scenario_id: 'S2.1.1', status: 'covered', titles: [] },
];

const ticketFile = (root: string, name: string) =>
  join(root, '.agentflow', 'tickets', RUN_KEY, name);

/** The tools under test, sharing one deterministic id sequence the way the server's boot does. */
function toolsFor(harness: RunHarness) {
  let next = 0;
  const options = { ...runToolOptions(harness), ids: () => `R-${++next}` };
  return { state: createStateTools(options), run: createRunTools(options) };
}

function dataOf<T>(envelope: { ok: boolean; data?: unknown; error?: { code: string } }): T {
  if (!envelope.ok) throw new Error(`expected ok, got ${envelope.error?.code ?? 'unknown'}`);
  return envelope.data as T;
}

/**
 * A Ticket at Stage `validate`: the Spec and Plan written, a clean Trace, and the two Goals' changes made
 * after the baseline. The last end Snapshot is taken after the changes, so no change is unattributed.
 */
async function atValidate(harness: RunHarness, extraFiles: readonly string[] = []): Promise<void> {
  await writeDocument(harness.root, RUN_KEY, 'requirements.md', renderSpec(SPEC));
  await writePlan(harness, RUN_KEY, PLAN);
  await writeDocument(
    harness.root,
    RUN_KEY,
    'trace.yml',
    stringify({ blocking: false, goals: [], gaps: [], rows: TRACE_ROWS }),
  );
  const baseline = unwrap(await takeSnapshot(harness.gitRepo, { now: () => RUN_NOW }));
  await mkdir(join(harness.root, 'src'), { recursive: true });
  await writeFile(join(harness.root, 'src', 'a.ts'), 'export const a = 42;\n', 'utf8');
  await writeFile(join(harness.root, 'src', 'b.ts'), 'export const b = 42;\n', 'utf8');
  for (const path of extraFiles) await writeFile(join(harness.root, path), 'export {};\n', 'utf8');
  const lastEnd = unwrap(await takeSnapshot(harness.gitRepo, { now: () => RUN_NOW }));
  await seedRecord(harness, RUN_KEY, {
    stage: 'validate',
    runs: [],
    cursor: {
      wave: 1,
      goal: 'G2',
      phase: 'green',
      goals: { G1: 'checked', G2: 'checked' },
    },
    snapshots: { [BASELINE_SNAPSHOT]: baseline, [LAST_END_SNAPSHOT]: lastEnd },
  });
}

const METT = [{ ac_id: 'AC-1', verdict: 'met', evidence: 'src/a.ts returns 42' }] as const;
const MET2 = [{ ac_id: 'AC-2', verdict: 'met', evidence: 'src/b.ts returns 42' }] as const;

/** Dispatches the two Reviewers and returns their Run ids in dispatch order. */
async function dispatchedReviewers(tools: ReturnType<typeof toolsFor>): Promise<[string, string]> {
  const directive = dataOf<{ type: string; runs: { id: string }[] }>(
    await tools.state.state_get({ key: RUN_KEY }),
  );
  expect(directive.type).toBe('run_personas');
  const [first, second] = directive.runs.map((run) => run.id);
  if (first === undefined || second === undefined) {
    throw new Error('Expected exactly two dispatched Reviewer Runs.');
  }
  return [first, second];
}

describe('validate dispatch (FR-22)', () => {
  it('dispatches one Reviewer Run per Review Bundle on first arrival at validate', async () => {
    const harness = await createRunHarness();
    await atValidate(harness);
    const tools = toolsFor(harness);

    const directive = dataOf<{ type: string; runs: { persona: string; stage: Stage }[] }>(
      await tools.state.state_get({ key: RUN_KEY }),
    );

    expect(directive).toMatchObject({ type: 'run_personas' });
    expect(directive.runs).toHaveLength(2);
    expect(directive.runs.every((run) => run.persona === 'reviewer')).toBe(true);
    expect(directive.runs.every((run) => run.stage === 'validate')).toBe(true);
    const record = await recordOf(harness, RUN_KEY);
    expect(Object.keys(record.review_bundles).sort()).toEqual(['R-1', 'R-2']);
    expect(record.review_bundles['R-1']).toMatchObject({ goal: 'G1', path: 'review-bundle-1.md' });
    await expect(stat(ticketFile(harness.root, 'review-bundle-2.md'))).resolves.toBeDefined();
  });

  it('gives each Reviewer Run only its own bundle through bundle_get', async () => {
    const harness = await createRunHarness();
    await atValidate(harness);
    const tools = toolsFor(harness);
    const [first, second] = await dispatchedReviewers(tools);

    const firstBundle = dataOf<{ text: string }>(
      await tools.run.bundle_get({ key: RUN_KEY, run_id: first }),
    );
    const secondBundle = dataOf<{ text: string }>(
      await tools.run.bundle_get({ key: RUN_KEY, run_id: second }),
    );

    expect(firstBundle.text).toContain('Goal G1');
    expect(firstBundle.text).not.toContain('Goal G2');
    expect(secondBundle.text).toContain('Goal G2');
    expect(secondBundle.text).not.toContain('Goal G1');
  });

  it('files unassigned changed paths in the Memlog and still dispatches', async () => {
    const harness = await createRunHarness();
    await atValidate(harness, ['src/unclaimed.ts']);
    const tools = toolsFor(harness);

    const runs = await dispatchedReviewers(tools);

    expect(runs).toHaveLength(2);
    const memlog = await readFile(getRepoPaths(harness.home, RUN_REPO_ID, RUN_KEY).memlog, 'utf8');
    expect(memlog).toContain('src/unclaimed.ts');
  });
});

describe('validate reports (FR-22, FR-23)', () => {
  it('stores a Reviewer result and removes only that Run from State', async () => {
    const harness = await createRunHarness();
    await atValidate(harness);
    const tools = toolsFor(harness);
    const [first, second] = await dispatchedReviewers(tools);

    const reported = await tools.run.run_report({
      key: RUN_KEY,
      run_id: second,
      status: 0,
      result: { kind: 'reviewer', entries: [...MET2] },
    });

    expect(reported).toMatchObject({ ok: true });
    const record = await recordOf(harness, RUN_KEY);
    expect(Object.keys(record.state.runs)).toEqual([first]);
    expect(record.run_reports[second]).toMatchObject({ stage: 'validate', persona: 'reviewer' });
  });

  it('refuses a Reviewer report whose result kind is not reviewer', async () => {
    const harness = await createRunHarness();
    await atValidate(harness);
    const tools = toolsFor(harness);
    const [first] = await dispatchedReviewers(tools);

    const refused = await tools.run.run_report({
      key: RUN_KEY,
      run_id: first,
      status: 0,
      result: { kind: 'synthesizer', entries: [{ goal_id: 'G1', verdict: 'pass', gaps: [] }] },
    });

    expect(refused).toMatchObject({ ok: false, error: { code: 'E_BAD_INPUT' } });
    expect(Object.keys((await recordOf(harness, RUN_KEY)).state.runs)).toHaveLength(2);
  });

  it('dispatches the Synthesizer after the Reviewers report in reverse order', async () => {
    const harness = await createRunHarness();
    await atValidate(harness);
    const tools = toolsFor(harness);
    const [first, second] = await dispatchedReviewers(tools);

    await tools.run.run_report({
      key: RUN_KEY,
      run_id: second,
      status: 0,
      result: { kind: 'reviewer', entries: [...MET2] },
    });
    await tools.run.run_report({
      key: RUN_KEY,
      run_id: first,
      status: 0,
      result: { kind: 'reviewer', entries: [...METT] },
    });
    const directive = dataOf<{ type: string; run: { id: string; persona: string } }>(
      await tools.state.state_get({ key: RUN_KEY }),
    );

    expect(directive).toMatchObject({ type: 'run_persona', run: { persona: 'synthesizer' } });
    const bundle = dataOf<{ text: string }>(
      await tools.run.bundle_get({ key: RUN_KEY, run_id: directive.run.id }),
    );
    expect(bundle.text).toContain(`### Goal G1 (run ${first})`);
    expect(bundle.text).toContain(`### Goal G2 (run ${second})`);
  });

  it('a clean verdict records the validated HEAD and moves to the push Gate', async () => {
    const harness = await createRunHarness();
    await atValidate(harness);
    const tools = toolsFor(harness);
    const [first, second] = await dispatchedReviewers(tools);
    await tools.run.run_report({
      key: RUN_KEY,
      run_id: first,
      status: 0,
      result: { kind: 'reviewer', entries: [...METT] },
    });
    await tools.run.run_report({
      key: RUN_KEY,
      run_id: second,
      status: 0,
      result: { kind: 'reviewer', entries: [...MET2] },
    });
    const synthesizer = dataOf<{ run: { id: string } }>(
      await tools.state.state_get({ key: RUN_KEY }),
    ).run.id;

    const verdict = await tools.run.run_report({
      key: RUN_KEY,
      run_id: synthesizer,
      status: 0,
      result: {
        kind: 'synthesizer',
        entries: [
          { goal_id: 'G1', verdict: 'pass', gaps: [] },
          { goal_id: 'G2', verdict: 'pass', gaps: [] },
        ],
      },
    });

    expect(verdict).toMatchObject({ ok: true });
    const record = await recordOf(harness, RUN_KEY);
    expect(record.state.stage).toBe('push');
    expect(record.state.validated_head).toBe(unwrap(await harness.gitRepo.headSha()));
    expect(record.review_bundles).toEqual({});
    const directive = dataOf<{ type: string; kind: string }>(
      await tools.state.state_get({ key: RUN_KEY }),
    );
    expect(directive).toMatchObject({ type: 'open_gate', kind: 'push' });
    await expect(stat(ticketFile(harness.root, 'verdict.yml'))).resolves.toBeDefined();
  });

  it('a failing verdict returns the named Goal to green, its gaps in the Memlog, and a re-validate starts fresh', async () => {
    const harness = await createRunHarness();
    await atValidate(harness);
    const tools = toolsFor(harness);
    const [first, second] = await dispatchedReviewers(tools);
    await tools.run.run_report({
      key: RUN_KEY,
      run_id: first,
      status: 0,
      result: { kind: 'reviewer', entries: [...METT] },
    });
    await tools.run.run_report({
      key: RUN_KEY,
      run_id: second,
      status: 0,
      result: {
        kind: 'reviewer',
        entries: [
          {
            ac_id: 'AC-2',
            verdict: 'partial',
            evidence: 'src/b.ts has no answer yet',
            gaps: ['AC-2 answer is missing'],
          },
        ],
      },
    });
    const synthesizer = dataOf<{ run: { id: string } }>(
      await tools.state.state_get({ key: RUN_KEY }),
    ).run.id;

    await tools.run.run_report({
      key: RUN_KEY,
      run_id: synthesizer,
      status: 0,
      result: {
        kind: 'synthesizer',
        entries: [
          { goal_id: 'G1', verdict: 'pass', gaps: [] },
          { goal_id: 'G2', verdict: 'fail', gaps: ['AC-2 answer is missing'] },
        ],
      },
    });

    const record = await recordOf(harness, RUN_KEY);
    expect(record.state.stage).toBe('implement:green');
    expect(record.state.cursor?.goal).toBe('G2');
    expect(record.state.validated_head).toBeUndefined();
    expect(record.review_bundles).toEqual({});
    const memlog = await readFile(getRepoPaths(harness.home, RUN_REPO_ID, RUN_KEY).memlog, 'utf8');
    expect(memlog).toContain('G2');
    expect(memlog).toContain('AC-2 answer is missing');
    await expect(stat(ticketFile(harness.root, 'verdict.yml'))).resolves.toBeDefined();
  });
});

/** Reports both Reviewers clean, then returns the Synthesizer's Run id the Ticket is now waiting on. */
async function reviewedBoth(
  tools: ReturnType<typeof toolsFor>,
  first: string,
  second: string,
): Promise<string> {
  await tools.run.run_report({
    key: RUN_KEY,
    run_id: second,
    status: 0,
    result: { kind: 'reviewer', entries: [...MET2] },
  });
  await tools.run.run_report({
    key: RUN_KEY,
    run_id: first,
    status: 0,
    result: { kind: 'reviewer', entries: [...METT] },
  });
  return dataOf<{ run: { id: string } }>(await tools.state.state_get({ key: RUN_KEY })).run.id;
}

describe('validate retries and checkpoints (FR-22, FR-23)', () => {
  it('refuses Status Code 2 from a Reviewer and stores nothing', async () => {
    const harness = await createRunHarness();
    await atValidate(harness);
    const tools = toolsFor(harness);
    const [first, second] = await dispatchedReviewers(tools);

    const refused = await tools.run.run_report({
      key: RUN_KEY,
      run_id: first,
      status: 2,
      summary: 'cannot review',
    });

    expect(refused).toMatchObject({ ok: false, error: { code: 'E_BAD_INPUT' } });
    const record = await recordOf(harness, RUN_KEY);
    expect(record.run_reports[first]).toBeUndefined();
    expect(Object.keys(record.state.runs).sort()).toEqual([first, second].sort());
  });

  it('re-dispatches only the failed bundle with a fresh Run id after a status 1 report', async () => {
    const harness = await createRunHarness();
    await atValidate(harness);
    const tools = toolsFor(harness);
    const [first, second] = await dispatchedReviewers(tools);

    await tools.run.run_report({
      key: RUN_KEY,
      run_id: first,
      status: 1,
      summary: 'could not read it',
    });
    await tools.run.run_report({
      key: RUN_KEY,
      run_id: second,
      status: 0,
      result: { kind: 'reviewer', entries: [...MET2] },
    });
    const directive = dataOf<{ type: string; run: { id: string; persona: string } }>(
      await tools.state.state_get({ key: RUN_KEY }),
    );

    expect(directive).toMatchObject({ type: 'run_persona', run: { persona: 'reviewer' } });
    const retried = directive.run.id;
    expect([first, second]).not.toContain(retried);
    const record = await recordOf(harness, RUN_KEY);
    expect(Object.keys(record.state.runs)).toEqual([retried]);
    expect(record.review_bundles[retried]).toMatchObject({
      goal: 'G1',
      path: 'review-bundle-1.md',
      attempts: 1,
    });
    expect(record.review_bundles[first]).toBeUndefined();
    expect(record.review_bundles[second]).toMatchObject({ goal: 'G2' });
    expect(record.run_reports[first]).toMatchObject({ status: 1 });
  });

  it('opens Ask Human loop_checkpoint after checkpoint.n failed Reviewer reports on one bundle', async () => {
    const harness = await createRunHarness();
    await atValidate(harness);
    const tools = toolsFor(harness);
    const [first, second] = await dispatchedReviewers(tools);
    const limit = (await loadSettings(harness.root)).checkpoint.n;
    await tools.run.run_report({
      key: RUN_KEY,
      run_id: second,
      status: 0,
      result: { kind: 'reviewer', entries: [...MET2] },
    });

    let active = first;
    for (let failure = 1; failure <= limit; failure += 1) {
      await tools.run.run_report({ key: RUN_KEY, run_id: active, status: 1 });
      const directive = dataOf<{
        type: string;
        kind?: string;
        reason?: string;
        run?: { id: string; persona: string };
      }>(await tools.state.state_get({ key: RUN_KEY }));
      if (failure < limit) {
        expect(directive).toMatchObject({ type: 'run_persona', run: { persona: 'reviewer' } });
        active = directive.run?.id ?? '';
      } else {
        expect(directive).toMatchObject({
          type: 'open_gate',
          kind: 'ask_human',
          reason: 'loop_checkpoint',
        });
      }
    }
  });

  it('re-dispatches the Synthesizer over the same stored results after a status 1 report', async () => {
    const harness = await createRunHarness();
    await atValidate(harness);
    const tools = toolsFor(harness);
    const [first, second] = await dispatchedReviewers(tools);
    const synthesizer = await reviewedBoth(tools, first, second);
    await tools.run.run_report({
      key: RUN_KEY,
      run_id: synthesizer,
      status: 1,
      summary: 'could not finish',
    });

    const directive = dataOf<{ type: string; run: { id: string; persona: string } }>(
      await tools.state.state_get({ key: RUN_KEY }),
    );

    expect(directive).toMatchObject({ type: 'run_persona', run: { persona: 'synthesizer' } });
    expect(directive.run.id).not.toBe(synthesizer);
    const record = await recordOf(harness, RUN_KEY);
    expect(Object.keys(record.review_bundles).sort()).toEqual([first, second].sort());
    expect(record.run_reports[synthesizer]).toMatchObject({ status: 1 });
  });

  it('refuses a stale state_advance against a Reviewer or Synthesizer Run that already concluded', async () => {
    const harness = await createRunHarness();
    await atValidate(harness);
    const tools = toolsFor(harness);
    const [first, second] = await dispatchedReviewers(tools);
    await tools.run.run_report({
      key: RUN_KEY,
      run_id: first,
      status: 0,
      result: { kind: 'reviewer', entries: [...METT] },
    });

    const staleReviewer = await tools.state.state_advance({ key: RUN_KEY, report_run_id: first });
    expect(staleReviewer).toMatchObject({ ok: false, error: { code: 'E_STALE_RUN' } });

    await tools.run.run_report({
      key: RUN_KEY,
      run_id: second,
      status: 0,
      result: { kind: 'reviewer', entries: [...MET2] },
    });
    const synthesizer = dataOf<{ run: { id: string } }>(
      await tools.state.state_get({ key: RUN_KEY }),
    ).run.id;
    await tools.run.run_report({
      key: RUN_KEY,
      run_id: synthesizer,
      status: 0,
      result: {
        kind: 'synthesizer',
        entries: [
          { goal_id: 'G1', verdict: 'pass', gaps: [] },
          { goal_id: 'G2', verdict: 'pass', gaps: [] },
        ],
      },
    });

    const staleSynthesizer = await tools.state.state_advance({
      key: RUN_KEY,
      report_run_id: synthesizer,
    });
    expect(staleSynthesizer).toMatchObject({ ok: false, error: { code: 'E_STALE_RUN' } });
    expect((await recordOf(harness, RUN_KEY)).state.stage).toBe('push');
  });
});

/** The record for a Ticket that re-enters validate after a return to Green, to check the dispatch is fresh. */
async function reenterValidate(harness: RunHarness): Promise<ServerRecord> {
  const record = await recordOf(harness, RUN_KEY);
  return persist(harness, RUN_KEY, {
    ...record,
    state: { ...record.state, stage: 'validate', runs: {} },
  });
}

describe('validate re-entry', () => {
  it('dispatches fresh Reviewer Runs when validate is reached again', async () => {
    const harness = await createRunHarness();
    await atValidate(harness);
    const tools = toolsFor(harness);
    await dispatchedReviewers(tools);
    await reenterValidate(harness);
    await persist(harness, RUN_KEY, {
      ...(await recordOf(harness, RUN_KEY)),
      review_bundles: {},
    });

    const runs = await dispatchedReviewers(tools);

    expect(runs).toHaveLength(2);
    expect(Object.keys((await recordOf(harness, RUN_KEY)).review_bundles).sort()).toEqual(
      runs.sort(),
    );
    // Two real-git dispatches sit at the 15s default on a loaded machine; the timeout is raised, the assertions are not.
  }, 60_000);
});
