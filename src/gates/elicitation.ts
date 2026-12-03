import type { ElicitRequestFormParams, ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { DEFAULT_GRAPH } from '../engine/stage-graph.js';
import type { GateDecision, GateKind, Spec } from '../engine/schemas.js';
import type { ChannelResponse } from './channel.js';

export type ElicitationAction = 'accept' | 'decline' | 'cancel' | 'timeout';
export interface ElicitationResultLike {
  action: ElicitationAction;
  content?: Record<string, unknown>;
}

export type ElicitationForm = ElicitRequestFormParams;

export interface AssumptionInput {
  id: string;
  given: string;
  when: string;
  then: string;
  source: readonly string[];
}

function asElicitationLike(result: ElicitResult | ElicitationResultLike): ElicitationResultLike {
  return {
    action: result.action,
    ...(result.content === undefined ? {} : { content: result.content as Record<string, unknown> }),
  };
}

export function mapElicitationResult(
  result: ElicitResult | ElicitationResultLike,
  _kind: GateKind,
  channelRef: string,
): ChannelResponse | undefined {
  const elicitation = asElicitationLike(result);
  if (elicitation.action !== 'accept') return undefined;
  const decision = elicitation.content?.decision;
  if (typeof decision !== 'string') return undefined;
  return {
    channel: 'elicitation',
    channel_ref: channelRef,
    decision,
    ...(typeof elicitation.content?.note === 'string' ? { note: elicitation.content.note } : {}),
  };
}

/**
 * The decision form of a Gate. strengthen_test is offered only at a triage anomaly, the one Ask Human it answers
 * (G-58), and it is described, so the human reads what it does before choosing it.
 */
export function buildDecisionForm(
  kind: GateKind,
  message = `Choose a decision for the ${kind} Gate.`,
  reason?: string,
): ElicitationForm {
  const decisions = (DEFAULT_GRAPH.gates[kind]?.decisions ?? []).filter(
    (decision) => decision !== 'strengthen_test' || reason === 'triage_anomaly',
  );
  const shownMessage = decisions.includes('strengthen_test')
    ? `${message}
strengthen_test: the test does not check the behaviour strongly enough; the current Goal returns to Red to write a stronger test.`
    : message;
  const properties: ElicitationForm['requestedSchema']['properties'] = {
    decision: { type: 'string', title: 'Decision', enum: [...decisions] },
  };
  if (decisions.includes('edit')) {
    properties.note = {
      type: 'string',
      title: 'Edit note',
      description: 'Describe the requested changes.',
    };
  }
  return {
    message: shownMessage,
    requestedSchema: {
      type: 'object',
      properties,
      required: ['decision'],
    } as ElicitationForm['requestedSchema'],
  };
}

export function buildSpecAssumptionForm(assumptions: readonly AssumptionInput[]): ElicitationForm {
  const properties: ElicitationForm['requestedSchema']['properties'] = {};
  for (const assumption of assumptions) {
    properties[assumption.id] = {
      type: 'string',
      title: `${assumption.id}: ${assumption.then}`,
      enum: ['accept', 'remove', 'edit'],
    };
    properties[`${assumption.id}_text`] = {
      type: 'string',
      title: `${assumption.id} replacement text`,
      description: 'Required when the choice is edit.',
    };
  }
  return {
    message: 'Resolve each Spec Assumption by accepting, removing, or editing it.',
    requestedSchema: { type: 'object', properties },
  };
}

export function buildSpecDecisionPrompt(path: string, resolvedSpec: string): ElicitationForm {
  const decision = buildDecisionForm(
    'spec',
    `Review the resolved Spec at ${path}.\n\n${resolvedSpec}`,
  );
  const choice = decision.requestedSchema.properties.decision;
  if (choice?.type !== 'string')
    throw new Error('Spec decision form is missing its decision choice.');
  decision.requestedSchema.properties.decision = {
    ...choice,
    enum: ['approve', 'edit', 'reject'],
  } as typeof choice;
  return decision;
}

export type SpecAssumption = Spec['acs'][number];
export type SpecDecision = Extract<GateDecision, 'approve' | 'edit' | 'reject'>;
