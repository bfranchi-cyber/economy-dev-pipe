import { DEFAULT_GRAPH } from '../engine/stage-graph.js';
import {
  GateKindSchema,
  GateRecordSchema,
  type GateKind,
  type GateRecord,
} from '../engine/schemas.js';
import type { ChannelResponse } from './channel.js';
import { sha256 } from './digest.js';

export interface BuildGateRecordInput {
  kind: GateKind;
  response: ChannelResponse;
  timestamp: string;
  shown: string | Uint8Array;
  subject: string | Uint8Array;
  nextId: () => number;
}

export async function buildGateRecord(input: BuildGateRecordInput): Promise<GateRecord> {
  const { kind, response } = input;
  if (!response || !['elicitation', 'tool_confirmation'].includes(response.channel)) {
    throw new Error('A Gate Record requires channel evidence from a human response.');
  }
  if (typeof response.channel_ref !== 'string' || response.channel_ref.length === 0) {
    throw new Error('Channel evidence must include a non-empty channel reference.');
  }
  if (typeof response.decision !== 'string' || !GateKindSchema.safeParse(kind).success) {
    throw new Error('A valid Gate kind and channel decision are required.');
  }
  const allowed = DEFAULT_GRAPH.gates[kind]?.decisions ?? [];
  if (!allowed.includes(response.decision as (typeof allowed)[number])) {
    throw new Error(`Decision ${response.decision} is not allowed for Gate kind ${kind}.`);
  }

  return GateRecordSchema.parse({
    id: `GR-${input.nextId()}`,
    kind,
    decision: response.decision,
    channel: response.channel,
    channel_ref: response.channel_ref,
    timestamp: input.timestamp,
    shown_digest: await sha256(input.shown),
    subject_digest: await sha256(input.subject),
    ...(response.note === undefined ? {} : { note: response.note }),
  });
}
