import { it, expect } from 'vitest';
import { missingScenarioHelper } from './does-not-exist.mjs';

it('S2.1.1 cannot import its helper', () => {
  expect(missingScenarioHelper()).toBe(true);
});
