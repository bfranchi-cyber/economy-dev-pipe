/**
 * The Wave arithmetic of the Goal cursor (FR14). The cursor holds every scheduled Goal's status, and `waves` is
 * the schedule; `wave` is the 1-based Wave the cursor serves. Each per-Wave decision reads only that Wave's
 * members, so a Wave a trace gap returns to keeps the progress of the Waves after it.
 */
import type { State } from './schemas.js';

export type Cursor = NonNullable<State['cursor']>;

/** The Goals of the Wave the cursor serves; every Goal when no schedule is recorded. */
export function currentWaveGoals(cursor: Cursor): string[] {
  return cursor.waves?.[cursor.wave - 1] ?? Object.keys(cursor.goals);
}

/** The 1-based Wave that schedules a Goal, or undefined when the schedule does not hold it. */
export function waveOfGoal(cursor: Cursor, goal: string): number | undefined {
  const index = cursor.waves?.findIndex((members) => members.includes(goal)) ?? -1;
  return index < 0 ? undefined : index + 1;
}

/** The 0-based index of the first Wave after the current one that still has a Goal not done, if any. */
export function nextOpenWaveIndex(cursor: Cursor): number | undefined {
  const index = (cursor.waves ?? []).findIndex(
    (members, position) =>
      position >= cursor.wave && members.some((goal) => cursor.goals[goal] !== 'done'),
  );
  return index < 0 ? undefined : index;
}
