import { describe, expect, it } from 'vitest';
import { buildGateRecord } from '../../src/gates/gate-record.js';
import type { ChannelResponse } from '../../src/gates/channel.js';

const digest = async (value: string) => {
  const hash = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
};
const response: ChannelResponse = {
  channel: 'elicitation',
  channel_ref: 'elicitation-42',
  decision: 'approve',
};

describe('buildGateRecord', () => {
  it('creates a Gate Record using human-channel evidence, id source, and exact digests', async () => {
    const record = await buildGateRecord({
      kind: 'spec',
      response,
      timestamp: '2026-11-19T12:00:00Z',
      shown: 'shown spec',
      subject: 'raw spec',
      nextId: () => 7,
    });

    expect(record).toMatchObject({
      id: 'GR-7',
      kind: 'spec',
      decision: 'approve',
      channel: 'elicitation',
      channel_ref: 'elicitation-42',
      timestamp: '2026-11-19T12:00:00Z',
      shown_digest: await digest('shown spec'),
      subject_digest: await digest('raw spec'),
    });
  });

  it('rejects an input with no channel response evidence', async () => {
    await expect(
      buildGateRecord({
        kind: 'spec',
        response: { decision: 'approve' } as ChannelResponse,
        timestamp: '2026-11-19T12:00:00Z',
        shown: 'shown',
        subject: 'subject',
        nextId: () => 1,
      }),
    ).rejects.toThrow(/channel/i);
  });

  it('rejects decisions that are not allowed for this Gate kind', async () => {
    await expect(
      buildGateRecord({
        kind: 'spec',
        response: { ...response, decision: 'continue' as ChannelResponse['decision'] },
        timestamp: '2026-11-19T12:00:00Z',
        shown: 'shown',
        subject: 'subject',
        nextId: () => 1,
      }),
    ).rejects.toThrow(/decision/i);
  });
});
