import { parse, stringify } from 'yaml';
import {
  CorrectCourseSchema,
  PatchPlanSchema,
  PlanSchema,
  SpecSchema,
  type CorrectCourse,
  type Goal,
  type PatchPlan,
  type Plan,
  type Spec,
} from './schemas.js';

export type DocumentProblem = { path: string; message: string };
export type AssumptionDecision =
  { decision: 'accept' } | { decision: 'remove' } | { decision: 'edit'; text: string };

function problemsFrom(error: {
  issues: { path: PropertyKey[]; message: string }[];
}): DocumentProblem[] {
  return error.issues.map(({ path, message }) => ({ path: path.map(String).join('.'), message }));
}

function validate<T>(
  schema: {
    safeParse(
      value: unknown,
    ):
      | { success: true; data: T }
      | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
  },
  value: unknown,
): DocumentProblem[] {
  const result = schema.safeParse(value);
  return result.success ? [] : problemsFrom(result.error);
}

function renderDocument(title: string, value: unknown): string {
  return `# ${title}\n\n\`\`\`yaml\n${stringify(value)}\`\`\`\n`;
}

function parseDocument(markdown: string): unknown {
  const blocks = [...markdown.matchAll(/```yaml\s*\n([\s\S]*?)\n```/g)];
  if (blocks.length !== 1)
    throw new Error(`Expected exactly one fenced yaml block; found ${blocks.length}.`);
  return parse(blocks[0]?.[1] ?? '');
}

export function renderSpec(spec: Spec): string {
  return renderDocument('Requirements', SpecSchema.parse(spec));
}

export function parseSpec(markdown: string): Spec {
  return SpecSchema.parse(parseDocument(markdown));
}

export function validateSpec(value: unknown): DocumentProblem[] {
  return validate(SpecSchema, value);
}

export function resolveAssumptions(
  spec: Spec,
  decisions: Record<string, AssumptionDecision>,
): Spec {
  const available = new Set(spec.acs.map(({ id }) => id));
  const unknown = Object.keys(decisions).filter((id) => !available.has(id));
  if (unknown.length > 0)
    throw new Error(`Unknown Acceptance Criterion: ${unknown.sort().join(', ')}.`);
  const acs = spec.acs.flatMap((ac) => {
    const resolution = decisions[ac.id];
    if (!resolution) return [ac];
    if (ac.source[0] !== 'assumption') throw new Error(`${ac.id} is not an unresolved assumption.`);
    if (resolution.decision === 'remove') return [];
    if (resolution.decision === 'accept')
      return [{ ...ac, source: ['assumption_accepted'] as ['assumption_accepted'] }];
    return [{ ...ac, then: resolution.text, source: ['user'] as ['user'] }];
  });
  return SpecSchema.parse({ ...spec, acs });
}

export function unresolvedAssumptions(spec: Spec): Spec['acs'] {
  return spec.acs.filter(({ source }) => source[0] === 'assumption');
}

export function renderPlan(plan: Plan): string {
  return renderDocument('Plan', PlanSchema.parse(plan));
}

export function parsePlan(markdown: string): Plan {
  return PlanSchema.parse(parseDocument(markdown));
}

export function validatePlan(value: unknown, spec: Spec): DocumentProblem[] {
  const problems = validate(PlanSchema, value);
  if (problems.length > 0 || !isPlan(value)) return problems;
  const goalIds = new Set(value.goals.map(({ id }) => id));
  const specIds = new Set(spec.acs.map(({ id }) => id));
  const covered = new Set<string>();
  value.goals.forEach((goal, goalIndex) => {
    goal.acs.forEach((id) => {
      covered.add(id);
      if (!specIds.has(id))
        problems.push({
          path: `goals.${goalIndex}.acs`,
          message: `Unknown Acceptance Criterion ${id}.`,
        });
    });
    goal.depends_on.forEach((id) => {
      if (!goalIds.has(id))
        problems.push({ path: `goals.${goalIndex}.depends_on`, message: `Unknown Goal ${id}.` });
    });
    goal.items.forEach((item, itemIndex) =>
      item.scenarios.forEach((scenario, scenarioIndex) => {
        if (scenario.assertion.trim().length === 0) {
          problems.push({
            path: `goals.${goalIndex}.items.${itemIndex}.scenarios.${scenarioIndex}.assertion`,
            message: 'Scenario requires an observable assertion.',
          });
        }
      }),
    );
  });
  spec.acs.forEach(({ id }) => {
    if (!covered.has(id))
      problems.push({
        path: 'goals',
        message: `Acceptance Criterion ${id} is not covered by any Goal.`,
      });
  });
  return problems;
}

export function renderPatchPlan(patch: PatchPlan): string {
  return renderDocument('Patch Plan', PatchPlanSchema.parse(patch));
}

export function parsePatchPlan(markdown: string): PatchPlan {
  return PatchPlanSchema.parse(parseDocument(markdown));
}

export function validatePatchPlan(value: unknown, plan: Plan): DocumentProblem[] {
  const problems = validate(PatchPlanSchema, value);
  if (problems.length > 0 || !isPatchPlan(value)) return problems;
  const goalById = new Map(plan.goals.map((goal) => [goal.id, goal]));
  const addedGoals = new Set<string>();
  value.add.goals.forEach((goal, index) => {
    if (goalById.has(goal.id) || addedGoals.has(goal.id)) {
      problems.push({
        path: `add.goals.${index}.id`,
        message: `Goal ${goal.id} already exists; Patch Plans cannot renumber or replace Goals.`,
      });
    }
    addedGoals.add(goal.id);
    if (goal.depends_on.some((id) => !goalById.has(id) && !addedGoals.has(id))) {
      problems.push({
        path: `add.goals.${index}.depends_on`,
        message:
          'Added Goal references a Goal that does not exist in the Current Plan or Patch Plan.',
      });
    }
  });
  value.change.goals.forEach((change, index) => {
    const existing = goalById.get(change.id);
    if (!existing)
      problems.push({
        path: `change.goals.${index}.id`,
        message: `Goal ${change.id} does not exist; Patch Plans cannot rename Goals.`,
      });
    else if (existing.status === 'done')
      problems.push({
        path: `change.goals.${index}`,
        message: `Goal ${change.id} is done and cannot be changed.`,
      });
  });
  const targetGoals = new Set([...goalById.keys(), ...addedGoals]);
  [...value.add.scenarios, ...value.change.scenarios].forEach((scenario, index) => {
    const target = scenarioTarget(scenario.id);
    if (!target || !targetGoals.has(target.goal)) {
      problems.push({
        path: `scenarios.${index}.id`,
        message: `Scenario ${scenario.id} refers to an unknown Goal.`,
      });
      return;
    }
    const goal = goalById.get(target.goal) ?? value.add.goals.find(({ id }) => id === target.goal);
    const hasItem =
      goal?.items.some(({ id }) => id === target.item) ||
      value.add.items.some(({ id }) => id === target.item);
    if (!hasItem)
      problems.push({
        path: `scenarios.${index}.id`,
        message: `Scenario ${scenario.id} refers to an unknown Checklist Item.`,
      });
    if (goal?.status === 'done')
      problems.push({
        path: `scenarios.${index}.id`,
        message: `Goal ${target.goal} is done and cannot be changed.`,
      });
  });
  value.change.items.forEach((change, index) => {
    const matches = plan.goals.filter((goal) => goal.items.some(({ id }) => id === change.id));
    if (matches.length !== 1)
      problems.push({
        path: `change.items.${index}.id`,
        message: `Checklist Item ${change.id} must identify exactly one existing Goal item.`,
      });
    else if (matches[0]?.status === 'done')
      problems.push({
        path: `change.items.${index}.id`,
        message: `Goal ${matches[0].id} is done and cannot be changed.`,
      });
  });
  const allScenarioIds = plan.goals.flatMap(({ items }) =>
    items.flatMap(({ scenarios }) => scenarios.map(({ id }) => id)),
  );
  const addedScenarioIds = value.add.scenarios.map(({ id }) => id);
  const changedScenarioIds = new Set(value.change.scenarios.map(({ id }) => id));
  const effectiveScenarioIds = allScenarioIds
    .filter((id) => !changedScenarioIds.has(id))
    .concat(addedScenarioIds);
  if (new Set(effectiveScenarioIds).size !== effectiveScenarioIds.length) {
    problems.push({
      path: 'add.scenarios',
      message: 'Patch Plan duplicates an existing Scenario id.',
    });
  }
  return problems;
}

export function currentPlan(plan: Plan, patches: readonly PatchPlan[]): Plan {
  return patches.reduce(
    (current, patch) => applyPatch(current, PatchPlanSchema.parse(patch)),
    PlanSchema.parse(plan),
  );
}

export function renderCorrectCourse(correctCourse: CorrectCourse): string {
  return renderDocument('Correct-Course Proposal', CorrectCourseSchema.parse(correctCourse));
}

export function parseCorrectCourse(markdown: string): CorrectCourse {
  return CorrectCourseSchema.parse(parseDocument(markdown));
}

export function validateCorrectCourse(value: unknown, plan: Plan, spec: Spec): DocumentProblem[] {
  const problems = validate(CorrectCourseSchema, value);
  if (problems.length > 0 || !isCorrectCourse(value)) return problems;
  const goalIds = new Set(plan.goals.map(({ id }) => id));
  const acIds = new Set(spec.acs.map(({ id }) => id));
  value.affected.forEach((id, index) => {
    if (!goalIds.has(id) && !acIds.has(id))
      problems.push({
        path: `affected.${index}`,
        message: `Unknown affected Goal or Acceptance Criterion ${id}.`,
      });
  });
  return problems;
}

function scenarioTarget(id: string): { goal: string; item: string } | undefined {
  const match = /^S(\d+)\.(\d+)\.\d+$/.exec(id);
  return match ? { goal: `G${match[1]}`, item: match[2] ?? '' } : undefined;
}

function applyPatch(plan: Plan, patch: PatchPlan): Plan {
  const goals = plan.goals.map((goal) => ({
    ...goal,
    acs: [...goal.acs],
    depends_on: [...goal.depends_on],
    files: [...goal.files],
    items: goal.items.map((item) => ({ ...item, scenarios: [...item.scenarios] })),
  }));
  patch.change.goals.forEach((change) => {
    const index = goals.findIndex(({ id }) => id === change.id);
    const current = goals[index];
    if (current) goals[index] = { ...current, ...change } as Goal;
  });
  patch.add.goals.forEach((goal) =>
    goals.push({
      ...goal,
      acs: [...goal.acs],
      depends_on: [...goal.depends_on],
      files: [...goal.files],
      items: goal.items.map((item) => ({ ...item, scenarios: [...item.scenarios] })),
    }),
  );
  patch.change.items.forEach((change) => {
    goals.forEach((goal) => {
      const index = goal.items.findIndex(({ id }) => id === change.id);
      const current = goal.items[index];
      if (current) goal.items[index] = { ...current, ...change };
    });
  });
  patch.add.items.forEach((item) => {
    const target = item.scenarios
      .map(({ id }) => scenarioTarget(id))
      .find((entry) => entry?.item === item.id);
    const goal = target && goals.find(({ id }) => id === target.goal);
    if (!goal) throw new Error(`Cannot locate Goal for added Checklist Item ${item.id}.`);
    goal.items.push({ ...item, scenarios: [...item.scenarios] });
  });
  patch.add.scenarios.forEach((scenario) => updateScenario(goals, scenario, false));
  patch.change.scenarios.forEach((scenario) => updateScenario(goals, scenario, true));
  return PlanSchema.parse({ goals });
}

function updateScenario(
  goals: Goal[],
  scenario: Goal['items'][number]['scenarios'][number],
  replace: boolean,
): void {
  const target = scenarioTarget(scenario.id);
  const goal = target && goals.find(({ id }) => id === target.goal);
  const item = target && goal?.items.find(({ id }) => id === target.item);
  if (!item) throw new Error(`Cannot locate Checklist Item for Scenario ${scenario.id}.`);
  const index = item.scenarios.findIndex(({ id }) => id === scenario.id);
  if (replace && index < 0) throw new Error(`Cannot change missing Scenario ${scenario.id}.`);
  if (index >= 0 && !replace) throw new Error(`Cannot add existing Scenario ${scenario.id}.`);
  if (index >= 0) item.scenarios[index] = scenario;
  else item.scenarios.push(scenario);
}

function isPlan(value: unknown): value is Plan {
  return PlanSchema.safeParse(value).success;
}

function isPatchPlan(value: unknown): value is PatchPlan {
  return PatchPlanSchema.safeParse(value).success;
}

function isCorrectCourse(value: unknown): value is CorrectCourse {
  return CorrectCourseSchema.safeParse(value).success;
}
