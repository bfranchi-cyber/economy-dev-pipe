import { describe, expect, it } from 'vitest';
import { required } from '../support/required.js';
import {
  currentPlan,
  parseCorrectCourse,
  parsePatchPlan,
  parsePlan,
  parseSpec,
  renderCorrectCourse,
  renderPatchPlan,
  renderPlan,
  renderSpec,
  resolveAssumptions,
  unresolvedAssumptions,
  validateCorrectCourse,
  validatePatchPlan,
  validatePlan,
  validateSpec,
} from '../../src/engine/docs.js';
import type { CorrectCourse, PatchPlan, Plan, Spec } from '../../src/engine/schemas.js';

const spec: Spec = {
  acs: [
    {
      id: 'AC-1',
      given: 'a guest',
      when: 'signing in',
      then: 'gets a session',
      source: ['description'],
    },
    {
      id: 'AC-2',
      given: 'a user',
      when: 'resetting password',
      then: 'receives a link',
      source: ['assumption'],
    },
  ],
  out_of_scope: ['social sign-in'],
};

const scenario = (id: string, assertion = 'the session cookie exists') => ({
  id,
  tag: 'new' as const,
  given: 'a guest',
  when: 'signing in',
  then: 'gets a session',
  assertion,
});

const plan: Plan = {
  goals: [
    {
      id: 'G1',
      acs: ['AC-1'],
      depends_on: [],
      parallel_group: 'auth',
      files: ['src/auth.ts'],
      items: [{ id: '1', description: 'Add sign-in', scenarios: [scenario('S1.1.1')] }],
      status: 'pending',
    },
    {
      id: 'G2',
      acs: ['AC-2'],
      depends_on: ['G1'],
      parallel_group: 'password',
      files: ['src/password.ts'],
      items: [
        {
          id: '1',
          description: 'Add reset',
          scenarios: [scenario('S2.1.1', 'a reset link is queued')],
        },
      ],
      status: 'pending',
    },
  ],
};

describe('document logic', () => {
  it('round-trips a Spec through Markdown with one validated YAML block', () => {
    const markdown = renderSpec(spec);
    expect(markdown.match(/```yaml/g)).toHaveLength(1);
    expect(parseSpec(markdown)).toEqual(spec);
  });

  it('reports all schema problems instead of stopping at the first', () => {
    const problems = validateSpec({ acs: [{ id: 'bad', source: ['unknown'] }], out_of_scope: [] });
    expect(problems.length).toBeGreaterThan(2);
    expect(problems.map(({ path }) => path)).toContain('acs.0.given');
    expect(problems.map(({ path }) => path)).toContain('acs.0.when');
    expect(problems.map(({ path }) => path)).toContain('acs.0.then');
  });

  it('accepts, removes and edits assumptions and refuses decisions for unknown ACs', () => {
    const resolved = resolveAssumptions(spec, {
      'AC-2': { decision: 'accept' },
    });
    expect(resolved.acs[1]?.source).toEqual(['assumption_accepted']);
    expect(
      resolveAssumptions(spec, { 'AC-2': { decision: 'remove' } }).acs.map(({ id }) => id),
    ).toEqual(['AC-1']);
    expect(
      resolveAssumptions(spec, {
        'AC-2': { decision: 'edit', text: 'The user confirms reset by email.' },
      }).acs[1],
    ).toMatchObject({ then: 'The user confirms reset by email.', source: ['user'] });
    expect(() => resolveAssumptions(spec, { 'AC-404': { decision: 'accept' } })).toThrow(/AC-404/);
  });

  it('lists only unresolved assumptions', () => {
    expect(unresolvedAssumptions(spec).map(({ id }) => id)).toEqual(['AC-2']);
    expect(
      unresolvedAssumptions(resolveAssumptions(spec, { 'AC-2': { decision: 'accept' } })),
    ).toEqual([]);
  });

  it('checks Plan coverage, references, nonempty Scenarios and observable assertions', () => {
    expect(
      validatePlan({ goals: [required(plan.goals[0], 'the first Goal')] }, spec).map(
        ({ message }) => message,
      ),
    ).toEqual(expect.arrayContaining([expect.stringContaining('AC-2')]));
    const badPlan: Plan = {
      goals: [
        {
          ...required(plan.goals[0], 'the first Goal'),
          acs: ['AC-404'],
          depends_on: ['G404'],
          items: [
            { id: '1', description: 'Missing scenario', scenarios: [scenario('S1.1.1', ' ')] },
          ],
        },
      ],
    };
    const problems = validatePlan(badPlan, spec);
    expect(problems.map(({ message }) => message)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('AC-404'),
        expect.stringContaining('G404'),
        expect.stringContaining('assertion'),
      ]),
    );
    expect(
      validatePlan(
        {
          goals: [
            {
              ...required(plan.goals[0], 'the first Goal'),
              items: [{ id: '1', description: 'Empty', scenarios: [] }],
            },
          ],
        },
        spec,
      ).some(({ path }) => path.includes('scenarios')),
    ).toBe(true);
  });

  it('round-trips Plans, Patch Plans and Correct-Course documents', () => {
    expect(parsePlan(renderPlan(plan))).toEqual(plan);
    const patch = emptyPatch();
    expect(parsePatchPlan(renderPatchPlan(patch))).toEqual(patch);
    const proposal: CorrectCourse = {
      affected: ['AC-1', 'G1'],
      evidence: 'CI reproduced a regression.',
      change: 'Revise sign-in validation.',
    };
    expect(parseCorrectCourse(renderCorrectCourse(proposal))).toEqual(proposal);
  });

  it('accepts additions and changes to unfinished Goals, but forbids deletion, renumbering and done-Goal edits', () => {
    const patch: PatchPlan = {
      add: {
        goals: [
          {
            id: 'G3',
            acs: ['AC-1'],
            depends_on: ['G2'],
            parallel_group: 'auth',
            files: ['src/audit.ts'],
            items: [],
            status: 'pending',
          },
        ],
        items: [{ id: '2', description: 'Audit reset', scenarios: [scenario('S2.2.1')] }],
        scenarios: [scenario('S1.1.2', 'a failure is rejected')],
      },
      change: { goals: [{ id: 'G1', files: ['src/authentication.ts'] }], items: [], scenarios: [] },
    };
    expect(validatePatchPlan(patch, plan)).toEqual([]);

    const unknownGoal: PatchPlan = {
      ...emptyPatch(),
      change: { goals: [{ id: 'G9', files: ['src/new.ts'] }], items: [], scenarios: [] },
    };
    expect(validatePatchPlan(unknownGoal, plan).some(({ message }) => /G9/.test(message))).toBe(
      true,
    );
    const attemptedDeletion = {
      ...emptyPatch(),
      remove: { goals: ['G1'] },
    } as unknown as PatchPlan;
    expect(validatePatchPlan(attemptedDeletion, plan).length).toBeGreaterThan(0);
    const donePlan: Plan = {
      goals: plan.goals.map((goal) => (goal.id === 'G1' ? { ...goal, status: 'done' } : goal)),
    };
    expect(
      validatePatchPlan(
        {
          ...emptyPatch(),
          change: { goals: [{ id: 'G1', files: ['src/new.ts'] }], items: [], scenarios: [] },
        },
        donePlan,
      ).some(({ message }) => message.toLowerCase().includes('done')),
    ).toBe(true);
    const renameExisting: PatchPlan = {
      ...emptyPatch(),
      change: { goals: [{ id: 'G9', files: ['src/renamed.ts'] }], items: [], scenarios: [] },
    };
    expect(
      validatePatchPlan(renameExisting, plan).some(({ message }) => /rename|G9/i.test(message)),
    ).toBe(true);
    const appended: PatchPlan = {
      ...emptyPatch(),
      add: {
        ...emptyPatch().add,
        goals: [
          {
            ...required(plan.goals[0], 'the first Goal'),
            id: 'G3',
            items: [{ id: '1', description: 'Audit', scenarios: [scenario('S3.1.1')] }],
          },
        ],
      },
    };
    expect(currentPlan(plan, [appended]).goals.map(({ id }) => id)).toContain('G3');
  });

  it('merges approved Patch Plans in order through currentPlan only', () => {
    const first: PatchPlan = {
      ...emptyPatch(),
      change: { goals: [{ id: 'G1', files: ['src/first.ts'] }], items: [], scenarios: [] },
    };
    const second: PatchPlan = {
      ...emptyPatch(),
      change: { goals: [{ id: 'G1', files: ['src/second.ts'] }], items: [], scenarios: [] },
    };
    expect(currentPlan(plan, [first, second]).goals[0]?.files).toEqual(['src/second.ts']);
    expect(currentPlan(plan, [first, second]).goals[1]).toEqual(plan.goals[1]);
  });

  it('validates Correct-Course affected references, evidence and proposed change', () => {
    const valid: CorrectCourse = {
      affected: ['AC-1'],
      evidence: 'CI failure output',
      change: 'Update the plan',
    };
    expect(validateCorrectCourse(valid, plan, spec)).toEqual([]);
    expect(
      validateCorrectCourse({ affected: ['G404'], evidence: '', change: '' }, plan, spec).length,
    ).toBeGreaterThan(1);
  });
});

function emptyPatch(): PatchPlan {
  return {
    add: { goals: [], items: [], scenarios: [] },
    change: { goals: [], items: [], scenarios: [] },
  };
}
