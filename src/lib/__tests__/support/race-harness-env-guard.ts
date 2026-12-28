/**
 * #4107: A REALDB SUITE LEAVES `process.env` AS IT FOUND IT.
 *
 * Vitest setup snapshots the environment before every realdb file (#5679).
 * With stack ordering this afterAll runs after the suite has restored its
 * own variables. Isolation between files must not conceal a leak within one.
 *
 * One variable is exempt: `DATABASE_URL` pointed at the race database itself,
 * with or without the `application_name` some suites add to tell their sessions
 * apart.
 * Every suite points the app's Prisma singleton there on purpose, before it
 * connects, and nothing after the suite reads it.
 */
import { afterAll, expect } from "vitest";

export type EnvSnapshot = Readonly<Record<string, string | undefined>>;

/** A URL without its query string: which database it names, not how it connects. */
const databaseOf = (url: string | undefined) => url?.split("?")[0];

/** Each variable that differs between two snapshots, by name, sorted. */
export function envDrift(before: EnvSnapshot, after: EnvSnapshot, raceDbUrl: string): string[] {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names]
    .filter((name) => before[name] !== after[name])
    .filter((name) => !(name === "DATABASE_URL" && raceDbUrl !== "" && databaseOf(after[name]) === databaseOf(raceDbUrl)))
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
