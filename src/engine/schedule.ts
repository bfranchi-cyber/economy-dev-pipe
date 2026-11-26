import { posix } from 'node:path';
import { PlanSchema, type Goal, type Plan } from './schemas.js';

export type ScheduleResult = {
  waves: string[][];
  warnings: string[];
  error?: string;
};

export function schedulePlan(plan: Plan, treePaths: readonly string[]): ScheduleResult {
  const goals = [...PlanSchema.parse(plan).goals].sort(compareGoals);
  const byId = new Map(goals.map((goal) => [goal.id, goal]));
  const invalidDependency = getUnknownDependencies(goals, byId);
  if (invalidDependency.length > 0)
    return { waves: [], warnings: [], error: invalidDependency.join('; ') };
  const cycle = findCycle(goals, byId);
  if (cycle.length > 0)
    return {
      waves: [],
      warnings: [],
      error: `Dependency cycle involves Goals ${cycle.join(', ')}.`,
    };
  return buildWaves(goals, treePaths);
}

function compareGoals(left: Goal, right: Goal): number {
  return left.id.localeCompare(right.id);
}

function getUnknownDependencies(goals: readonly Goal[], byId: ReadonlyMap<string, Goal>): string[] {
  return goals.flatMap((goal) =>
    goal.depends_on
      .filter((id) => !byId.has(id))
      .map((id) => `${goal.id} depends on unknown Goal ${id}`),
  );
}

function buildWaves(goals: readonly Goal[], treePaths: readonly string[]): ScheduleResult {
  const remaining = new Map(goals.map((goal) => [goal.id, goal]));
  const completed = new Set<string>();
  const waves: string[][] = [];
  const warnings = new Set<string>();
  while (remaining.size > 0) {
    const ready = [...remaining.values()].filter((goal) =>
      goal.depends_on.every((id) => completed.has(id)),
    );
    const wave = selectNonOverlapping(ready, treePaths, warnings);
    waves.push(wave.map(({ id }) => id));
    wave.forEach(({ id }) => {
      remaining.delete(id);
      completed.add(id);
    });
  }
  return { waves, warnings: [...warnings] };
}

function selectNonOverlapping(
  ready: readonly Goal[],
  treePaths: readonly string[],
  warnings: Set<string>,
): Goal[] {
  const selected: Goal[] = [];
  for (const candidate of ready) {
    const conflicts = selected.filter((goal) => areConflicting(goal, candidate, treePaths));
    conflicts.forEach((goal) => warnings.add(overlapWarning(goal, candidate)));
    if (conflicts.length === 0) selected.push(candidate);
  }
  return selected;
}

function areConflicting(left: Goal, right: Goal, treePaths: readonly string[]): boolean {
  return (
    left.parallel_group === right.parallel_group && overlaps(left.files, right.files, treePaths)
  );
}

function overlapWarning(left: Goal, right: Goal): string {
  return `Goals ${left.id} and ${right.id} overlap in parallel group ${left.parallel_group}; they run in sequential Waves.`;
}

function findCycle(goals: readonly Goal[], byId: ReadonlyMap<string, Goal>): string[] {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];
  const visit = (id: string): string[] => {
    if (visiting.has(id)) return stack.slice(stack.indexOf(id));
    if (visited.has(id)) return [];
    visiting.add(id);
    stack.push(id);
    for (const dependency of byId.get(id)?.depends_on ?? []) {
      const cycle = visit(dependency);
      if (cycle.length > 0) return cycle;
    }
    stack.pop();
    visiting.delete(id);
    visited.add(id);
    return [];
  };
  for (const { id } of goals) {
    const cycle = visit(id);
    if (cycle.length > 0) return cycle.sort((left, right) => left.localeCompare(right));
  }
  return [];
}

function overlaps(
  leftGlobs: readonly string[],
  rightGlobs: readonly string[],
  treePaths: readonly string[],
): boolean {
  const candidates = new Set(treePaths.map(normalizePath));
  [...leftGlobs, ...rightGlobs]
    .filter(isLiteralPath)
    .forEach((path) => candidates.add(normalizePath(path)));
  return [...candidates].some(
    (path) => matchesAny(path, leftGlobs) && matchesAny(path, rightGlobs),
  );
}

function isLiteralPath(path: string): boolean {
  return !/[*?[]/.test(path);
}

function matchesAny(path: string, globs: readonly string[]): boolean {
  return globs.some((glob) => posix.matchesGlob(path, normalizePath(glob)));
}

function normalizePath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//, '');
}
