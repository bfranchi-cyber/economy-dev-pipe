import { describe, expect, it } from 'vitest';
import { mergeVerdict, type GoalAcs, type ReviewerRunResult } from '../../src/engine/verdict.js';
import { SynthesizerResultSchema } from '../../src/engine/schemas.js';

const goalOne: GoalAcs = { goal_id: 'G1', acs: ['AC-1', 'AC-2'] };

describe('mergeVerdict', () => {
  it('passes a Goal whose every AC is met across the Reviewer results that cover it', () => {
    const reviewers: ReviewerRunResult[] = [
      {
        run_id: 'R-1',
        result: [{ ac_id: 'AC-1', verdict: 'met', evidence: 'src/a.ts adds the guard' }],
      },
      {
        run_id: 'R-2',
        result: [{ ac_id: 'AC-2', verdict: 'met', evidence: 'test/a.test.ts covers AC-2' }],
      },
    ];

    const merged = mergeVerdict(reviewers, [goalOne]);

    expect(merged).toEqual([{ goal_id: 'G1', verdict: 'pass', gaps: [] }]);
    expect(SynthesizerResultSchema.parse(merged)).toEqual(merged);
  });

  it('fails a Goal with a partial AC and names the gap', () => {
    const reviewers: ReviewerRunResult[] = [
      {
        run_id: 'R-1',
        result: [
          { ac_id: 'AC-1', verdict: 'met', evidence: 'src/a.ts adds the guard' },
          {
            ac_id: 'AC-2',
            verdict: 'partial',
            evidence: 'src/a.ts handles only the happy path',
            gaps: ['no empty-input branch'],
          },
        ],
      },
    ];

    const [goal] = mergeVerdict(reviewers, [goalOne]);

    expect(goal).toEqual({
      goal_id: 'G1',
      verdict: 'fail',
      gaps: ['AC-2 partial: no empty-input branch'],
    });
  });

  it('fails a Goal with an AC that no Reviewer result covers', () => {
    const reviewers: ReviewerRunResult[] = [
      {
        run_id: 'R-1',
        result: [{ ac_id: 'AC-1', verdict: 'met', evidence: 'src/a.ts adds the guard' }],
      },
    ];

    const [goal] = mergeVerdict(reviewers, [goalOne]);

    expect(goal).toEqual({
      goal_id: 'G1',
      verdict: 'fail',
      gaps: ['AC-2 is not covered by any Reviewer result'],
    });
  });

  it('names a disagreement on one AC with both verdicts and the stricter-wins resolution, never a silent pick', () => {
    const reviewers: ReviewerRunResult[] = [
      {
        run_id: 'R-1',
        result: [
          { ac_id: 'AC-1', verdict: 'met', evidence: 'src/a.ts adds the guard' },
          { ac_id: 'AC-2', verdict: 'met', evidence: 'test/a.test.ts covers AC-2' },
        ],
      },
      {
        run_id: 'R-2',
        result: [
          {
            ac_id: 'AC-1',
            verdict: 'missing',
            evidence: 'src/a.ts has no guard on the empty path',
            gaps: ['guard absent'],
          },
        ],
      },
    ];

    const [goal] = mergeVerdict(reviewers, [goalOne]);

    expect(goal?.verdict).toBe('fail');
    expect(goal?.gaps).toEqual(['AC-1 missing: guard absent']);
    expect(goal?.per_ac).toHaveLength(1);
    const [disagreement] = goal?.per_ac ?? [];
    expect(disagreement?.ac_id).toBe('AC-1');
    expect(disagreement?.resolution).toContain('R-1 says met');
    expect(disagreement?.resolution).toContain('R-2 says missing');
    expect(disagreement?.resolution).toContain('stricter verdict wins');
    expect(SynthesizerResultSchema.parse([goal])).toEqual([goal]);
  });

  it('fails a Goal that lists no ACs rather than passing it vacuously', () => {
    const [goal] = mergeVerdict([], [{ goal_id: 'G9', acs: [] }]);

    expect(goal).toEqual({
      goal_id: 'G9',
      verdict: 'fail',
      gaps: ['G9 lists no acceptance criteria to verify'],
    });
  });

  it('keeps a per-Goal entry for each Goal in the order given', () => {
    const reviewers: ReviewerRunResult[] = [
      {
        run_id: 'R-1',
        result: [
          { ac_id: 'AC-1', verdict: 'met', evidence: 'src/a.ts adds the guard' },
          { ac_id: 'AC-2', verdict: 'met', evidence: 'test/a.test.ts covers AC-2' },
          {
            ac_id: 'AC-3',
            verdict: 'missing',
            evidence: 'no export yet',
            gaps: ['export absent'],
          },
        ],
      },
    ];
    const goalTwo: GoalAcs = { goal_id: 'G2', acs: ['AC-3'] };

    const merged = mergeVerdict(reviewers, [goalOne, goalTwo]);

    expect(merged.map((goal) => [goal.goal_id, goal.verdict])).toEqual([
      ['G1', 'pass'],
      ['G2', 'fail'],
    ]);
    expect(merged[1]?.gaps).toEqual(['AC-3 missing: export absent']);
  });
});
