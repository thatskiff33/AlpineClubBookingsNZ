// #5362: the TypeScript surface of `check-parked-clock.mjs`, imported by its
// TypeScript test. Keep this in step with its `export` statements.
export const PARKED_CLOCK_TOLERANCE_SECONDS: number;
export function checkParkedClock(readings: {
  parkedEpochSeconds: number | undefined;
  parkedUptimeSeconds: number | undefined;
  nowEpochSeconds: number;
  nowUptimeSeconds: number;
}): number;
export function parseProcUptime(text: string): number;
