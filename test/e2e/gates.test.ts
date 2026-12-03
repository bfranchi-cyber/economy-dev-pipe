import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Spec } from '../../src/engine/schemas.js';
import { createDocTools } from '../../src/tools/doc.js';
import { createGateTools } from '../../src/tools/gate.js';
import { FAKE_TICKET_KEY } from '../../src/tools/fake-ticket.js';
import { createStateTools } from '../../src/tools/state.js';
import { commitRecord, loadRecord } from '../../src/store/record.js';
import { ticketWorkspacePaths } from '../../src/workspace/paths.js';
import { installPersonas } from '../support/run-fixtures.js';

const REPO = 'repo-a';
const KEY = FAKE_TICKET_KEY;
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const SPEC: Spec = {
  acs: [
    {
      id: 'AC-1',
      given: 'a user',
      when: 'opens the page',
      then: 'sees a dashboard',
      source: ['description'],
    },
  ],
  out_of_scope: [],
};

/** The Expected demo: a Spec is scaffolded, approved through a Gate, edited on disk, and the edit is caught. */
describe('Expected demo: an edited Spec is caught by the hash check', () => {
  it('scaffolds a Spec, approves it through the elicitation Gate, then reports artifact_changed after an on-disk edit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentflow-gates-demo-'));
    roots.push(root);
    await installPersonas(root);
    const home = join(root, 'home');
    const bootId = 'boot-a';
    const now = () => '2026-11-19T12:00:00.000Z';
    let gateIds = 0;
    const state = createStateTools({
      home,
      repoId: REPO,
      bootId,
      workspaceRoot: root,
      ids: () => 'R-1',
      now,
    });
    const docs = createDocTools({ home, repoId: REPO, bootId, workspaceRoot: root, now });
    const gates = createGateTools({
      home,
      repoId: REPO,
      bootId,
      workspaceRoot: root,
      capabilities: { elicitation: { form: {} } },
      elicit: async () => ({ action: 'accept', content: { decision: 'approve' } }),
      now,
      ids: () => `ID-${++gateIds}`,
    });

    const issued = await state.state_get({ key: KEY });
    if (!issued.ok || issued.data.type !== 'run_persona') throw new Error('Expected a spec Run');
    const { run } = issued.data;

    const scaffolded = await docs.doc_scaffold({
      key: KEY,
      run_id: run.id,
      kind: 'spec',
      value: SPEC,
    });
    expect(scaffolded).toMatchObject({
      ok: true,
      data: { path: ticketWorkspacePaths(root, KEY).document('requirements.md') },
    });

    // The Persona's run_report tool stores the report; the test stores that same report directly.
    const stored = await loadRecord(home, REPO, KEY);
    if (!stored.ok) throw new Error(stored.error.message);
    const reported = await commitRecord(home, REPO, KEY, {
      ...stored.data,
      run_reports: {
        ...stored.data.run_reports,
        [run.id]: { run_id: run.id, stage: 'spec', persona: 'intake', status: 0 },
      },
    });
    if (!reported.ok) throw new Error(reported.error.message);

    expect(await state.state_advance({ key: KEY, report_run_id: run.id })).toMatchObject({
      ok: true,
      data: { state: { stage: 'spec' } },
    });
    expect(await state.state_get({ key: KEY })).toMatchObject({
      ok: true,
      data: { type: 'open_gate', kind: 'spec' },
    });

    const approved = await gates.gate_request({ key: KEY });
    const afterApproval = await loadRecord(home, REPO, KEY);
    expect(approved).toMatchObject({
      ok: true,
      data: { state: { stage: 'plan' }, gate_record: { id: 'GR-1', decision: 'approve' } },
    });
    expect(afterApproval).toMatchObject({
      ok: true,
      data: {
        gate_records: [{ id: 'GR-1', decision: 'approve' }],
        approved_versions: { spec: expect.stringMatching(/^[a-f0-9]{64}$/) },
      },
    });

    await writeFile(
      ticketWorkspacePaths(root, KEY).document('requirements.md'),
      '# Edited Spec\n',
      'utf8',
    );

    expect(await state.state_get({ key: KEY })).toMatchObject({
      ok: true,
      data: { type: 'open_gate', kind: 'ask_human', reason: 'artifact_changed' },
    });
    expect(await loadRecord(home, REPO, KEY)).toMatchObject({
      ok: true,
      data: { state: { stage: 'ask_human', reopen_stage: 'spec', waits: ['ask_human'] } },
    });
  }, 30_000);
});
