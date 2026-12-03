/**
 * The one rule for a Scenario's effective expectation under a human override (FR18). Triage, the Goal section
 * of an Input Bundle and the Gate decision all read this module, so the rule is never copied. The Plan is
 * never edited: an override is a record, and the effective expectation is derived from it.
 */
import type { Override } from './schemas.js';

export type Expectation = 'new' | 'change' | 'existing';

/** The record's overrides keyed by Scenario id. */
export type Overrides = Readonly<Record<string, Override | undefined>>;

/**
 * The effective expectation a human continue may record for one triage finding, from its actual outcome:
 * - passed_unexpectedly (a new or change Scenario whose test passes): `existing`, the behaviour already holds;
 * - existing_failed (an existing Scenario whose test fails on an assertion): `new`, the behaviour is new, so
 *   a failing assertion is the expected Red.
 * Every other finding is non-waivable (undefined): a missing test, a test that did not run, a file-level
 * anomaly. Waiving those would drop the coverage the trace requires, so their continue is refused.
 */
export function waivedExpectation(problem: string): Expectation | undefined {
  if (problem === 'passed_unexpectedly') return 'existing';
  if (problem === 'existing_failed') return 'new';
  return undefined;
}

/** The expectation a Scenario is triaged and presented with: its override when one exists, else its Plan tag. */
export function effectiveExpectation(
  scenario: { readonly id: string; readonly tag: Expectation },
  overrides: Overrides,
): Expectation {
  return overrides[scenario.id]?.effective_expectation ?? scenario.tag;
}

/** A note saying a Scenario carries an override, and which GateRecord made it; undefined when it has none. */
export function overrideNote(
  scenario: { readonly id: string; readonly tag: Expectation },
  overrides: Overrides,
): string | undefined {
  const override = overrides[scenario.id];
  if (override === undefined) return undefined;
  return `override: effective ${override.effective_expectation} (planned ${scenario.tag}) by ${override.gate_record_id} for ${override.problem}`;
}
