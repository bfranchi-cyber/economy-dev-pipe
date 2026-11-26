import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { ErrorCode } from '../engine/schemas.js';

export type ChannelKind = 'elicitation' | 'tool_confirmation';

export interface ChannelResponse {
  channel: ChannelKind;
  channel_ref: string;
  decision: string;
  note?: string;
}

export interface ClientCapabilities {
  elicitation?: { form?: unknown; [key: string]: unknown };
}

export interface GateConfirmDescriptor {
  name: 'gate_confirm';
  description: string;
  annotations: ToolAnnotations;
}

export type ChannelSelection =
  | { channel: 'elicitation' }
  | { channel: 'tool_confirmation'; tool: GateConfirmDescriptor }
  | { error: { code: ErrorCode; message: string } };

export interface ChannelSelectionOptions {
  toolConfirmation?: boolean;
}

export const confirmDescriptor: GateConfirmDescriptor = {
  name: 'gate_confirm',
  description:
    'Confirm a pending Gate decision. The human answering the host confirmation dialog is the channel response; the tool call alone does not approve the Gate.',
  annotations: { destructiveHint: true, readOnlyHint: false },
};

export function selectChannel(
  capabilities?: ClientCapabilities,
  options: ChannelSelectionOptions = {},
): ChannelSelection {
  if (capabilities?.elicitation?.form !== undefined) return { channel: 'elicitation' };
  if (options.toolConfirmation !== false) {
    return {
      channel: 'tool_confirmation',
      tool: { ...confirmDescriptor, annotations: { ...confirmDescriptor.annotations } },
    };
  }
  return {
    error: {
      code: 'E_NO_CHANNEL',
      message: 'No human response channel is available for this Gate.',
    },
  };
}
