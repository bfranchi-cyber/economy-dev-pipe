import { describe, expect, it } from 'vitest';
import { confirmationResponse } from '../../src/gates/confirm.js';

describe('confirmation adapter', () => {
  it('maps the human-confirmed host dialog to tool_confirmation evidence', () => {
    expect(
      confirmationResponse({ kind: 'plan', decision: 'approve', channelRef: 'call-1' }),
    ).toEqual({
      channel: 'tool_confirmation',
      channel_ref: 'call-1',
      decision: 'approve',
    });
  });

  it('preserves an edit note returned with confirmation', () => {
    expect(
      confirmationResponse({
        kind: 'spec',
        decision: 'edit',
        channelRef: 'call-2',
        note: 'Clarify scope',
      }),
    ).toMatchObject({ note: 'Clarify scope' });
  });
});
