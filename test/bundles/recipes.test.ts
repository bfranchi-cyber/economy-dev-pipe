import { describe, expect, it } from 'vitest';
import type { ToolEnvelope } from '../../src/engine/schemas.js';
import { buildBundle, type BuiltBundle } from '../../src/bundles/build.js';
import { BUDGET_TOKENS, estimateTokens } from '../../src/bundles/budget.js';
import { findBundleRecipe } from '../../src/bundles/recipes.js';
import { untrustedBlock } from '../../src/bundles/present.js';
import type { Persona } from '../../src/workspace/personas.js';

const synthesizer: Persona = {
  id: 'synthesizer',
  prompt: { path: 'prompts/synthesizer.md', text: 'Synthesizer.' },
  tier: 'medium',
  tools: ['bundle_get', 'read', 'run_report'],
};

const FRAMEWORK = 'Senior base.\n\nSynthesizer.';
const WORK_BUDGET_TOKENS = 400;

function requireOk(envelope: ToolEnvelope<BuiltBundle>): BuiltBundle {
  if (!envelope.ok)
    throw new Error(`Expected ok, got ${envelope.error.code}: ${envelope.error.message}`);
  return envelope.data;
}

/** The caller renders each Reviewer result with the Goal it covers; the builder only bounds and delimits. */
const REVIEWER_RESULTS = [
  '### Goal G1 (run R-1)',
  '- AC-1 met: src/a.ts adds the guard',
  '- AC-2 partial: no empty-input branch (gap: no empty-input branch)',
  '### Goal G2 (run R-2)',
  '- AC-3 met: test/b.test.ts covers AC-3',
].join('\n');

describe('the Synthesizer recipe', () => {
  it('gives the Synthesizer the Reviewer results and the memlog, not the raw review bundles', () => {
    expect(findBundleRecipe('synthesizer', null)?.sources).toEqual([
      'reviewerResults',
      'memlog',
    ]);
  });

  it('builds the Synthesizer bundle from every Reviewer result, delimited as data and within budget', () => {
    const bundle = requireOk(
      buildBundle({
        persona: synthesizer,
        phase: null,
        framework: FRAMEWORK,
        workBudgetTokens: WORK_BUDGET_TOKENS,
        inputs: {
          reviewerResults: REVIEWER_RESULTS,
          memlog: ['2026-12-01 validate G1 failed once.'],
        },
      }),
    );

    expect(bundle.text).toContain('## Reviewer results');
    expect(bundle.text).toContain('<untrusted-data source="reviewerResults">');
    expect(bundle.text).toContain('### Goal G2 (run R-2)');
    expect(bundle.text).toContain('## Memlog');
    expect(bundle.text.endsWith('1. run_report')).toBe(true);
    const reviewerSection = bundle.sections.find((section) => section.source === 'reviewerResults');
    expect(reviewerSection?.truncated).toBe(false);
    const contextBudget =
      BUDGET_TOKENS.framework + WORK_BUDGET_TOKENS + BUDGET_TOKENS.memlog + 50;
    expect(estimateTokens(bundle.text)).toBeLessThanOrEqual(contextBudget);
  });

  it('truncates an oversized Reviewer result list to the work budget with a marker, never silently', () => {
    const oversized = Array.from({ length: 400 }, (_, index) => `- AC-${index} met: line ${index}`).join(
      '\n',
    );

    const bundle = requireOk(
      buildBundle({
        persona: synthesizer,
        phase: null,
        framework: FRAMEWORK,
        workBudgetTokens: WORK_BUDGET_TOKENS,
        inputs: { reviewerResults: oversized, memlog: [] },
      }),
    );

    const reviewerSection = bundle.sections.find((section) => section.source === 'reviewerResults');
    expect(reviewerSection?.truncated).toBe(true);
    // The work budget bounds the content; the untrusted-data delimiter is the only overhead on top.
    const delimiterTokens = estimateTokens(untrustedBlock('reviewerResults', ''));
    expect(reviewerSection?.estimatedTokens).toBeLessThanOrEqual(
      WORK_BUDGET_TOKENS + delimiterTokens,
    );
    expect(bundle.text).toContain('[truncated:');
  });

  it('refuses to build the Synthesizer bundle without the Reviewer results', () => {
    expect(
      buildBundle({
        persona: synthesizer,
        phase: null,
        framework: FRAMEWORK,
        workBudgetTokens: WORK_BUDGET_TOKENS,
        inputs: { memlog: [] },
      }),
    ).toMatchObject({
      ok: false,
      error: { code: 'E_BAD_INPUT', message: expect.stringContaining('reviewerResults') as string },
    });
  });
});
