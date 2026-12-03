import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import type { Effect, Run, ServerRecord, State } from '../../src/engine/schemas.js';
import { loadRecord } from '../../src/store/record.js';
import type { PendingGateView } from '../../src/tools/gate.js';
import { startSnapshotKey } from '../../src/tools/tool-support.js';
import { getRepoPaths } from '../../src/workspace/paths.js';
import {
  ACCEPTANCE_KEY,
  ACCEPTANCE_REPO_ID,
  createAcceptanceWorkspace,
  type AcceptanceOptions,
  type AcceptanceWorkspace,
} from '../support/acceptance-workspace.js';
import {
  advanceOn,
  approveSpecAndPlan,
  currentRun,
  expectOk,
  reportGoalPhase,
  runOf,
} from '../support/acceptance-flow.js';

/**
 * The B7 demos (FR-22 to FR-25) in a real temporary repository, with the real Vitest 5.1.0 runner, real git and
 * the real tool contracts. A Persona's own work (writing files, scripting a Reviewer's or Synthesizer's verdict)
 * is explicit fixture action; every status, commit, dispatch, verdict and transition is the server's. The demos
 * assert the Ticket record (State, reports, Review Bundles, Handoffs and Snapshot pins), the Ticket folder and
 * the Memlog, not only the directives the tools return.
 */

const KEY = ACCEPTANCE_KEY;

const SPEC = {
  acs: [
    {
      id: 'AC-1',
      given: 'two numbers',
      when: 'add is called with them',
      then: 'their sum is returned',
      source: ['description'],
    },
    {
      id: 'AC-2',
      given: 'a number',
      when: 'double is called with it',
      then: 'twice that number is returned',
      source: ['description'],
    },
  ],
  out_of_scope: [],
};
/** The one-Goal Plans cover AC-1 only, because the Plan validator refuses an AC that no Goal covers. */
const SPEC_ONE = { acs: [SPEC.acs[0]], out_of_scope: [] };

type GoalId = 'G1' | 'G2';

function goal(id: GoalId, ac: string, dependsOn: string[], files: string[]) {
  const number = id.slice(1);
  return {
    id,
    acs: [ac],
    depends_on: dependsOn,
    parallel_group: `group-${id.toLowerCase()}`,
    files,
    items: [
      {
        id: '1',
        description: `${id} behaves`,
        scenarios: [
          {
            id: `S${number}.1.1`,
            given: 'an input',
            when: 'the function runs',
            then: 'the result is right',
            tag: 'new',
            assertion: 'the result is right',
          },
        ],
      },
    ],
    status: 'pending',
  };
}

const ADD_GOAL = goal('G1', 'AC-1', [], ['src/add.mjs', 'test/add.test.mjs']);
const DOUBLE_GOAL = goal('G2', 'AC-2', ['G1'], ['src/double.mjs', 'test/double.test.mjs']);
/** Two Goals in two Waves: G2 depends on G1, so each Goal's Checks run only its own Scenario test. */
const TWO_GOAL_PLAN = { goals: [ADD_GOAL, DOUBLE_GOAL] };
const ONE_GOAL_PLAN = { goals: [ADD_GOAL] };

const ADD_STUB = 'export function add(a, b) {\n  return 0;\n}\n';
const ADD_SUM = 'export function add(a, b) {\n  return a + b;\n}\n';
const ADD_TEST = [
  "import { add } from '../src/add.mjs';",
  "it('S1.1.1 adds two numbers', () => {",
  '  expect(add(1, 2)).toBe(3);',
  '});',
  '',
].join('\n');
const DOUBLE_STUB = 'export function double(n) {\n  return 0;\n}\n';
const DOUBLE_TWICE = 'export function double(n) {\n  return n * 2;\n}\n';
const DOUBLE_TEST = [
  "import { double } from '../src/double.mjs';",
  "it('S2.1.1 doubles a number', () => {",
  '  expect(double(4)).toBe(8);',
  '});',
  '',
].join('\n');
/** The Persona's fix for the partial AC-2: the same Scenario now also covers a negative input. */
const DOUBLE_TEST_FIXED = [
  "import { double } from '../src/double.mjs';",
  "it('S2.1.1 doubles a number', () => {",
  '  expect(double(4)).toBe(8);',
  '  expect(double(-3)).toBe(-6);',
  '});',
  '',
].join('\n');

const WRITES = {
  G1: {
    red: { 'src/add.mjs': ADD_STUB, 'test/add.test.mjs': ADD_TEST },
    green: { 'src/add.mjs': ADD_SUM },
  },
  G2: {
    red: { 'src/double.mjs': DOUBLE_STUB, 'test/double.test.mjs': DOUBLE_TEST },
    green: { 'src/double.mjs': DOUBLE_TWICE },
  },
} as const;

/**
 * The Review Bundle budget that splits a Goal with two changed files into two bundles (FR-22): the whole Goal is
 * over it, and each file's bundle is under it.
 */
const SPLITTING_BUDGET = 250;

let workspace: AcceptanceWorkspace | undefined;

afterEach(async () => {
  await workspace?.cleanup();
  workspace = undefined;
});

async function startWorkspace(options: AcceptanceOptions = {}): Promise<AcceptanceWorkspace> {
  workspace = await createAcceptanceWorkspace(undefined, undefined, {
    profile: 'validate',
    ...options,
  });
  return workspace;
}

function ticketPath(ws: AcceptanceWorkspace, name: string): string {
  return join(ws.repo.root, '.agentflow', 'tickets', KEY, name);
}

async function recordOf(ws: AcceptanceWorkspace): Promise<ServerRecord> {
  const loaded = await loadRecord(ws.home, ACCEPTANCE_REPO_ID, KEY);
  if (!loaded.ok) throw new Error(loaded.error.message);
  return loaded.data;
}

/** The Memlog's messages, oldest first. Each entry is a YAML document, so the messages are parsed, not searched. */
async function memlogMessages(ws: AcceptanceWorkspace): Promise<string[]> {
  const text = await readFile(getRepoPaths(ws.home, ACCEPTANCE_REPO_ID, KEY).memlog, 'utf8');
  return text
    .split(/^---$/m)
    .filter((document) => document.trim().length > 0)
    .map((document) => (parse(document) as { message: string }).message);
}

/** The Runs a validate dispatch hands out, in dispatch order. */
async function dispatchedRuns(ws: AcceptanceWorkspace): Promise<Run[]> {
  const effect = expectOk(await ws.ticket.state_get({ key: KEY })) as Effect;
  if (effect.type !== 'run_personas') throw new Error(`Expected run_personas, got ${effect.type}.`);
  return [...effect.runs];
}

async function reportReview(
  ws: AcceptanceWorkspace,
  run: Run,
  entries: readonly {
    ac_id: string;
    verdict: 'met' | 'partial' | 'missing';
    evidence: string;
    gaps?: string[];
  }[],
): Promise<void> {
  expectOk(
    await ws.run.run_report({
      key: KEY,
      run_id: run.id,
      status: 0,
      summary: 'Review written.',
      result: { kind: 'reviewer', entries },
    }),
  );
}

const MET_AC1 = [
  {
    ac_id: 'AC-1',
    verdict: 'met' as const,
    evidence: 'src/add.mjs returns a + b; S1.1.1 asserts add(1, 2) is 3',
  },
];

/** A Goal's Green and Refactor from its Green Run; returns the State after the Refactor's Checks. */
async function greenAndRefactor(ws: AcceptanceWorkspace, goalId: GoalId): Promise<State> {
  const scenario = [`S${goalId.slice(1)}.1.1`];
  const green = await currentRun(ws);
  expect(green).toMatchObject({ stage: 'implement:green', persona: 'implementer' });
  await reportGoalPhase(ws, green.id, 'green', goalId, scenario, WRITES[goalId].green);
  await advanceOn(ws, green.id);
  const refactor = await currentRun(ws);
  expect(refactor).toMatchObject({ stage: 'implement:refactor', persona: 'refactorer' });
  await reportGoalPhase(ws, refactor.id, 'refactor', goalId, []);
  return advanceOn(ws, refactor.id);
}

/** A Goal's Red, its triage, then its Green and Refactor. Returns the State the Goal left the Stage in. */
async function completeGoal(ws: AcceptanceWorkspace, goalId: GoalId, red: Run): Promise<State> {
  await reportGoalPhase(ws, red.id, 'red', goalId, [`S${goalId.slice(1)}.1.1`], WRITES[goalId].red);
  await advanceOn(ws, red.id);
  return greenAndRefactor(ws, goalId);
}

describe('validate demo (a): a partial Goal returns to Green, is fixed and re-validates to push', () => {
  it('dispatches two Reviewers, returns the failed Goal to Green, and passes the fixed re-validation', async () => {
    const ws = await startWorkspace();
    const red1 = runOf(await approveSpecAndPlan(ws, SPEC, TWO_GOAL_PLAN));
    const afterG1 = await completeGoal(ws, 'G1', red1);
    expect(afterG1).toMatchObject({ stage: 'implement:red', cursor: { goal: 'G2', wave: 2 } });
    const red2 = await currentRun(ws);
    const afterG2 = await completeGoal(ws, 'G2', red2);
    expect(afterG2).toMatchObject({ stage: 'validate' });

    // First arrival at validate: one Review Bundle per Goal, one Reviewer Run per bundle.
    const reviewers = await dispatchedRuns(ws);
    expect(reviewers).toHaveLength(2);
    let record = await recordOf(ws);
    const byGoal = Object.fromEntries(
      reviewers.map((run) => [record.review_bundles[run.id]?.goal, run]),
    );
    const reviewerG1 = byGoal.G1;
    const reviewerG2 = byGoal.G2;
    if (reviewerG1 === undefined || reviewerG2 === undefined) {
      throw new Error('Each Goal must have its own Reviewer Run.');
    }
    // Each Reviewer receives only its own bundle, which names its AC and not the other Goal's.
    const bundleG2 = JSON.stringify(
      expectOk(await ws.run.bundle_get({ key: KEY, run_id: reviewerG2.id })),
    );
    expect(bundleG2).toContain('AC-2');
    expect(bundleG2).not.toContain('src/add.mjs');
    await expect(readFile(ticketPath(ws, 'review-bundle-1.md'), 'utf8')).resolves.toContain('AC-1');
    await expect(readFile(ticketPath(ws, 'review-bundle-2.md'), 'utf8')).resolves.toContain('AC-2');

    // The G2 Reviewer reports first (reverse of dispatch order): partial, with a named gap.
    await reportReview(ws, reviewerG2, [
      {
        ac_id: 'AC-2',
        verdict: 'partial',
        evidence: 'src/double.mjs returns n * 2; S2.1.1 asserts double(4) is 8',
        gaps: ['double(-3) is not shown to hold: S2.1.1 checks a positive number only'],
      },
    ]);
    await reportReview(ws, reviewerG1, MET_AC1);

    // Both Reviewers reported: the Synthesizer is dispatched once, over the stored results.
    const synthesizer = await currentRun(ws);
    expect(synthesizer).toMatchObject({ persona: 'synthesizer', stage: 'validate' });
    expectOk(
      await ws.run.run_report({
        key: KEY,
        run_id: synthesizer.id,
        status: 0,
        summary: 'Verdict written.',
        result: {
          kind: 'synthesizer',
          entries: [
            { goal_id: 'G1', verdict: 'pass', gaps: [] },
            {
              goal_id: 'G2',
              verdict: 'fail',
              gaps: ['AC-2: double(-3) is not shown to hold; S2.1.1 checks a positive number only'],
            },
          ],
        },
      }),
    );

    // The partial verdict returns G2 to Green with its named gap; verdict.yml and the Memlog record it.
    record = await recordOf(ws);
    expect(record.state).toMatchObject({
      stage: 'implement:green',
      cursor: { goal: 'G2', phase: 'green' },
    });
    expect(record.review_bundles).toEqual({});
    await expect(readFile(ticketPath(ws, 'verdict.yml'), 'utf8')).resolves.toContain(
      'double(-3) is not shown to hold',
    );
    expect(await memlogMessages(ws)).toContainEqual(
      expect.stringMatching(
        /^Validate returned G2 to Green; gaps: .*double\(-3\) is not shown to hold/,
      ),
    );

    // The fix extends S2.1.1 to a negative input; G2 passes Green, Refactor and Trace again, then re-validates.
    const fixed = await currentRun(ws);
    await reportGoalPhase(ws, fixed.id, 'green', 'G2', ['S2.1.1'], {
      'test/double.test.mjs': DOUBLE_TEST_FIXED,
    });
    await advanceOn(ws, fixed.id);
    const refactor = await currentRun(ws);
    await reportGoalPhase(ws, refactor.id, 'refactor', 'G2', []);
    expect(await advanceOn(ws, refactor.id)).toMatchObject({ stage: 'validate' });

    const second = await dispatchedRuns(ws);
    expect(second).toHaveLength(2);
    const reviewersAgain = await recordOf(ws);
    const secondG1 = second.find((run) => reviewersAgain.review_bundles[run.id]?.goal === 'G1');
    const secondG2 = second.find((run) => reviewersAgain.review_bundles[run.id]?.goal === 'G2');
    if (secondG1 === undefined || secondG2 === undefined)
      throw new Error('Re-validate must dispatch both Goals.');
    await reportReview(ws, secondG2, [
      {
        ac_id: 'AC-2',
        verdict: 'met',
        evidence: 'test/double.test.mjs asserts double(4) is 8 and double(-3) is -6',
      },
    ]);
    await reportReview(ws, secondG1, MET_AC1);
    const synthesizerAgain = await currentRun(ws);
    expectOk(
      await ws.run.run_report({
        key: KEY,
        run_id: synthesizerAgain.id,
        status: 0,
        summary: 'Verdict written.',
        result: {
          kind: 'synthesizer',
          entries: [
            { goal_id: 'G1', verdict: 'pass', gaps: [] },
            { goal_id: 'G2', verdict: 'pass', gaps: [] },
          ],
        },
      }),
    );

    // The clean verdict records the validated HEAD and reaches the push Gate.
    const head = (await ws.repo.git(['rev-parse', 'HEAD'])).trim();
    expect(expectOk(await ws.ticket.state_get({ key: KEY }))).toMatchObject({
      type: 'open_gate',
      kind: 'push',
    });
    record = await recordOf(ws);
    expect(record.state.validated_head).toBe(head);
    await expect(readFile(ticketPath(ws, 'verdict.yml'), 'utf8')).resolves.toContain(
      'verdict: pass',
    );
    expect(await memlogMessages(ws)).toContainEqual(
      `Validate passed every Goal; HEAD ${head} is validated.`,
    );
  }, 240_000);
});

describe('escalation demo (b): a stuck Run hands off, is escalated on the chosen model, and resolves', () => {
  it('opens the escalation Gate from its Handoff, issues the escalation Run on the chosen model, and reaches checks', async () => {
    const ws = await startWorkspace();
    const red = runOf(await approveSpecAndPlan(ws, SPEC_ONE, ONE_GOAL_PLAN));
    await reportGoalPhase(ws, red.id, 'red', 'G1', ['S1.1.1'], WRITES.G1.red);
    expect(await advanceOn(ws, red.id)).toMatchObject({ stage: 'implement:green' });

    // The stuck Green Run stores a schema-valid Handoff before it reports status 2.
    const green = await currentRun(ws);
    const handoff = expectOk(
      await ws.handoff.handoff_create({
        key: KEY,
        run_id: green.id,
        reason: 'stuck',
        attempts: ['green: add returns 0 after one edit'],
        ask: 'Which sum rule does add need?',
        constraints: ['keep the add signature'],
      }),
    ).handoff;
    expect(handoff).toMatchObject({
      id: 'H-1',
      run_id: green.id,
      goal: 'G1',
      phase: 'green',
      model: 'model-cheap-test',
    });
    expectOk(
      await ws.run.run_report({
        key: KEY,
        run_id: green.id,
        status: 2,
        summary: 'Stuck on the sum rule.',
      }),
    );
    expect(await advanceOn(ws, green.id)).toMatchObject({ stage: 'escalation' });

    // The escalation Gate names the Handoff and offers the models, the high Tier's first pre-selected.
    const gate = expectOk(await ws.ticket.gate_request({ key: KEY })) as PendingGateView;
    expect(gate).toMatchObject({ kind: 'escalation', pending: true });
    expect(gate.content).toContain('Which sum rule does add need?');
    expect(gate.content).toContain('model-high-test');
    expect(gate.content).toContain('model-cheap-test');

    // Approving with the cheap model issues the escalation Run on that model, not the pre-selected one.
    expectOk(
      await ws.ticket.gate_confirm({
        key: KEY,
        gate_id: gate.id,
        decision: 'approve',
        model: 'model-cheap-test',
      }),
    );
    const escalation = await currentRun(ws);
    expect(escalation).toMatchObject({
      stage: 'escalation_run',
      persona: 'escalation',
      model: 'model-cheap-test',
    });
    expect((await recordOf(ws)).state.runs).toHaveProperty(escalation.id);

    // The escalation Run resolves the Goal, commits its change and reports resolved.
    await ws.repo.writeFile('src/add.mjs', ADD_SUM);
    expectOk(
      await ws.ticket.commit_prepare({
        key: KEY,
        run_id: escalation.id,
        goal_id: 'G1',
        phase: 'green',
        summary: 'Escalation: add returns the sum',
      }),
    );
    expectOk(
      await ws.run.run_report({
        key: KEY,
        run_id: escalation.id,
        status: 0,
        summary: 'Resolved.',
        result: {
          kind: 'escalation',
          entry: {
            status: 'resolved',
            summary: 'add now returns the sum',
            files_changed: ['src/add.mjs'],
          },
        },
      }),
    );

    // The resolved result reaches Checks for the same Goal Phase, with the escalation logged.
    const record = await recordOf(ws);
    expect(record.state).toMatchObject({ stage: 'checks', cursor: { goal: 'G1', phase: 'green' } });
    expect(record.run_reports[escalation.id]).toMatchObject({ status: 0 });
    expect(await memlogMessages(ws)).toContainEqual(
      expect.stringContaining(
        `Escalation Run ${escalation.id} (Persona escalation, model model-cheap-test, reason stuck) reported resolved`,
      ),
    );
    // The next directive follows Checks: the Green Goal moves on to its Refactor.
    expect(await currentRun(ws)).toMatchObject({
      stage: 'implement:refactor',
      persona: 'refactorer',
    });
  }, 240_000);
});

/** Dispatches the validate Reviewers for the one-Goal Plan and returns them: the Goal's bundle split in two. */
async function splitValidate(ws: AcceptanceWorkspace): Promise<Run[]> {
  const red = runOf(await approveSpecAndPlan(ws, SPEC_ONE, ONE_GOAL_PLAN));
  const afterG1 = await completeGoal(ws, 'G1', red);
  expect(afterG1).toMatchObject({ stage: 'validate' });
  const reviewers = await dispatchedRuns(ws);
  expect(reviewers).toHaveLength(2);
  return reviewers;
}

describe('validate retries (c): a failing bundle is retried alone and checkpoints at checkpoint.n', () => {
  it('retries the failed bundle alone once the round is idle, then opens loop_checkpoint', async () => {
    const ws = await startWorkspace({ reviewBundleTokens: SPLITTING_BUDGET });
    const [failing, sibling] = await splitValidate(ws);
    if (failing === undefined || sibling === undefined)
      throw new Error('Expected two Reviewer Runs.');

    expectOk(
      await ws.run.run_report({
        key: KEY,
        run_id: failing.id,
        status: 1,
        summary: 'Reviewer failed its bundle.',
      }),
    );
    // The sibling is still active: the directive serves it, and the failed bundle waits for the round.
    expect(await currentRun(ws)).toMatchObject({ id: sibling.id, persona: 'reviewer' });
    expect((await recordOf(ws)).state.runs).not.toHaveProperty(failing.id);
    await reportReview(ws, sibling, MET_AC1);

    // The round is idle: the same bundle is retried alone, with a fresh Run id, and the old Run is gone.
    let retry = await currentRun(ws);
    expect(retry.id).not.toBe(failing.id);
    let record = await recordOf(ws);
    expect(record.review_bundles).not.toHaveProperty(failing.id);
    expect(record.review_bundles[retry.id]).toMatchObject({ goal: 'G1', attempts: 1 });
    expect(record.state.runs).not.toHaveProperty(failing.id);
    expect(record.snapshots).toHaveProperty(startSnapshotKey(retry.id));

    // Repeated status 1 on the same bundle reaches checkpoint.n (3); the next directive asks the human.
    expectOk(
      await ws.run.run_report({ key: KEY, run_id: retry.id, status: 1, summary: 'Failed again.' }),
    );
    retry = await currentRun(ws);
    expectOk(
      await ws.run.run_report({ key: KEY, run_id: retry.id, status: 1, summary: 'Failed again.' }),
    );
    expect(expectOk(await ws.ticket.state_get({ key: KEY }))).toMatchObject({
      type: 'open_gate',
      kind: 'ask_human',
      reason: 'loop_checkpoint',
    });
    record = await recordOf(ws);
    expect(record.state).toMatchObject({ stage: 'ask_human', ask_reason: 'loop_checkpoint' });
    expect(await memlogMessages(ws)).toContainEqual(
      'Validate asked the human after its Runs failed the checkpoint limit.',
    );
  }, 240_000);
});

describe('validate checkpoint-continue (d): a human continue re-dispatches the still-missing bundle', () => {
  it('re-dispatches only the bundle with no result on the next state_get after continue', async () => {
    const ws = await startWorkspace({ reviewBundleTokens: SPLITTING_BUDGET });
    const [failing, sibling] = await splitValidate(ws);
    if (failing === undefined || sibling === undefined)
      throw new Error('Expected two Reviewer Runs.');
    expectOk(
      await ws.run.run_report({ key: KEY, run_id: failing.id, status: 1, summary: 'Failed.' }),
    );
    await reportReview(ws, sibling, MET_AC1);
    let retry = await currentRun(ws);
    for (let attempt = 2; attempt <= 3; attempt += 1) {
      expectOk(
        await ws.run.run_report({ key: KEY, run_id: retry.id, status: 1, summary: 'Failed.' }),
      );
      if (attempt < 3) retry = await currentRun(ws);
    }
    // The third failure reaches checkpoint.n: the next directive opens the loop_checkpoint Ask Human Gate.
    expect(expectOk(await ws.ticket.state_get({ key: KEY }))).toMatchObject({
      type: 'open_gate',
      kind: 'ask_human',
      reason: 'loop_checkpoint',
    });
    const gate = expectOk(
      await ws.ticket.gate_request({ key: KEY, reason: 'loop_checkpoint' }),
    ) as PendingGateView;
    expect(gate).toMatchObject({ kind: 'ask_human', pending: true });

    // The human answers continue: the next state_get re-dispatches the missing bundle, not the finished one.
    expectOk(await ws.ticket.gate_confirm({ key: KEY, gate_id: gate.id, decision: 'continue' }));
    const redispatched = await currentRun(ws);
    expect(redispatched).toMatchObject({ persona: 'reviewer', stage: 'validate' });
    expect(redispatched.id).not.toBe(retry.id);
    const record = await recordOf(ws);
    expect(record.review_bundles[redispatched.id]).toMatchObject({ goal: 'G1' });
    expect(record.review_bundles[redispatched.id]?.attempts ?? 0).toBe(0);
    expect(record.run_reports[sibling.id]).toMatchObject({ status: 0 });
    expect(Object.keys(record.review_bundles)).toContain(sibling.id);

    // The re-dispatched Reviewer reports, and the Synthesizer is then dispatched over the stored results.
    await reportReview(ws, redispatched, MET_AC1);
    expect(await currentRun(ws)).toMatchObject({ persona: 'synthesizer', stage: 'validate' });
  }, 240_000);
});
