import { describe, expect, it } from 'vitest';
import {
  BUDGET_TOKENS,
  CONTEXT_SLICE_TOKENS,
  estimateTokens,
  truncateToTokens,
} from '../../src/bundles/budget.js';

describe('estimateTokens', () => {
  it('counts UTF-8 bytes divided by four, rounded up', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
    expect(estimateTokens('€')).toBe(1);
    expect(estimateTokens('éé')).toBe(1);
  });

  it('uses the NFR-10 slice budgets, with context slices totalling 2000 tokens', () => {
    expect(BUDGET_TOKENS).toEqual({
      framework: 3000,
      projectContext: 800,
      preferencesPitfalls: 600,
      memlog: 600,
    });
    expect(CONTEXT_SLICE_TOKENS).toBe(2000);
  });
});

describe('truncateToTokens', () => {
  it('returns text within budget unchanged with no marker', () => {
    expect(truncateToTokens('short text', 100, 'head')).toEqual({
      text: 'short text',
      truncated: false,
      omittedLines: 0,
      omittedBytes: 0,
    });
  });

  it('keeps whole code points from the head within the byte limit and reports what it omitted', () => {
    const text = `${'😀'.repeat(200)}\nend line`;

    const result = truncateToTokens(text, 100, 'head');

    expect(result.truncated).toBe(true);
    expect(result.text).not.toContain('�');
    expect(result.text).toContain('[truncated:');
    expect(estimateTokens(result.text)).toBeLessThanOrEqual(100);
    expect(result.omittedBytes).toBeGreaterThan(0);
    expect(result.omittedLines).toBe(2);
  });

  it('keeps the tail when asked, placing the marker first', () => {
    const text = `${'x'.repeat(2000)}\nlast line`;

    const result = truncateToTokens(text, 100, 'tail');

    expect(result.truncated).toBe(true);
    expect(result.text.startsWith('[truncated:')).toBe(true);
    expect(result.text.endsWith('last line')).toBe(true);
    expect(estimateTokens(result.text)).toBeLessThanOrEqual(100);
  });
});
