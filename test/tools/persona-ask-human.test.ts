import { afterEach, describe, expect, it } from 'vitest';
import { createPersonaAskHumanTool } from '../../src/tools/persona-ask-human.js';
import {
  RUN_KEY,
  createRunHarness,
  disposeRunHarnesses,
  recordOf,
  runToolOptions,
  seedGreenRun,
  type RunHarness,
} from '../support/run-fixtures.js';

afterEach(disposeRunHarnesses);

const REQUEST = {
  key: RUN_KEY,
  run_id: 'R-1',
  reason: 'ticket_ambiguous',
  evidence: 'The ticket names two conflicting owners for the export.',
} as const;

async function askerFor(harness: RunHarness) {
  return createPersonaAskHumanTool(runToolOptions(harness));
}

describe('ask_human Persona tool', () => {
  it('stores the Run outcome and raises Ask Human through the engine', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    const ask = await askerFor(harness);

    const result = await ask({ ...REQUEST });

    expect(result).toMatchObject({
      ok: true,
      data: { report: { run_id: 'R-1', status: 1, reason: 'ticket_ambiguous' } },
    });
    const record = await recordOf(harness, RUN_KEY);
    expect(record.state).toMatchObject({
      stage: 'ask_human',
      previous_stage: 'implement:green',
      waits: ['ask_human'],
    });
    expect(record.state.runs).toEqual({});
    expect(record.run_reports['R-1']).toMatchObject({
      status: 1,
      persona: 'implementer',
      reason: 'ticket_ambiguous',
      summary: REQUEST.evidence,
    });
    expect(record.state.stage).not.toBe('escalation');
  });

  it('replays an identical request without raising Ask Human a second time', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    const ask = await askerFor(harness);

    const first = await ask({ ...REQUEST });
    const replay = await ask({ ...REQUEST });

    expect(replay).toEqual(first);
    expect((await recordOf(harness, RUN_KEY)).state.counters?.ticket.ask_human).toBe(1);
  });

  it('refuses a conflicting repeat and changes nothing', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    const ask = await askerFor(harness);
    await ask({ ...REQUEST });
    const before = await recordOf(harness, RUN_KEY);

    const conflicting = await ask({
      ...REQUEST,
      evidence: 'A different account of the same ticket.',
    });

    expect(conflicting).toMatchObject({ ok: false, error: { code: 'E_INVALID_TRANSITION' } });
    expect(await recordOf(harness, RUN_KEY)).toEqual(before);
  });

  it('refuses engine-only reasons a Persona may not raise, and writes nothing', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    const ask = await askerFor(harness);
    const before = await recordOf(harness, RUN_KEY);

    const engineReason = await ask({ ...REQUEST, reason: 'loop_checkpoint' });
    const serverReason = await ask({ ...REQUEST, reason: 'unattributed_change' });

    expect(engineReason).toMatchObject({ ok: false, error: { code: 'E_BAD_INPUT' } });
    expect(serverReason).toMatchObject({ ok: false, error: { code: 'E_BAD_INPUT' } });
    expect(await recordOf(harness, RUN_KEY)).toEqual(before);
  });

  it('refuses a Run that is not active for this Ticket', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    const ask = await askerFor(harness);

    const result = await ask({ ...REQUEST, run_id: 'R-unknown' });

    expect(result).toMatchObject({ ok: false, error: { code: 'E_STALE_RUN' } });
    expect((await recordOf(harness, RUN_KEY)).state.stage).toBe('implement:green');
  });

  it('refuses a call without a Run id as Persona-only', async () => {
    const harness = await createRunHarness();
    await seedGreenRun(harness);
    const ask = await askerFor(harness);

    const result = await ask({
      key: REQUEST.key,
      reason: REQUEST.reason,
      evidence: REQUEST.evidence,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'E_NOT_AUTHORIZED' } });
  });
});
