import { describe, expect, it } from 'vitest';
import { boundText, collectSecretValues, redactText } from '../../src/run/output.js';

describe('run.output bounded and redacted runner text', () => {
  it('returns text unchanged when it is within the limit', () => {
    expect(boundText('short', 10)).toEqual({ text: 'short', truncated: false });
  });

  it('keeps text of exactly the limit length unchanged', () => {
    expect(boundText('12345', 5)).toEqual({ text: '12345', truncated: false });
  });

  it('truncates text one character over the limit and keeps the result within the limit', () => {
    const bounded = boundText('x'.repeat(2_000), 300);

    expect(bounded.truncated).toBe(true);
    expect(bounded.text.length).toBeLessThanOrEqual(300);
    expect(bounded.text.endsWith('[truncated]')).toBe(true);
  });

  it('replaces configured secret values exactly and ignores values too short to be meaningful', () => {
    const redacted = redactText('token=correct-horse-battery and id=ab', [
      'correct-horse-battery',
      'ab',
    ]);

    expect(redacted).not.toContain('correct-horse-battery');
    expect(redacted).toContain('id=ab');
  });

  it('masks well-known token shapes, bearer credentials and key=value secret assignments', () => {
    const github = `ghp_${'A'.repeat(36)}`;
    const aws = 'AKIAABCDEFGHIJKLMNOP';
    const input = [
      `github ${github}`,
      `aws ${aws}`,
      'header Authorization: Bearer abcdefgh12345678',
      'password=hunter2-value',
    ].join('\n');

    const redacted = redactText(input);

    expect(redacted).not.toContain(github);
    expect(redacted).not.toContain(aws);
    expect(redacted).not.toContain('abcdefgh12345678');
    expect(redacted).not.toContain('hunter2-value');
    expect(redacted).toContain('[REDACTED]');
  });

  it('collects JIRA_ prefixed, GITHUB_TOKEN and configured secret values but not ordinary variables', () => {
    const values = collectSecretValues(
      {
        PATH: 'path-value',
        JIRA_API_TOKEN: 'jira-secret-value',
        GITHUB_TOKEN: 'github-secret-value',
        CUSTOM_SECRET: 'custom-secret-value',
        UNSET_SECRET: undefined,
      },
      ['CUSTOM_SECRET', 'UNSET_SECRET'],
    );

    expect([...values].sort()).toEqual(
      ['custom-secret-value', 'github-secret-value', 'jira-secret-value'].sort(),
    );
  });
});
