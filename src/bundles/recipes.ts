import type { GoalPhase } from '../engine/schemas.js';

/** Every slot an Input Bundle can carry. The Plan is never a slot: only the current Goal section is. */
export type BundleSource =
  | 'goalSection'
  | 'ticket'
  | 'spec'
  | 'handoff'
  | 'testOutput'
  | 'changedFiles'
  | 'reviewBundle'
  | 'reviewerResults'
  | 'projectContext'
  | 'preferencesPitfalls'
  | 'memlog';

/** A declarative recipe: the slots one Persona at one phase receives, in order. */
export interface BundleRecipe {
  readonly persona: string;
  readonly phase: GoalPhase | null;
  readonly sources: readonly BundleSource[];
}

export const BUNDLE_RECIPES: readonly BundleRecipe[] = [
  {
    persona: 'intake',
    phase: null,
    sources: ['ticket', 'projectContext', 'preferencesPitfalls', 'memlog'],
  },
  {
    persona: 'planner',
    phase: null,
    sources: ['spec', 'projectContext', 'preferencesPitfalls', 'memlog'],
  },
  {
    persona: 'implementer',
    phase: 'red',
    // testOutput carries a wrong-reason retry's failure, so the Red Persona sees what it must fix.
    sources: ['goalSection', 'testOutput', 'projectContext', 'preferencesPitfalls', 'memlog'],
  },
  {
    persona: 'implementer',
    phase: 'green',
    sources: ['goalSection', 'testOutput', 'projectContext', 'preferencesPitfalls', 'memlog'],
  },
  {
    persona: 'refactorer',
    phase: 'refactor',
    sources: ['goalSection', 'changedFiles', 'testOutput'],
  },
  {
    persona: 'escalation',
    phase: null,
    sources: ['handoff', 'projectContext', 'preferencesPitfalls'],
  },
  { persona: 'reviewer', phase: null, sources: ['reviewBundle'] },
  { persona: 'synthesizer', phase: null, sources: ['reviewerResults', 'memlog'] },
  {
    persona: 'walkthrough',
    phase: null,
    sources: ['spec', 'changedFiles', 'projectContext'],
  },
  { persona: 'curator', phase: null, sources: ['memlog', 'preferencesPitfalls'] },
];

export function findBundleRecipe(
  persona: string,
  phase: GoalPhase | null,
): BundleRecipe | undefined {
  return BUNDLE_RECIPES.find((recipe) => recipe.persona === persona && recipe.phase === phase);
}
