import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isGitEffect } from '../../src/git/restore.js';
import { createTicketTools } from '../../src/tools/ticket.js';
import { commitRecord, loadRecord } from '../../src/store/record.js';
import type { ServerRecord } from '../../src/engine/schemas.js';
import {
  ACCEPTANCE_KEY,
  ACCEPTANCE_REPO_ID,
  createAcceptanceWorkspace,
  type AcceptanceWorkspace,
} from '../support/acceptance-workspace.js';
import { approveSpecAndPlan, expectOk, runOf } from '../support/acceptance-flow.js';
import { FakeTicketSource } from '../support/ticket-harness.js';

/**
 * Recovery of a failed Red Run (status 1) that wrote a file. The journal's compare-and-set can refuse the
 * plan; a retry on a changed tree must not be blocked by what the refused plan left behind. A crash after the
 * journal row is durable but before any effect must resume with the capture reachable, then the discard before
 * the restore. The two internal seams below only let a test interpose at those two points.
 */

const PLAN = {
  goals: [
    {
      id: 'G1',
      acs: ['AC-1'],
      depends_on: [],
      parallel_group: 'g1',
      files: ['src/math.mjs', 'test/math.test.mjs'],
      items: [
        {
          id: '1',
          description: 'add returns the sum',
          scenarios: [
            { id: 'S1.1.1', given: 'a', when: 'b', then: 'c', tag: 'new', assertion: 'add is 3' },
          ],
        },
      ],
      status: 'pending',
    },
  ],
};

const SPEC = {
  acs: [{ id: 'AC-1', given: 'a', when: 'b', then: 'c', source: ['description'] }],
  out_of_scope: [],
};

let workspace: AcceptanceWorkspace | undefined;

afterEach(async () => {
  await workspace?.cleanup();
  workspace = undefined;
});

/** Approves Spec and Plan, then the Red Run writes a file and reports a failed status 1. */
async function failedRedRun(ws: AcceptanceWorkspace): Promise<string> {
  const red = runOf(await approveSpecAndPlan(ws, SPEC, PLAN));
  await ws.repo.writeFile('test/attempt.txt', 'first attempt\n');
  expectOk(
    await ws.run.run_report({
      key: ACCEPTANCE_KEY,
      run_id: red.id,
      status: 1,
      reason: 'attempt failed',
    }),
  );
  return red.id;
}

async function recordOf(ws: AcceptanceWorkspace): Promise<ServerRecord> {
  const loaded = await loadRecord(ws.home, ACCEPTANCE_REPO_ID, ACCEPTANCE_KEY);
  if (!loaded.ok) throw new Error(loaded.error.message);
  return loaded.data;
}

async function refsUnder(ws: AcceptanceWorkspace, namespace: string): Promise<string[]> {
  const listed = await ws.repo.git(['for-each-ref', '--format=%(refname)', namespace]);
  return listed.split('\n').filter((line) => line.length > 0);
}

describe('recovery after a refused journal commit', () => {
  it('a refused plan leaves only a capture pin, and a retry on a changed tree recovers without a pin deadlock', async () => {
    let refuseOnce = true;
    workspace = await createAcceptanceWorkspace(undefined, {
      beforeJournal: async () => {
        if (!refuseOnce || workspace === undefined) return;
        refuseOnce = false;
        // Another writer changes the record between planning and the journal's compare-and-set.
        const loaded = await recordOf(workspace);
        await commitRecord(workspace.home, ACCEPTANCE_REPO_ID, ACCEPTANCE_KEY, {
          ...loaded,
          next_ids: { ...loaded.next_ids, concurrent: 1 },
        });
      },
    });
    const ws = workspace;
    const redId = await failedRedRun(ws);

    const refused = await ws.ticket.state_advance({ key: ACCEPTANCE_KEY, report_run_id: redId });
    expect(refused).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
    expect(await refsUnder(ws, 'refs/agentflow/')).toEqual([]);
    const capturesAfterRefusal = await refsUnder(ws, 'refs/agentflow-snapshots/');
    expect(capturesAfterRefusal.some((ref) => ref.includes('/capture-'))).toBe(true);

    // The tree changes; the retry captures the new tree under its own name and recovers.
    await ws.repo.writeFile('test/attempt.txt', 'second attempt\n');
    const retried = await ws.ticket.state_advance({ key: ACCEPTANCE_KEY, report_run_id: redId });
    expect(retried).toMatchObject({ ok: true, data: { state: { stage: 'implement:red' } } });
    expect((await refsUnder(ws, 'refs/agentflow/')).length).toBeGreaterThan(0);
    expect(existsSync(join(ws.repo.root, 'test', 'attempt.txt'))).toBe(false);
    const captures = await refsUnder(ws, 'refs/agentflow-snapshots/');
    expect(captures.filter((ref) => ref.includes('/capture-')).length).toBeGreaterThanOrEqual(2);
  }, 120_000);

  it('a crash after the journal row is durable and before any effect resumes with the capture first, then discard, then restore', async () => {
    let crashOnce = true;
    workspace = await createAcceptanceWorkspace(undefined, {
      executeEffect: async () => {
        if (!crashOnce) throw new Error('unexpected effect after resume');
        crashOnce = false;
        throw new Error('simulated crash before the effect ran');
      },
    });
    const ws = workspace;
    const redId = await failedRedRun(ws);

    const crashed = await ws.ticket.state_advance({ key: ACCEPTANCE_KEY, report_run_id: redId });
    expect(crashed).toMatchObject({ ok: false });
    const durable = await recordOf(ws);
    const pending = durable.pending.map((row) => ({ kind: row.kind, done: row.done === true }));
    expect(pending).toEqual([
      { kind: 'discard_ref', done: false },
      { kind: 'restore_snapshot', done: false },
    ]);
    const [discard] = durable.pending;
    const tree =
      discard !== undefined && isGitEffect(discard) && discard.kind === 'discard_ref'
        ? discard.payload.tree
        : undefined;
    expect(tree).toBeDefined();
    expect(await refsUnder(ws, 'refs/agentflow/')).toEqual([]);
    expect(await refsUnder(ws, 'refs/agentflow-snapshots/')).toContain(
      `refs/agentflow-snapshots/${ACCEPTANCE_KEY}/${redId}/capture-${tree}`,
    );
    expect(existsSync(join(ws.repo.root, 'test', 'attempt.txt'))).toBe(true);

    // A fresh server process over the same home and repository resumes the journal before anything else.
    const resumed = createTicketTools({
      home: ws.home,
      repoId: ACCEPTANCE_REPO_ID,
      bootId: 'boot-after-crash',
      workspaceRoot: ws.repo.root,
      source: new FakeTicketSource(),
      gitEnvironment: ws.repo.environment,
    });
    expect(await resumed.state_get({ key: ACCEPTANCE_KEY })).toMatchObject({ ok: true });
    const finished = await recordOf(ws);
    expect(finished.pending.every((row) => row.done === true)).toBe(true);
    expect(await refsUnder(ws, 'refs/agentflow/')).toEqual([
      `refs/agentflow/${ACCEPTANCE_KEY}/${redId}`,
    ]);
    expect(existsSync(join(ws.repo.root, 'test', 'attempt.txt'))).toBe(false);
  }, 120_000);
});
