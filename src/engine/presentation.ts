/**
 * The sole pattern-based secret redaction. Pure: no I/O, clock or randomness, so engine, bundles and
 * tools can all depend on it. Known environment values are handled separately at the runner boundary.
 */

const REDACTED = '[REDACTED]';

/** Pattern order matters: private key blocks first, so their bodies never reach the assignment rule. */
const REDACTION_RULES: readonly { readonly pattern: RegExp; readonly replacement: string }[] = [
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: REDACTED,
  },
  {
    pattern:
      /([\w-]*(?:token|secret|passw(?:or)?d|credential|api[_-]?key)[\w-]*["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
    replacement: `$1${REDACTED}`,
  },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, replacement: `Bearer ${REDACTED}` },
  {
    pattern:
      /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,})\b/g,
    replacement: REDACTED,
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
    replacement: REDACTED,
  },
];

/** Replaces secret-looking values with `[REDACTED]`, keeping the names that show what was there. */
export function redactSecrets(text: string): string {
  return REDACTION_RULES.reduce(
    (redacted, rule) => redacted.replace(rule.pattern, rule.replacement),
    text,
  );
}
