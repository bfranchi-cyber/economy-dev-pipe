import { describe, expect, it } from 'vitest';
import { selectChannel } from '../../src/gates/channel.js';

describe('selectChannel', () => {
  it('prefers elicitation when declared by the client', () => {
    expect(selectChannel({ elicitation: { form: {} } })).toEqual({ channel: 'elicitation' });
  });

  it('uses always-confirm tool fallback when elicitation is absent', () => {
    expect(selectChannel(undefined)).toMatchObject({ channel: 'tool_confirmation' });
  });

  it('returns E_NO_CHANNEL when no channel is available', () => {
    expect(selectChannel(undefined, { toolConfirmation: false })).toEqual({
      error: { code: 'E_NO_CHANNEL', message: expect.stringContaining('channel') },
    });
  });

  it('declares fallback confirmation destructive and not read-only', () => {
    const selection = selectChannel(undefined);
    expect('tool' in selection ? selection.channel : undefined).toBe('tool_confirmation');
    if (!('tool' in selection)) throw new Error('Expected fallback channel.');
    expect(selection.tool).toMatchObject({
      name: 'gate_confirm',
      annotations: { destructiveHint: true, readOnlyHint: false },
    });
    expect(selection.tool.description).toMatch(/human.*dialog|dialog.*human/i);
  });
});
