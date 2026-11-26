/** Narrows a possibly-missing value, failing the test with a clear message when it is absent. */
export function required<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`Expected ${label} to be defined.`);
  return value;
}
