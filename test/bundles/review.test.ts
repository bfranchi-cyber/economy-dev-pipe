import { describe, expect, it } from 'vitest';
import {
  planReviewBundles,
  type ReviewBundle,
  type ReviewChange,
  type ReviewPlan,
  type ReviewPlanInput,
} from '../../src/bundles/review.js';
import type { Plan, ToolEnvelope } from '../../src/engine/schemas.js';
import type { ChainRow } from '../../src/engine/trace.js';
import type { AgentflowConfig } from '../../src/workspace/config.js';

type Goal = Plan['goals'][number];

function goalOf(id: string, acs: string[], files: string[]): Goal {
  return {
    id,
    acs,
    depends_on: [],
    parallel_group: 'wave-1',
    files,
    items: [],
    status: 'pending',
  };
}

/** A one-hunk patch for `path` with `lines` added lines, each `width` characters wide. */
function patchOf(path: string, lines: number, width = 20, marker = 'line'): string {
  const body = Array.from(
    { length: lines },
    (_, index) => `+${marker} ${index} ${'x'.repeat(width)}`,
  );
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines} @@`,
    ...body,
  ].join('\n');
}

const CONFIG: Pick<AgentflowConfig, 'review'> = { review: { bundle_tokens: { cheap: 8000 } } };

function input(overrides: Partial<ReviewPlanInput> = {}): ReviewPlanInput {
  return {
    plan: { goals: [goalOf('G1', ['AC-1'], ['src/a.ts']), goalOf('G2', ['AC-2'], ['src/b.ts'])] },
    changes: [
      { path: 'src/a.ts', patch: patchOf('src/a.ts', 3) },
      { path: 'src/b.ts', patch: patchOf('src/b.ts', 3, 20, 'other') },
    ] satisfies ReviewChange[],
    traceRows: [],
    acTexts: { 'AC-1': 'The first behaviour works.', 'AC-2': 'The second behaviour works.' },
    checks: 'lint: pass\ntypecheck: pass',
    memlog: {},
    tier: 'cheap',
    ...overrides,
  };
}

function requireOk(envelope: ToolEnvelope<ReviewPlan>): ReviewPlan {
  if (!envelope.ok)
    throw new Error(`Expected ok, got ${envelope.error.code}: ${envelope.error.message}`);
  return envelope.data;
}

function bundleFor(plan: ReviewPlan, goal: string): ReviewBundle {
  const bundle = plan.bundles.find((candidate) => candidate.goal === goal);
  if (bundle === undefined) throw new Error(`no bundle for ${goal}`);
  return bundle;
}

describe('planReviewBundles: splitting', () => {
  it('makes one bundle per Goal by default, each with its own files and ACs', () => {
    const plan = requireOk(planReviewBundles(input(), CONFIG));

    expect(plan.bundles.map((bundle) => bundle.goal)).toEqual(['G1', 'G2']);
    expect(plan.bundles.map((bundle) => bundle.files)).toEqual([['src/a.ts'], ['src/b.ts']]);
    expect(plan.bundles.map((bundle) => bundle.acs)).toEqual([['AC-1'], ['AC-2']]);
    expect(plan.bundles.every((bundle) => bundle.shares_acs === undefined)).toBe(true);
    expect(plan.bundles.every((bundle) => !bundle.truncated)).toBe(true);
  });

  it('splits a Goal that would exceed the Reviewer budget by file, each piece sharing the Goal ACs', () => {
    const goal = goalOf('G1', ['AC-1', 'AC-2'], ['src/a.ts', 'src/b.ts', 'src/c.ts']);
    const plan = requireOk(
      planReviewBundles(
        input({
          plan: { goals: [goal] },
          changes: [
            { path: 'src/a.ts', patch: patchOf('src/a.ts', 120, 40, 'a') },
            { path: 'src/b.ts', patch: patchOf('src/b.ts', 120, 40, 'b') },
            { path: 'src/c.ts', patch: patchOf('src/c.ts', 120, 40, 'c') },
          ],
          acTexts: { 'AC-1': 'First.', 'AC-2': 'Second.' },
        }),
        { review: { bundle_tokens: { cheap: 1000 } } },
      ),
    );

    expect(plan.bundles.length).toBeGreaterThanOrEqual(2);
    for (const bundle of plan.bundles) {
      expect(bundle.goal).toBe('G1');
      expect(bundle.shares_acs).toEqual(['AC-1', 'AC-2']);
      expect(bundle.acs).toEqual(['AC-1', 'AC-2']);
    }
    const covered = plan.bundles.flatMap((bundle) => bundle.files).sort();
    expect(covered).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });

  it('keeps a Goal with a single file in one bundle, truncating its hunks rather than splitting', () => {
    const plan = requireOk(
      planReviewBundles(
        input({
          plan: { goals: [goalOf('G1', ['AC-1'], ['src/a.ts'])] },
          changes: [{ path: 'src/a.ts', patch: patchOf('src/a.ts', 300, 40) }],
        }),
        { review: { bundle_tokens: { cheap: 300 } } },
      ),
    );

    expect(plan.bundles).toHaveLength(1);
    expect(plan.bundles[0]?.shares_acs).toBeUndefined();
    expect(plan.bundles[0]?.truncated).toBe(true);
  });

  it('returns changed files that no Goal claims as unassigned, outside every bundle', () => {
    const plan = requireOk(
      planReviewBundles(
        input({
          changes: [
            { path: 'src/a.ts', patch: patchOf('src/a.ts', 2) },
            { path: 'docs/notes.md', patch: patchOf('docs/notes.md', 2, 20, 'doc') },
          ],
        }),
        CONFIG,
      ),
    );

    expect(plan.unassigned).toEqual(['docs/notes.md']);
    expect(plan.bundles.flatMap((bundle) => bundle.files)).not.toContain('docs/notes.md');
  });
});

describe('planReviewBundles: content', () => {
  it("lists every AC a bundle covers and includes only that Goal's AC text, never another Goal's", () => {
    const plan = requireOk(planReviewBundles(input(), CONFIG));
    const first = bundleFor(plan, 'G1');

    expect(first.text).toContain('AC-1: The first behaviour works.');
    expect(first.text).not.toContain('The second behaviour works.');
  });

  it('includes the diff slice for its own files only', () => {
    const plan = requireOk(planReviewBundles(input(), CONFIG));
    const first = bundleFor(plan, 'G1');

    expect(first.text).toContain('+line 0');
    expect(first.text).toContain('src/a.ts');
    expect(first.text).not.toContain('src/b.ts');
    expect(first.text).not.toContain('+other 0');
  });

  it('includes the Trace Matrix rows for its ACs only', () => {
    const traceRows: ChainRow[] = [
      {
        ac: 'AC-1',
        goal: 'G1',
        item: 'I1.1',
        scenario_id: 'S1.I1.1.1',
        status: 'covered',
        titles: [],
      },
      {
        ac: 'AC-2',
        goal: 'G2',
        item: 'I2.1',
        scenario_id: 'S2.I2.1.1',
        status: 'covered',
        titles: [],
      },
    ];
    const plan = requireOk(planReviewBundles(input({ traceRows }), CONFIG));
    const first = bundleFor(plan, 'G1');

    expect(first.text).toContain('S1.I1.1.1');
    expect(first.text).not.toContain('S2.I2.1.1');
  });

  it('carries the Checks status on one line, with line breaks collapsed', () => {
    const plan = requireOk(planReviewBundles(input(), CONFIG));

    expect(bundleFor(plan, 'G1').text).toContain('Checks: lint: pass typecheck: pass');
  });

  it('keeps only the most recent Memlog entries that fit the Memlog budget', () => {
    const entries = Array.from(
      { length: 40 },
      (_, index) => `[entry ${index}] ${'note '.repeat(24)}`,
    );
    const plan = requireOk(planReviewBundles(input({ memlog: { G1: entries } }), CONFIG));
    const first = bundleFor(plan, 'G1');

    expect(first.text).toContain('[entry 39]');
    expect(first.text).not.toContain('[entry 0]');
  });

  it('truncates a diff hunk over the limit with a marker naming the omitted lines', () => {
    const plan = requireOk(
      planReviewBundles(
        input({
          plan: { goals: [goalOf('G1', ['AC-1'], ['src/a.ts'])] },
          changes: [{ path: 'src/a.ts', patch: patchOf('src/a.ts', 200, 20) }],
        }),
        { review: { bundle_tokens: { cheap: 300 } } },
      ),
    );
    const first = bundleFor(plan, 'G1');

    expect(first.truncated).toBe(true);
    expect(first.text).toMatch(/\[truncated: \d+ lines, \d+ bytes omitted\]/);
    expect(first.text).not.toContain('+line 199');
    expect(first.estimatedTokens).toBeLessThanOrEqual(300);
  });

  it('redacts secrets from the diff before the bundle is built', () => {
    const patch = patchOf('src/a.ts', 1).replace('+line 0', '+api_key=sk-SECRET123');
    const plan = requireOk(
      planReviewBundles(input({ changes: [{ path: 'src/a.ts', patch }] }), CONFIG),
    );

    expect(bundleFor(plan, 'G1').text).not.toContain('SECRET123');
  });

  it('places the diff and the Spec text in delimited untrusted-data blocks', () => {
    const plan = requireOk(planReviewBundles(input(), CONFIG));
    const first = bundleFor(plan, 'G1');

    expect(first.text).toContain('<untrusted-data source="changedFiles">');
    expect(first.text).toContain('<untrusted-data source="spec">');
  });
});

describe('planReviewBundles: refusals', () => {
  it('refuses a Reviewer Tier with no configured budget, naming the key', () => {
    const result = planReviewBundles(input({ tier: 'medium' }), CONFIG);

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('review.bundle_tokens.medium') as string,
      },
    });
  });

  it('refuses a Goal whose AC has no Spec text, naming the AC', () => {
    const result = planReviewBundles(input({ acTexts: { 'AC-1': 'First.' } }), CONFIG);

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'E_BAD_INPUT', message: expect.stringContaining('AC-2') as string },
    });
  });
});
