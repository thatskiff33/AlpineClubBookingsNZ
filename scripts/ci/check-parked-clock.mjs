import { readFileSync } from "node:fs";

import { isMainModule } from "../lib/is-main-module.mjs";

// #5362: `e2e-rollover-proof.yml` parks the runner's wall clock in the
// rollover window and proves the shift straight after making it. Its
// `timedatectl set-ntp false || true` and `systemctl stop systemd-timesyncd
// || true` succeed even on an image that keeps time some other way, so a time
// service could put the clock back part-way through the suite and the proof
// would pass without proving anything. This runs after the suite, before the
// clock is restored: the wall clock must still read the parked instant plus
// the time that has passed since, measured on `/proc/uptime`, which counts
// from boot and no wall-clock change moves.

/** How far the wall clock may stray from parked-plus-elapsed: slew and step latency, not a re-sync. */
export const PARKED_CLOCK_TOLERANCE_SECONDS = 120;

/**
 * The wall clock's drift from where the parked clock should be now, in
 * seconds (negative: it went back). Throws when it strays past the tolerance
 * either way, or when any reading is not a number.
 */
export function checkParkedClock({ parkedEpochSeconds, parkedUptimeSeconds, nowEpochSeconds, nowUptimeSeconds }) {
  const readings = { parkedEpochSeconds, parkedUptimeSeconds, nowEpochSeconds, nowUptimeSeconds };
  for (const [name, value] of Object.entries(readings)) {
    if (!Number.isFinite(value)) throw new Error(`No usable ${name}: ${value}`);
  }
  const elapsed = nowUptimeSeconds - parkedUptimeSeconds;
  if (elapsed < 0) throw new Error(`Uptime went backwards (${elapsed} s): the runner rebooted or the readings are not from one boot`);
  const drift = nowEpochSeconds - (parkedEpochSeconds + elapsed);
  if (Math.abs(drift) > PARKED_CLOCK_TOLERANCE_SECONDS) {
    const way = drift < 0 ? "back" : "forward";
    throw new Error(
      `The runner's clock moved ${way} by ${Math.round(Math.abs(drift))} s while the suite ran under it, so this run proves nothing`
      + " about the rollover window: something on the image re-synced the clock.",
    );
  }
  return drift;
}

/** The seconds since boot, from the first field of `/proc/uptime`. */
export function parseProcUptime(text) {
  const match = /^(\d+(?:\.\d+)?)\s/.exec(String(text).trim() + " ");
  if (!match) throw new Error(`Unreadable /proc/uptime: ${text}`);
  return Number(match[1]);
}

if (isMainModule(import.meta.url)) {
  try {
    const drift = checkParkedClock({
      parkedEpochSeconds: Number(process.env.PARKED_EPOCH_SECONDS || Number.NaN),
      parkedUptimeSeconds: Number(process.env.PARKED_UPTIME_SECONDS || Number.NaN),
      // This script exists to read the real clock: the one it is checking.
      nowEpochSeconds: Date.now() / 1000,
      nowUptimeSeconds: parseProcUptime(readFileSync("/proc/uptime", "utf8")),
    });
    console.log(`The parked clock held: ${drift.toFixed(1)} s from the parked instant plus the time elapsed since.`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
