import { describe, expect, it } from 'vitest';
import { schedulePlan } from '../../src/engine/schedule.js';
import type { Plan } from '../../src/engine/schemas.js';

const goal = (id: string, options: Partial<Plan['goals'][number]> = {}): Plan['goals'][number] => ({
  id,
  acs: ['AC-1'],
  depends_on: [],
  parallel_group: 'shared',
  files: [],
  items: [],
  status: 'pending',
  ...options,
});

describe('plan scheduler', () => {
  it('places dependency levels in deterministic Waves', () => {
    const plan: Plan = { goals: [goal('G3', { depends_on: ['G1'] }), goal('G2'), goal('G1')] };
    const result = schedulePlan(plan, []);
    expect(result).toMatchObject({ waves: [['G1', 'G2'], ['G3']], warnings: [] });
    expect(schedulePlan(plan, [])).toEqual(result);
  });

  it('reports dependency cycles and names the involved Goals', () => {
    const result = schedulePlan(
      { goals: [goal('G1', { depends_on: ['G2'] }), goal('G2', { depends_on: ['G1'] })] },
      [],
    );
    expect(result.error).toContain('G1');
    expect(result.error).toContain('G2');
  });

  it('sequentializes overlapping same-group Goals from existing paths with a warning', () => {
    const result = schedulePlan(
      { goals: [goal('G1', { files: ['src/**/*.ts'] }), goal('G2', { files: ['src/auth/*.ts'] })] },
      ['src/auth/login.ts', 'src/shared.ts'],
    );
    expect(result.waves).toEqual([['G1'], ['G2']]);
    expect(result.warnings.join(' ')).toMatch(/G1.*G2|G2.*G1/);
  });

  it('sequentializes overlapping same-group Goals from declared new paths', () => {
    const result = schedulePlan(
      {
        goals: [
          goal('G1', { files: ['src/new/*.ts'] }),
          goal('G2', { files: ['src/new/login.ts'] }),
        ],
      },
      [],
    );
    expect(result.waves).toEqual([['G1'], ['G2']]);
    expect(result.warnings.join(' ')).toMatch(/G1.*G2|G2.*G1/);
  });

  it('keeps non-overlapping parallel Goals together', () => {
    const result = schedulePlan(
      { goals: [goal('G2', { files: ['src/b/*.ts'] }), goal('G1', { files: ['src/a/*.ts'] })] },
      ['src/a/x.ts', 'src/b/y.ts'],
    );
    expect(result.waves).toEqual([['G1', 'G2']]);
    expect(result.warnings).toEqual([]);
  });
});
