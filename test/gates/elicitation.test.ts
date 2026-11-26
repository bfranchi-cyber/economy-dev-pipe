import { describe, expect, it } from 'vitest';
import {
  buildDecisionForm,
  buildSpecAssumptionForm,
  buildSpecDecisionPrompt,
  mapElicitationResult,
} from '../../src/gates/elicitation.js';

describe('elicitation adapter', () => {
  it('maps accepted decision forms to a channel response', () => {
    expect(
      mapElicitationResult(
        { action: 'accept', content: { decision: 'approve' } },
        'plan',
        'elicit-1',
      ),
    ).toEqual({ channel: 'elicitation', channel_ref: 'elicit-1', decision: 'approve' });
  });

  it.each(['decline', 'cancel', 'timeout'] as const)(
    'maps %s to no decision, never reject',
    (action) => {
      expect(
        mapElicitationResult(
          action === 'timeout' ? { action: 'timeout' } : { action, content: {} },
          'spec',
          'elicit-2',
        ),
      ).toBeUndefined();
    },
  );

  it('builds a flat decision schema from the Gate kind allowed decisions', () => {
    expect(buildDecisionForm('push')).toMatchObject({
      requestedSchema: {
        type: 'object',
        properties: {
          decision: {
            type: 'string',
            enum: ['approve', 'edit_walkthrough', 'edit_rework', 'reject'],
          },
        },
      },
    });
    const askHumanDecision = buildDecisionForm('ask_human').requestedSchema.properties.decision;
    expect(
      askHumanDecision?.type === 'string' && 'enum' in askHumanDecision && askHumanDecision.enum,
    ).toEqual(['continue', 'escalate', 'edit_plan', 'stop', 'reopen_gate']);
  });

  it('builds a phase-one choice and optional edit text for each assumption', () => {
    const form = buildSpecAssumptionForm([
      { id: 'AC-1', given: 'Given', when: 'When', then: 'Then', source: ['assumption'] },
      { id: 'AC-2', given: 'Given 2', when: 'When 2', then: 'Then 2', source: ['assumption'] },
    ]);
    expect(Object.keys(form.requestedSchema.properties)).toEqual([
      'AC-1',
      'AC-1_text',
      'AC-2',
      'AC-2_text',
    ]);
    expect(form.requestedSchema.properties['AC-1']).toMatchObject({
      type: 'string',
      enum: ['accept', 'remove', 'edit'],
    });
    expect(form.requestedSchema.properties['AC-1_text']).toMatchObject({ type: 'string' });
  });

  it('builds the phase-two prompt showing the resolved Spec', () => {
    const prompt = buildSpecDecisionPrompt('requirements.md', '# resolved Spec');
    expect(prompt.message).toContain('requirements.md');
    expect(prompt.message).toContain('# resolved Spec');
    expect(prompt.requestedSchema.properties.decision).toBeDefined();
  });
});
