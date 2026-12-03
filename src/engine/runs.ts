import type { Effect, Run, Stage, State } from './schemas.js';

/** The only active-Run authority: `state.runs`, keyed by each Run's own id. */
export type RunMap = State['runs'];

export function runById(runs: RunMap, runId: string): Run | undefined {
  return Object.values(runs).find((run) => run.id === runId);
}

export function withoutRuns(runs: RunMap, shouldRemove: (run: Run) => boolean): RunMap {
  return Object.fromEntries(Object.entries(runs).filter(([, run]) => !shouldRemove(run)));
}

/** A Stage that ends takes its own Runs with it; Runs of other Stages stay active. */
export function withoutStageRuns(runs: RunMap, stage: Stage): RunMap {
  return withoutRuns(runs, (run) => run.stage === stage);
}

/** Adds every Run a Persona dispatch effect issues, keyed by its id. */
export function withIssuedRuns(runs: RunMap, effects: readonly Effect[]): RunMap {
  return effects.reduce<RunMap>(
    (next, effect) =>
      effect.type === 'run_persona' ? { ...next, [effect.run.id]: effect.run } : next,
    runs,
  );
}
