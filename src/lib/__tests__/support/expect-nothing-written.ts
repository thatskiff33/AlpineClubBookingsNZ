import { expect } from "vitest";

const WRITES = /^(create|update|upsert|delete)/;

/**
 * Asserts that no write reached a transaction double: every `create*`,
 * `update*`, `upsert*` and `delete*` spy on every model was left alone. Stronger
 * than a rollback, which the double cannot show.
 */
export function expectNothingWritten(tx: object): void {
  const called: string[] = [];
  let writers = 0;
  for (const [model, delegate] of Object.entries(tx)) {
    if (typeof delegate !== "object" || delegate === null) continue;
    for (const [method, spy] of Object.entries(delegate)) {
      const calls = (spy as { mock?: { calls: unknown[] } }).mock?.calls;
      if (!WRITES.test(method) || !calls) continue;
      writers += 1;
      if (calls.length > 0) called.push(`${model}.${method}`);
    }
  }
  expect(writers).toBeGreaterThan(0);
  expect(called).toEqual([]);
}
