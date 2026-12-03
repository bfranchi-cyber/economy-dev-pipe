import type { GateKind } from '../engine/schemas.js';
import { sha256 } from './digest.js';

/** Maximum UTF-8 byte length of the body shown for a Gate. */
export const MAX_GATE_BODY_BYTES = 12 * 1024;

export interface GateArtifact {
  path: string;
  body: string;
  bytes: string | Uint8Array;
}

export type GateEvidence = Readonly<Record<string, unknown>>;

export interface GateContentInput {
  kind: GateKind;
  artifact: GateArtifact;
  evidence: GateEvidence;
}

function stringValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  return JSON.stringify(value);
}

/**
 * A spec conflict's Correct-Course route. The escalation Gate has no Correct-Course decision of its own:
 * the route is Ask Human's edit_plan, so the Gate says so rather than offering a choice it cannot make.
 */
const CORRECT_COURSE_NOTE =
  "this spec conflict reaches Correct-Course through Ask Human's edit_plan route, not from this Gate; approve, edit or reject here.";

function modelList(value: unknown): string {
  return Array.isArray(value) ? value.map(stringValue).join(', ') : stringValue(value);
}

function evidenceLines(kind: GateKind, evidence: GateEvidence): string[] {
  switch (kind) {
    case 'spec':
      return [
        evidence.assumptions === undefined
          ? ''
          : `Assumptions: ${stringValue(evidence.assumptions)}`,
      ];
    case 'plan':
      return [
        evidence.waves === undefined ? '' : `Computed Waves: ${stringValue(evidence.waves)}`,
        evidence.warnings === undefined
          ? ''
          : `Scheduler warnings: ${stringValue(evidence.warnings)}`,
      ];
    case 'correct_course':
      return [
        evidence.affected === undefined
          ? ''
          : `Affected ACs or Goals: ${stringValue(evidence.affected)}`,
        evidence.ciEvidence === undefined ? '' : `CI evidence: ${stringValue(evidence.ciEvidence)}`,
      ];
    case 'escalation':
      return [
        evidence.handoff === undefined
          ? ''
          : `Handoff summary (reason, attempts, ask): ${stringValue(evidence.handoff)}`,
        evidence.targetModels === undefined
          ? ''
          : `Target model choices (the first is pre-selected): ${modelList(evidence.targetModels)}`,
        evidence.correctCourse === true ? `Correct-Course: ${CORRECT_COURSE_NOTE}` : '',
      ];
    case 'push':
      return [
        evidence.traceSummary === undefined
          ? ''
          : `Trace Matrix summary: ${stringValue(evidence.traceSummary)}`,
        evidence.verdict === undefined
          ? ''
          : `Synthesized verdict: ${stringValue(evidence.verdict)}`,
        evidence.commits === undefined ? '' : `Commits: ${stringValue(evidence.commits)}`,
        evidence.outsideGoalFiles === undefined
          ? ''
          : `Files changed outside Goal files: ${stringValue(evidence.outsideGoalFiles)}`,
        evidence.head === undefined ? '' : `HEAD to push: ${stringValue(evidence.head)}`,
      ];
    case 'ask_human':
      return [
        evidence.reason === undefined ? '' : `Reason: ${stringValue(evidence.reason)}`,
        evidence.evidence === undefined ? '' : `Evidence: ${stringValue(evidence.evidence)}`,
        evidence.options === undefined ? '' : `Options: ${stringValue(evidence.options)}`,
      ];
    case 'confirm_action':
      return [
        evidence.action === undefined ? '' : `Irreversible action: ${stringValue(evidence.action)}`,
        evidence.ticketKey === undefined ? '' : `Ticket: ${stringValue(evidence.ticketKey)}`,
      ];
  }
}

function truncateUtf8(value: string, byteLimit: number): string {
  if (Buffer.byteLength(value, 'utf8') <= byteLimit) return value;
  return Buffer.from(value, 'utf8').subarray(0, byteLimit).toString('utf8');
}

export async function gateContent(input: GateContentInput): Promise<string> {
  const digest = await sha256(input.artifact.bytes);
  const evidence = evidenceLines(input.kind, input.evidence).filter(Boolean).join('\n');
  const prefix = `Gate: ${input.kind}\nArtifact: ${input.artifact.path}\nSHA-256: ${digest}\n`;
  const evidenceBlock = evidence ? `\n${evidence}\n` : '\n';
  const bodyLabel = '\nArtifact content:\n';
  const truncationNote = '\n[Artifact content truncated to the Gate display limit.]';
  const fixed = prefix + evidenceBlock + bodyLabel;
  const available = Math.max(
    0,
    MAX_GATE_BODY_BYTES - Buffer.byteLength(fixed + truncationNote, 'utf8'),
  );
  const bodyBytes = Buffer.byteLength(input.artifact.body, 'utf8');
  const body = truncateUtf8(input.artifact.body, available);
  const note = bodyBytes > available ? truncationNote : '';
  return fixed + body + note;
}
