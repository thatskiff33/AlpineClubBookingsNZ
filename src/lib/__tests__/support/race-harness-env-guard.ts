/**
 * #4107: THE RACE HARNESS LEAVES `process.env` AS IT FOUND IT.
 *
 * Vitest setup snapshots the environment before each former protocol file.
 * With stack ordering this afterAll runs after the suite has restored its
 * own variables. Isolation between files must not conceal a leak within one.
 *
 * One variable is exempt: `DATABASE_URL` pointed at the race database itself.
 * Every suite points the app's Prisma singleton there on purpose, before it
 * connects, and nothing after the harness reads it.
 */
import { afterAll, expect } from "vitest";

export type EnvSnapshot = Readonly<Record<string, string | undefined>>;

/** Each variable that differs between two snapshots, by name, sorted. */
export function envDrift(before: EnvSnapshot, after: EnvSnapshot, raceDbUrl: string): string[] {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names]
    .filter((name) => before[name] !== after[name])
    .filter((name) => !(name === "DATABASE_URL" && raceDbUrl !== "" && after[name] === raceDbUrl))
    .sort();
}

const before: EnvSnapshot = { ...process.env };

afterAll(() => {
  const drifted = envDrift(before, { ...process.env }, process.env.CONCURRENCY_RACE_DATABASE_URL ?? "");
  expect(
    drifted,
    "#4107: a race-harness suite left these environment variables changed; put each back in that suite's afterAll",
  ).toEqual([]);
});
