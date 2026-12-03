import { fail, ok, type GoalPhase, type ToolEnvelope } from '../engine/schemas.js';
import type { Persona } from '../workspace/personas.js';
import { BUDGET_TOKENS, estimateTokens, truncateToTokens } from './budget.js';
import { redactSecrets } from '../engine/presentation.js';
import { presentBounded, untrustedBlock } from './present.js';
import { findBundleRecipe, type BundleSource } from './recipes.js';

/** The raw text each slot is built from. The caller supplies it; the builder never reads files. */
export interface BundleInputs {
  readonly goalSection?: string;
  readonly ticket?: string;
  readonly spec?: string;
  readonly handoff?: string;
  readonly testOutput?: string;
  readonly changedFiles?: string;
  readonly reviewBundle?: string;
  /** Every Reviewer result with the Goal it covers, rendered by the caller; the Synthesizer's only work input. */
  readonly reviewerResults?: string;
  readonly projectContext?: string;
  readonly preferencesPitfalls?: readonly string[];
  readonly memlog?: readonly string[];
}

export interface BuildBundleInput {
  readonly persona: Persona;
  readonly phase: GoalPhase | null;
  /** The composed base and Persona prompt (`composeFramework`). */
  readonly framework: string;
  readonly inputs: BundleInputs;
  /** The cap on each work slot (Goal section, diff, test output), set from configuration. */
  readonly workBudgetTokens: number;
}

export interface BundleSection {
  readonly source: 'framework' | BundleSource;
  readonly estimatedTokens: number;
  readonly truncated: boolean;
}

export interface BuiltBundle {
  readonly text: string;
  readonly estimatedTokens: number;
  readonly sections: readonly BundleSection[];
  /** One line per truncated Context Slice, in the fixed truncation order, for the caller to write to the Memlog. */
  readonly warnings: readonly string[];
}

type ContextSource = 'projectContext' | 'preferencesPitfalls' | 'memlog';
type WorkSource = Exclude<BundleSource, ContextSource>;
type SectionSource = 'framework' | BundleSource;

interface Rendered {
  readonly source: SectionSource;
  readonly body: string;
  readonly truncated: boolean;
  readonly warning?: string;
}

const HEADINGS: Readonly<Record<SectionSource, string>> = {
  framework: 'Framework',
  goalSection: 'Goal section',
  ticket: 'Ticket',
  spec: 'Spec',
  handoff: 'Handoff',
  testOutput: 'Test output',
  changedFiles: 'Changed files',
  reviewBundle: 'Review bundle',
  reviewerResults: 'Reviewer results',
  projectContext: 'Project context',
  preferencesPitfalls: 'Preferences and pitfalls',
  memlog: 'Memlog',
};

/** Work text from outside the workspace: delimited, so a prompt names it as data. */
const UNTRUSTED: ReadonlySet<WorkSource> = new Set([
  'ticket',
  'spec',
  'handoff',
  'testOutput',
  'changedFiles',
  'reviewBundle',
  'reviewerResults',
]);

/** Absent entries mean "no history yet", not a missing input. */
const OPTIONAL: ReadonlySet<BundleSource> = new Set(['preferencesPitfalls', 'memlog']);

export function buildBundle(input: BuildBundleInput): ToolEnvelope<BuiltBundle> {
  const recipe = findBundleRecipe(input.persona.id, input.phase);
  if (recipe === undefined) {
    return fail({
      code: 'E_BAD_INPUT',
      message: `no bundle recipe for persona ${input.persona.id} at phase ${input.phase ?? 'none'}`,
    });
  }
  const refusal = refuseUnbuildable(input, recipe.sources);
  if (refusal !== undefined) return refusal;
  return ok(assemble(input, recipe.sources));
}

/** Refuses a framework over budget or a required input that is missing; nothing is truncated silently. */
function refuseUnbuildable(
  input: BuildBundleInput,
  sources: readonly BundleSource[],
): ToolEnvelope<never> | undefined {
  const frameworkTokens = estimateTokens(redactSecrets(input.framework));
  if (frameworkTokens > BUDGET_TOKENS.framework) {
    return fail({
      code: 'E_CONFIG_INVALID',
      message: `framework prompt for ${input.persona.id} is ${frameworkTokens} tokens, over the ${BUDGET_TOKENS.framework}-token budget`,
    });
  }
  const missing = sources.find(
    (source) => !OPTIONAL.has(source) && input.inputs[source] === undefined,
  );
  if (missing !== undefined) {
    return fail({
      code: 'E_BAD_INPUT',
      message: `bundle for ${input.persona.id} needs input ${missing}`,
    });
  }
  return undefined;
}

function assemble(input: BuildBundleInput, sources: readonly BundleSource[]): BuiltBundle {
  // Context slices are rendered in the fixed truncation order, so their warnings come out in that order too.
  const context: Record<ContextSource, Rendered> = {
    memlog: renderEntries('memlog', input.inputs.memlog ?? []),
    preferencesPitfalls: renderEntries(
      'preferencesPitfalls',
      input.inputs.preferencesPitfalls ?? [],
    ),
    projectContext: renderProjectContext(input.inputs.projectContext ?? ''),
  };
  const sections: Rendered[] = [
    { source: 'framework', body: redactSecrets(input.framework), truncated: false },
    ...sources.map((source) => renderSource(source, input, context)),
  ];
  const included = (slice: Rendered): boolean =>
    sections.some((section) => section.source === slice.source);
  const warnings = [context.memlog, context.preferencesPitfalls, context.projectContext]
    .filter(included)
    .flatMap((slice) => (slice.warning === undefined ? [] : [slice.warning]));
  const text = [
    ...sections.map((section) => `## ${HEADINGS[section.source]}\n${section.body}`),
    mandatedTail(input.persona),
  ].join('\n\n');

  return {
    text,
    estimatedTokens: estimateTokens(text),
    sections: sections.map((section) => ({
      source: section.source,
      estimatedTokens: estimateTokens(section.body),
      truncated: section.truncated,
    })),
    warnings,
  };
}

function renderSource(
  source: BundleSource,
  input: BuildBundleInput,
  context: Record<ContextSource, Rendered>,
): Rendered {
  if (isContextSource(source)) return context[source];
  const text = input.inputs[source] ?? '';
  const bounded = presentBounded(text, input.workBudgetTokens);
  const body = UNTRUSTED.has(source) ? untrustedBlock(source, bounded.text) : bounded.text;
  return { source, body, truncated: bounded.truncated };
}

function renderProjectContext(text: string): Rendered {
  const bounded = presentBounded(text, BUDGET_TOKENS.projectContext);
  return {
    source: 'projectContext',
    body: bounded.text,
    truncated: bounded.truncated,
    warning: bounded.truncated
      ? truncationWarning('projectContext', 0, BUDGET_TOKENS.projectContext)
      : undefined,
  };
}

/** Drops the oldest entries until the slice fits; a single oversized entry is then cut from the head. */
export function renderEntries(
  source: 'memlog' | 'preferencesPitfalls',
  entries: readonly string[],
): Rendered {
  const cap = BUDGET_TOKENS[source];
  const redacted = entries.map(redactSecrets);
  let kept = redacted;
  while (kept.length > 1 && estimateTokens(kept.join('\n')) > cap) kept = kept.slice(1);
  const bounded = truncateToTokens(kept.join('\n'), cap, 'head');
  const dropped = redacted.length - kept.length;
  const truncated = dropped > 0 || bounded.truncated;
  return {
    source,
    body: bounded.text,
    truncated,
    warning: truncated ? truncationWarning(source, dropped, cap) : undefined,
  };
}

function truncationWarning(source: ContextSource, dropped: number, cap: number): string {
  const detail = dropped > 0 ? ` (dropped ${dropped} oldest entries)` : '';
  return `${source} truncated to fit ${cap} tokens${detail}`;
}

/** The last tasks every Run must perform, in this order; commit only for Personas that can commit. */
function mandatedTail(persona: Persona): string {
  const tasks = persona.tools.includes('commit_prepare')
    ? ['commit_prepare (on success)', 'run_report']
    : ['run_report'];
  return ['## Mandated last tasks', ...tasks.map((task, index) => `${index + 1}. ${task}`)].join(
    '\n',
  );
}

function isContextSource(source: BundleSource): source is ContextSource {
  return source === 'projectContext' || source === 'preferencesPitfalls' || source === 'memlog';
}
