import { redactSecrets } from '../engine/presentation.js';
import type { Environment } from './env-profiles.js';

export const TRUNCATION_MARKER = '[truncated]';
export const REDACTED = '[REDACTED]';

/** Shorter values are too likely to match ordinary text to be useful as exact redaction targets. */
const MIN_SECRET_LENGTH = 4;

export interface BoundedText {
  text: string;
  truncated: boolean;
}

/** Keeps text within `limit` characters, marking the cut so a reader knows output was dropped. */
export function boundText(text: string, limit: number): BoundedText {
  if (text.length <= limit) return { text, truncated: false };
  if (limit <= TRUNCATION_MARKER.length) {
    return { text: TRUNCATION_MARKER.slice(0, Math.max(0, limit)), truncated: true };
  }
  return {
    text: text.slice(0, limit - TRUNCATION_MARKER.length) + TRUNCATION_MARKER,
    truncated: true,
  };
}

/**
 * Removes the known secret values of this run exactly, then applies the shared pattern redaction from
 * the engine's presentation module, the single source of credential-shape rules.
 */
export function redactText(text: string, secretValues: readonly string[] = []): string {
  let redacted = text;
  for (const secret of secretValues) {
    if (secret.length >= MIN_SECRET_LENGTH) redacted = redacted.split(secret).join(REDACTED);
  }
  return redactSecrets(redacted);
}

/** Collects the values of secret-like variables: JIRA_*, GITHUB_TOKEN and the configured secret keys. */
export function collectSecretValues(
  environment: Environment,
  configuredSecretKeys: readonly string[] = [],
): string[] {
  const keys = new Set(configuredSecretKeys);
  for (const key of Object.keys(environment)) {
    if (key.startsWith('JIRA_') || key === 'GITHUB_TOKEN') keys.add(key);
  }
  const values = new Set<string>();
  for (const key of keys) {
    const value = environment[key];
    if (value !== undefined && value !== '') values.add(value);
  }
  return [...values];
}
