import { describe, expect, it } from 'vitest';

describe('mixed outcomes', () => {
  it('S1.1.1 passes the scenario', () => {
    expect(1 + 1).toBe(2);
  });

  it('S1.1.2 fails an expected assertion', () => {
    expect('actual-value').toBe('expected-value');
  });

  it.skip('S1.1.3 is skipped for this run', () => {
    expect(true).toBe(true);
  });

  it('S1.1.4 exceeds the test timeout', async () => {
    await new Promise((resolve) => globalThis.setTimeout(resolve, 500));
  });

  it('S1.1.5 throws a runtime error outside an assertion', () => {
    const notAFunction = undefined;
    notAFunction();
  });
});
