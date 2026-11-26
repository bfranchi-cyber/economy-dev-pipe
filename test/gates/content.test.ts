import { describe, expect, it } from 'vitest';
import { gateContent, MAX_GATE_BODY_BYTES } from '../../src/gates/content.js';

const digest = async (value: string) => {
  const hash = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
};
const artifact = {
  path: '.agentflow/tickets/ABC/requirements.md',
  body: 'artifact body',
  bytes: Buffer.from('exact artifact bytes'),
};

const cases = [
  ['spec', {}],
  ['plan', { waves: [['G1', 'G2']], warnings: ['Goals G1 and G2 overlap.'] }],
  ['correct_course', { affected: ['AC-1'], ciEvidence: 'CI failed on test x.' }],
  [
    'escalation',
    {
      handoff: { reason: 'stuck', attempts: ['tried A', 'tried B'], ask: 'Need high tier' },
      targetModels: ['high-model'],
    },
  ],
  [
    'push',
    {
      traceSummary: 'All ACs covered.',
      verdict: 'pass',
      commits: ['abc123'],
      outsideGoalFiles: ['README.md'],
      head: 'deadbeef',
    },
  ],
  [
    'ask_human',
    {
      reason: 'loop_checkpoint',
      evidence: 'Failure repeated 3 times.',
      options: ['continue', 'stop'],
    },
  ],
  ['confirm_action', { action: 'stop_ticket', ticketKey: 'ABC-1' }],
] as const;

describe('gateContent', () => {
  it.each(cases)(
    'includes kind-specific decision content for %s and artifact evidence',
    async (kind, evidence) => {
      const content = await gateContent({ kind, artifact, evidence });
      expect(content).toContain(artifact.path);
      expect(content).toContain(await digest(artifact.bytes.toString()));
      expect(content).toContain(artifact.body);
    },
  );

  it('includes Waves and scheduler warnings for the plan Gate', async () => {
    const content = await gateContent({
      kind: 'plan',
      artifact,
      evidence: { waves: [['G1']], warnings: ['overlap warning'] },
    });
    expect(content).toContain('G1');
    expect(content).toContain('overlap warning');
  });

  it('truncates bodies above the documented limit with an explanatory note', async () => {
    const oversized = { ...artifact, body: 'x'.repeat(MAX_GATE_BODY_BYTES + 100) };
    const content = await gateContent({ kind: 'spec', artifact: oversized, evidence: {} });
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(MAX_GATE_BODY_BYTES + 512);
    expect(content).toMatch(/truncated|omitted/i);
  });
});
