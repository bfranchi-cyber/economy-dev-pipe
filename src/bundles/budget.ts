/** Token estimates are UTF-8 bytes divided by this, everywhere: generator, runtime and tests (AD-11). */
const BYTES_PER_TOKEN = 4;

/** NFR-10 budgets: framework text per step, and each Context Slice. */
export const BUDGET_TOKENS = {
  framework: 3000,
  projectContext: 800,
  preferencesPitfalls: 600,
  memlog: 600,
} as const;

/** The three Context Slices together; NFR-10 caps them at 2K tokens per step. */
export const CONTEXT_SLICE_TOKENS =
  BUDGET_TOKENS.projectContext + BUDGET_TOKENS.preferencesPitfalls + BUDGET_TOKENS.memlog;

/** Bytes kept free for the truncation marker so kept text plus marker never exceeds the budget. */
const MARKER_RESERVE_BYTES = 80;

export interface TruncateResult {
  readonly text: string;
  readonly truncated: boolean;
  readonly omittedLines: number;
  readonly omittedBytes: number;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

export function estimateTokens(text: string): number {
  return Math.ceil(byteLength(text) / BYTES_PER_TOKEN);
}

/**
 * Bounds `text` to `maxTokens`, keeping whole code points from the `head` or the `tail`.
 * The marker names the omitted lines and bytes so a reader knows something was cut.
 */
export function truncateToTokens(
  text: string,
  maxTokens: number,
  keep: 'head' | 'tail',
): TruncateResult {
  const limitBytes = maxTokens * BYTES_PER_TOKEN;
  if (byteLength(text) <= limitBytes) {
    return { text, truncated: false, omittedLines: 0, omittedBytes: 0 };
  }

  const keptBytes = limitBytes - MARKER_RESERVE_BYTES;
  const kept = keep === 'head' ? takePrefix(text, keptBytes) : takeSuffix(text, keptBytes);
  const omitted =
    keep === 'head' ? text.slice(kept.length) : text.slice(0, text.length - kept.length);
  const omittedLines = lineCount(omitted);
  const omittedBytes = byteLength(omitted);
  const marker = `[truncated: ${omittedLines} lines, ${omittedBytes} bytes omitted]`;
  const bounded = keep === 'head' ? `${kept}\n${marker}` : `${marker}\n${kept}`;
  return { text: bounded, truncated: true, omittedLines, omittedBytes };
}

function takePrefix(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    bytes += byteLength(character);
    if (bytes > maxBytes) break;
    end += character.length;
  }
  return text.slice(0, end);
}

function takeSuffix(text: string, maxBytes: number): string {
  let bytes = 0;
  let start = text.length;
  for (const character of [...text].reverse()) {
    bytes += byteLength(character);
    if (bytes > maxBytes) break;
    start -= character.length;
  }
  return text.slice(start);
}

function lineCount(text: string): number {
  if (text === '') return 0;
  return text.replace(/\n$/, '').split('\n').length;
}
