import type { GateDecision, GateKind } from '../engine/schemas.js';
import type { ChannelResponse } from './channel.js';

export interface ConfirmationInput {
  kind: GateKind;
  decision: GateDecision;
  channelRef: string;
  note?: string;
}

export function confirmationResponse(input: ConfirmationInput): ChannelResponse {
  return {
    channel: 'tool_confirmation',
    channel_ref: input.channelRef,
    decision: input.decision,
    ...(input.note === undefined ? {} : { note: input.note }),
  };
}
