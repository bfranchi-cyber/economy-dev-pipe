import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../../src/engine/presentation.js';

describe('redactSecrets', () => {
  it('redacts secret-named assignments in config, environment and JSON styles', () => {
    expect(redactSecrets('api_token: hunter2')).toBe('api_token: [REDACTED]');
    expect(redactSecrets('GITHUB_TOKEN=abc123')).toBe('GITHUB_TOKEN=[REDACTED]');
    expect(redactSecrets('password = "correct horse"')).toBe('password = [REDACTED]');
    expect(redactSecrets('{"api_key": "abc"}')).toBe('{"api_key": [REDACTED]}');
  });

  it('redacts bearer values, provider token prefixes, JWTs and private key blocks', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----';
    const text = [
      'Authorization: Bearer abcdef123456',
      'ghp_abcdefghijklmnopqrstuvwxyz0123',
      'AKIAABCDEFGHIJKLMNOP',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123',
      pem,
    ].join('\n');

    const redacted = redactSecrets(text);

    expect(redacted).not.toContain('abcdef123456');
    expect(redacted).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123');
    expect(redacted).not.toContain('AKIAABCDEFGHIJKLMNOP');
    expect(redacted).not.toContain('signature123');
    expect(redacted).not.toContain('MIIEvQIBADANBg');
    expect(redacted).toContain('[REDACTED]');
  });

  it('leaves ordinary prose and numbers unchanged', () => {
    expect(redactSecrets('the bundle is 120 bytes; scenario S1.1.1 passed')).toBe(
      'the bundle is 120 bytes; scenario S1.1.1 passed',
    );
  });
});
