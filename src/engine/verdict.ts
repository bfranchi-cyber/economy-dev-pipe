import type { ReviewerResult, SynthesizerResult } from './schemas.js';

/** One Reviewer Run's result, keyed by the Run that reported it. */
export interface ReviewerRunResult {
  readonly run_id: string;
  readonly result: ReviewerResult;
}

/** A Goal and the AC ids it lists, in Plan order. */
export interface GoalAcs {
  readonly goal_id: string;
  readonly acs: readonly string[];
}

type ReviewerEntry = ReviewerResult[number];
type GoalVerdict = SynthesizerResult[number];
type AcDisagreement = NonNullable<GoalVerdict['per_ac']>[number];

interface CoveringEntry {
  readonly run_id: string;
  readonly entry: ReviewerEntry;
}

/** Higher is stricter: a not-`met` verdict always outranks `met`. */
const STRICTNESS: Readonly<Record<ReviewerEntry['verdict'], number>> = {
  met: 0,
  partial: 1,
  missing: 2,
};

/**
 * Merges every Reviewer result into one per-Goal verdict (FR-23). A Goal passes only when each AC it
 * lists is `met` by every Reviewer result that covers it; any other AC, or an AC no Reviewer covers,
 * fails the Goal and names the gap. Reviewers that disagree on one AC are named in `per_ac`, and the
 * stricter verdict wins. Result entries for ACs no Goal lists are not part of any Goal's verdict.
 */
export function mergeVerdict(
  reviewerResults: readonly ReviewerRunResult[],
  goals: readonly GoalAcs[],
): SynthesizerResult {
  return goals.map((goal) => mergeGoal(goal, reviewerResults));
}

function mergeGoal(goal: GoalAcs, reviewerResults: readonly ReviewerRunResult[]): GoalVerdict {
  if (goal.acs.length === 0) {
    return {
      goal_id: goal.goal_id,
      verdict: 'fail',
      gaps: [`${goal.goal_id} lists no acceptance criteria to verify`],
    };
  }

  const gaps: string[] = [];
  const disagreements: AcDisagreement[] = [];
  for (const acId of goal.acs) {
    const covering = coveringEntries(acId, reviewerResults);
    if (covering.length === 0) {
      gaps.push(`${acId} is not covered by any Reviewer result`);
      continue;
    }
    const disagreement = resolveDisagreement(acId, covering);
    if (disagreement !== undefined) disagreements.push(disagreement);
    for (const { entry } of covering) {
      if (entry.verdict !== 'met') gaps.push(...namedGaps(entry));
    }
  }

  const verdict = gaps.length === 0 ? 'pass' : 'fail';
  return {
    goal_id: goal.goal_id,
    verdict,
    gaps,
    ...(disagreements.length > 0 ? { per_ac: disagreements } : {}),
  };
}

function coveringEntries(
  acId: string,
  reviewerResults: readonly ReviewerRunResult[],
): CoveringEntry[] {
  return reviewerResults.flatMap(({ run_id, result }) =>
    result.filter((entry) => entry.ac_id === acId).map((entry) => ({ run_id, entry })),
  );
}

/** A `met` beside a not-`met` on the same AC is a disagreement, resolved to the stricter verdict. */
function resolveDisagreement(
  acId: string,
  covering: readonly CoveringEntry[],
): AcDisagreement | undefined {
  const verdicts = new Set(covering.map(({ entry }) => entry.verdict));
  if (!verdicts.has('met') || verdicts.size === 1) return undefined;
  const strictest = covering.reduce<ReviewerEntry['verdict']>(
    (worst, { entry }) => (STRICTNESS[entry.verdict] > STRICTNESS[worst] ? entry.verdict : worst),
    'met',
  );
  const says = covering.map(({ run_id, entry }) => `run ${run_id} says ${entry.verdict}`);
  return {
    ac_id: acId,
    resolution: `Reviewers disagree on ${acId}: ${says.join(', ')}. The stricter verdict wins, so ${acId} is ${strictest}.`,
  };
}

function namedGaps(entry: ReviewerEntry): string[] {
  const details = entry.gaps ?? ['no gap named'];
  return details.map((gap) => `${entry.ac_id} ${entry.verdict}: ${gap}`);
}
