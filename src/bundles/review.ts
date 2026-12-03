import { redactSecrets } from '../engine/presentation.js';
import { fail, ok, type Plan, type ToolEnvelope } from '../engine/schemas.js';
import type { ChainRow } from '../engine/trace.js';
import type { AgentflowConfig } from '../workspace/config.js';
import { estimateTokens, truncateToTokens } from './budget.js';
import { renderEntries } from './build.js';
import { presentBounded, untrustedBlock } from './present.js';

/** One changed file: its repo-relative path and its unified diff, from the Snapshot diff. */
export interface ReviewChange {
  readonly path: string;
  readonly patch: string;
}

export interface ReviewPlanInput {
  readonly plan: Pick<Plan, 'goals'>;
  readonly changes: readonly ReviewChange[];
  readonly traceRows: readonly ChainRow[];
  /** Each AC's text, read from the Spec (`requirements.md`) and keyed by AC id. */
  readonly acTexts: Readonly<Record<string, string>>;
  /** The Checks status; any line breaks are collapsed so it reads as one line. */
  readonly checks: string;
  /** Memlog lines per Goal id, oldest first. */
  readonly memlog: Readonly<Record<string, readonly string[]>>;
  /** The Reviewer's Tier; its budget is `review.bundle_tokens[tier]`. */
  readonly tier: string;
}

export interface ReviewBundle {
  readonly goal: string;
  readonly files: readonly string[];
  /** Every AC this bundle covers, all listed in its text. */
  readonly acs: readonly string[];
  /** Set only on the pieces of a Goal split by file: the ACs every piece reviews (FR-22). */
  readonly shares_acs?: readonly string[];
  readonly text: string;
  readonly estimatedTokens: number;
  readonly truncated: boolean;
}

export interface ReviewPlan {
  readonly bundles: readonly ReviewBundle[];
  /** Changed paths that no Goal claims; no Reviewer receives them. */
  readonly unassigned: readonly string[];
}

type Goal = Plan['goals'][number];

/**
 * The inputs of one bundle. `bound` false measures the raw content, which decides whether a Goal splits;
 * `bound` true redacts and bounds each part, which is what a Reviewer receives.
 */
interface Frame {
  readonly goal: Goal;
  readonly input: ReviewPlanInput;
  readonly budget: number;
  readonly bound: boolean;
}

interface Part {
  readonly text: string;
  readonly truncated: boolean;
}

function plain(text: string): Part {
  return { text, truncated: false };
}

/** A part under its `## heading`. */
function section(heading: string, part: Part): Part {
  return { text: `## ${heading}\n${part.text}`, truncated: part.truncated };
}

function oneLine(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, ' ').trim();
}

/** Redacts and bounds `text` to `limit` tokens when the frame is bounded; otherwise returns it raw. */
function limited(text: string, limit: number, bound: boolean): Part {
  if (!bound) return plain(text);
  const bounded = presentBounded(text, limit);
  return { text: bounded.text, truncated: bounded.truncated };
}

function factsPart(frame: Frame, files: readonly ReviewChange[], shares?: readonly string[]): Part {
  const lines = [
    `Goal ${frame.goal.id}`,
    `Files: ${files.map(({ path }) => path).join(', ') || 'none'}`,
  ];
  if (shares !== undefined) lines.push(`Shares ACs: ${shares.join(', ')}`);
  return section('Goal', plain(lines.join('\n')));
}

function specPart(frame: Frame): Part {
  const lines = frame.goal.acs.map((ac) => `- ${ac}: ${frame.input.acTexts[ac] ?? ''}`);
  const bounded = limited(lines.join('\n'), frame.budget, frame.bound);
  return section('Acceptance criteria', {
    text: untrustedBlock('spec', bounded.text),
    truncated: bounded.truncated,
  });
}

function tracePart(frame: Frame): Part {
  const rows = frame.input.traceRows.filter((row) => frame.goal.acs.includes(row.ac));
  const lines = rows.map(
    (row) => `- ${row.ac} ${row.goal} ${row.item} ${row.scenario_id} ${row.status}`,
  );
  return section('Trace', limited(lines.join('\n'), frame.budget, frame.bound));
}

function checksPart(frame: Frame): Part {
  return limited(`Checks: ${oneLine(frame.input.checks)}`, frame.budget, frame.bound);
}

/** The Memlog Context Slice for the Goal: the most recent entries that fit (the shared drop-oldest rule). */
function memlogPart(frame: Frame): Part {
  const entries = frame.input.memlog[frame.goal.id] ?? [];
  if (!frame.bound) return section('Memlog', plain(entries.join('\n')));
  const slice = renderEntries('memlog', entries);
  return section('Memlog', { text: slice.body, truncated: slice.truncated });
}

/**
 * Bounds one changed file's patch hunk by hunk. The file header and each `@@` hunk are redacted first,
 * then a hunk over the limit keeps its head and a marker naming the omitted lines.
 */
function boundPatch(patch: string, limit: number): Part {
  const parts = patch.split(/(?=^@@)/m).map((part) => part.replace(/\n$/, ''));
  const bounded = parts.map((part) => {
    const redacted = redactSecrets(part);
    return part.startsWith('@@') ? truncateToTokens(redacted, limit, 'head') : plain(redacted);
  });
  return {
    text: bounded.map((part) => part.text).join('\n'),
    truncated: bounded.some((part) => part.truncated),
  };
}

function diffPart(frame: Frame, files: readonly ReviewChange[], limit: number): Part {
  const bodies = files.map(({ path, patch }) => {
    const body = frame.bound ? boundPatch(patch, limit) : plain(patch);
    return { text: `### ${path}\n${body.text}`, truncated: body.truncated };
  });
  const bounded = limited(bodies.map((body) => body.text).join('\n'), limit, frame.bound);
  return section('Changed files', {
    text: untrustedBlock('changedFiles', bounded.text),
    truncated: bounded.truncated || bodies.some((body) => body.truncated),
  });
}

/** One bundle's text: the fixed parts first, then the diff gets whatever budget they leave. */
function renderPiece(
  frame: Frame,
  files: readonly ReviewChange[],
  shares?: readonly string[],
): Part {
  const fixed = [
    factsPart(frame, files, shares),
    specPart(frame),
    tracePart(frame),
    checksPart(frame),
    memlogPart(frame),
  ];
  // The diff gets the budget the rest leaves, counting its own heading and wrapper. Token estimates
  // are subadditive, so the parts together then stay within the budget.
  const diffShell = section('Changed files', plain(untrustedBlock('changedFiles', '')));
  const shellText = [...fixed, diffShell].map((part) => part.text).join('\n\n');
  const diffLimit = Math.max(0, frame.budget - estimateTokens(shellText));
  const parts = [...fixed, diffPart(frame, files, diffLimit)];
  return {
    text: parts.map((part) => part.text).join('\n\n'),
    truncated: parts.some((part) => part.truncated),
  };
}

/**
 * Splits a Goal's changed files into pieces that each fit the budget, packing files in order. A Goal
 * that fits, or has at most one file, stays whole: a single file is truncated, never split.
 */
function splitByFile(frame: Frame, changes: readonly ReviewChange[]): ReviewChange[][] {
  const fits = (files: readonly ReviewChange[]): boolean =>
    estimateTokens(renderPiece({ ...frame, bound: false }, files, frame.goal.acs).text) <=
    frame.budget;
  if (changes.length <= 1 || fits(changes)) return [[...changes]];

  const pieces: ReviewChange[][] = [];
  let current: ReviewChange[] = [];
  for (const change of changes) {
    const candidate = [...current, change];
    if (current.length > 0 && !fits(candidate)) {
      pieces.push(current);
      current = [change];
    } else {
      current = candidate;
    }
  }
  pieces.push(current);
  return pieces;
}

/** One Goal's bundles: one, or one per file piece when its content would exceed the budget. */
function bundlesForGoal(
  goal: Goal,
  changes: readonly ReviewChange[],
  input: ReviewPlanInput,
  budget: number,
): ReviewBundle[] {
  const measure: Frame = { goal, input, budget, bound: false };
  const pieces = splitByFile(measure, changes);
  const shares = pieces.length > 1 ? goal.acs : undefined;
  return pieces.map((files) => {
    const rendered = renderPiece({ ...measure, bound: true }, files, shares);
    return {
      goal: goal.id,
      files: files.map(({ path }) => path),
      acs: goal.acs,
      ...(shares === undefined ? {} : { shares_acs: shares }),
      text: rendered.text,
      estimatedTokens: estimateTokens(rendered.text),
      truncated: rendered.truncated,
    };
  });
}

/**
 * Plans the Review Bundles for one Reviewer Tier (FR-22, AD-11). One bundle per Goal by default; a Goal
 * whose content would exceed `review.bundle_tokens[tier]` splits by file, each piece sharing the Goal's
 * ACs. Every part reuses the shared bundle helpers: redaction and bounding through `presentBounded`, the
 * hunk limit through `truncateToTokens`, the Memlog slice through `renderEntries`, and the byte/4 estimate.
 * Refuses a Tier with no budget, and an AC with no Spec text, by name.
 */
export function planReviewBundles(
  input: ReviewPlanInput,
  config: Pick<AgentflowConfig, 'review'>,
): ToolEnvelope<ReviewPlan> {
  const table = config.review.bundle_tokens;
  const budget = Object.hasOwn(table, input.tier) ? table[input.tier] : undefined;
  if (budget === undefined) {
    return fail({
      code: 'E_CONFIG_INVALID',
      message: `review.bundle_tokens.${input.tier} is not configured for the Reviewer Tier`,
    });
  }

  const acWithoutText = input.plan.goals
    .flatMap((goal) => goal.acs)
    .find((ac) => !Object.hasOwn(input.acTexts, ac));
  if (acWithoutText !== undefined) {
    return fail({ code: 'E_BAD_INPUT', message: `no Spec text for ${acWithoutText}` });
  }

  const claimed = new Set(input.plan.goals.flatMap((goal) => goal.files));
  return ok({
    bundles: input.plan.goals.flatMap((goal) =>
      bundlesForGoal(
        goal,
        input.changes.filter(({ path }) => goal.files.includes(path)),
        input,
        budget,
      ),
    ),
    unassigned: input.changes.map(({ path }) => path).filter((path) => !claimed.has(path)),
  });
}
