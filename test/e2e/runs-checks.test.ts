import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerRecord } from '../../src/engine/schemas.js';
import { loadRecord } from '../../src/store/record.js';
import {
  ACCEPTANCE_KEY,
  ACCEPTANCE_REPO_ID,
  createAcceptanceWorkspace,
  type AcceptanceWorkspace,
} from '../support/acceptance-workspace.js';
import { expectOk, GREEN_STUB, reachRedReport, runOf } from '../support/acceptance-flow.js';

/**
 * One Goal taken through the whole B6 path in a real temporary repository with the real Vitest 5.1.0
 * runner, real git and the real tool contracts. The Persona's own work is explicit fixture actions, but
 * every status, commit and transition is the server's.
 */

let workspace: AcceptanceWorkspace | undefined;

afterEach(async () => {
  await workspace?.cleanup();
  workspace = undefined;
});

async function recordOf(home: string): Promise<ServerRecord> {
  const loaded = await loadRecord(home, ACCEPTANCE_REPO_ID, ACCEPTANCE_KEY);
  if (!loaded.ok) throw new Error(loaded.error.message);
  return loaded.data;
}

describe('one Goal through Red, triage, Green, Checks, Refactor, Checks and Trace', () => {
  it('reaches the B7 validate boundary with stored reports, attributed commits and a clean trace', async () => {
    workspace = await createAcceptanceWorkspace();
    const ws = workspace;
    const key = ACCEPTANCE_KEY;

    // Red has committed its failing Scenario and reported status 0; the server now runs its triage.
    const redRunId = await reachRedReport(ws);

    // Triage and Green: the server classifies the expected assertion, then the implementer makes it pass.
    const greenAdvance = expectOk(await ws.ticket.state_advance({ key, report_run_id: redRunId }));
    expect(greenAdvance.state).toMatchObject({ stage: 'implement:green' });
    const green = runOf(expectOk(await ws.ticket.state_get({ key })));
    expect(green).toMatchObject({ stage: 'implement:green', persona: 'implementer' });
    await ws.repo.writeFile('src/math.mjs', GREEN_STUB);
    expectOk(
      await ws.ticket.commit_prepare({
        key,
        run_id: green.id,
        goal_id: 'G1',
        phase: 'green',
        summary: 'Green: add returns the sum',
      }),
    );
    expectOk(
      await ws.run.run_report({
        key,
        run_id: green.id,
        status: 0,
        summary: 'Green written.',
        result: {
          kind: 'green',
          goal: 'G1',
          scenario_ids: ['S1.1.1'],
          changed_paths: ['src/math.mjs'],
        },
      }),
    );

    // Checks and Refactor: the server runs the configured Checks, then the refactorer changes nothing.
    const refactorAdvance = expectOk(
      await ws.ticket.state_advance({ key, report_run_id: green.id }),
    );
    expect(refactorAdvance.state).toMatchObject({ stage: 'implement:refactor' });
    const refactor = runOf(expectOk(await ws.ticket.state_get({ key })));
    expect(refactor).toMatchObject({ stage: 'implement:refactor', persona: 'refactorer' });
    expectOk(
      await ws.ticket.commit_prepare({
        key,
        run_id: refactor.id,
        goal_id: 'G1',
        phase: 'refactor',
        summary: 'Refactor: no change',
      }),
    );
    expectOk(
      await ws.run.run_report({
        key,
        run_id: refactor.id,
        status: 0,
        summary: 'Nothing to refactor.',
        result: { kind: 'refactor', goal: 'G1', scenario_ids: [], changed_paths: [] },
      }),
    );

    // Trace: the last Goal's Checks pass, the full Trace is clean, and the chain reaches validate (B7).
    const traced = expectOk(await ws.ticket.state_advance({ key, report_run_id: refactor.id }));
    expect(traced.state).toMatchObject({ stage: 'validate' });
    // Validate dispatches its one Review Bundle to one Reviewer Run (FR-22); the Goal is a single bundle.
    expect(runOf(expectOk(await ws.ticket.state_get({ key })))).toMatchObject({
      stage: 'validate',
      persona: 'reviewer',
    });

    const record = await recordOf(ws.home);
    expect(record.state.stage).toBe('validate');
    const persistedRuns = [redRunId, green.id, refactor.id];
    for (const runId of persistedRuns) {
      expect(record.run_reports[runId]).toMatchObject({ status: 0 });
    }
    // Each successful Run's commit holds exactly its end Snapshot, so a later edit would be caught.
    for (const runId of [redRunId, green.id]) {
      expect(record.run_reports[runId]?.commit?.tree).toBe(record.snapshots[`${runId}:end`]?.id);
    }
    // The Refactor changed nothing, so it is attributed to HEAD, which holds its end Snapshot.
    expect(record.run_reports[refactor.id]?.commit?.tree).toBe(
      record.snapshots[`${refactor.id}:end`]?.id,
    );
    const trace = await readFile(
      join(ws.repo.root, '.agentflow', 'tickets', key, 'trace.yml'),
      'utf8',
    );
    expect(trace).toContain('blocking: false');
    expect(await ws.repo.git(['status', '--porcelain', '--', '.', ':(exclude).agentflow'])).toBe(
      '',
    );
  }, 120_000);
});
