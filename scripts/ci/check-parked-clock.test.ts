import { readFileSync } from "node:fs";
import path from "node:path";

import { checkParkedClock, PARKED_CLOCK_TOLERANCE_SECONDS, parseProcUptime } from "./check-parked-clock.mjs";
import { parseWorkflowYaml } from "./check-workflow-suite-checkout-depth.mjs";

// Parked at 2026-08-31T14:30:00Z, 600 s after boot.
const parked = { parkedEpochSeconds: Date.parse("2026-08-31T14:30:00Z") / 1000, parkedUptimeSeconds: 600 };
// 40 minutes of suite later, by uptime.
const after = (wallOffsetSeconds: number) => ({ ...parked, nowUptimeSeconds: 600 + 2400, nowEpochSeconds: parked.parkedEpochSeconds + 2400 + wallOffsetSeconds });

describe("the rollover proof's end-of-run clock check (#5362)", () => {
  it("passes when the wall clock kept pace with uptime from the parked instant", () => {
    expect(checkParkedClock(after(0))).toBe(0);
    expect(checkParkedClock(after(-PARKED_CLOCK_TOLERANCE_SECONDS))).toBe(-PARKED_CLOCK_TOLERANCE_SECONDS);
  });

  it("fails when a time service put the clock back part-way through, or moved it on", () => {
    // Re-synced to the real date, a month behind the parked one.
    expect(() => checkParkedClock(after(-30 * 86_400))).toThrow(/moved back by 2592000 s/);
    expect(() => checkParkedClock(after(-PARKED_CLOCK_TOLERANCE_SECONDS - 1))).toThrow(/moved back/);
    expect(() => checkParkedClock(after(PARKED_CLOCK_TOLERANCE_SECONDS + 1))).toThrow(/moved forward/);
  });

  it("fails closed on a missing reading or uptime that went backwards", () => {
    expect(() => checkParkedClock({ ...after(0), parkedEpochSeconds: Number.NaN })).toThrow(/No usable parkedEpochSeconds/);
    expect(() => checkParkedClock({ ...after(0), parkedUptimeSeconds: undefined })).toThrow(/No usable parkedUptimeSeconds/);
    expect(() => checkParkedClock({ ...after(0), nowUptimeSeconds: 10 })).toThrow(/Uptime went backwards/);
    expect(parseProcUptime("3017.42 5800.10\n")).toBe(3017.42);
    expect(() => parseProcUptime("")).toThrow(/Unreadable/);
  });

  it("runs in the workflow after the suite and before the clock is restored, whenever the clock was parked", () => {
    const workflow = parseWorkflowYaml(readFileSync(path.resolve(import.meta.dirname, "..", "..", ".github", "workflows", "e2e-rollover-proof.yml"), "utf8"));
    const [job] = Object.values(workflow.jobs).filter((candidate) => candidate.steps?.some((step) => step.id === "shift"));
    type Step = { id?: string; name?: string; run?: string; if?: string; env?: Record<string, string> };
    const steps = (job?.steps ?? []) as Step[];
    const at = (predicate: (step: Step) => boolean) => steps.findIndex(predicate);
    const shift = at((step) => step.id === "shift");
    const suite = at((step) => step.id === "browser-suite");
    const check = at((step) => step.run === "node scripts/ci/check-parked-clock.mjs");
    const restore = at((step) => step.name === "Restore the runner's clock");
    expect([shift, suite, check, restore].every((index) => index >= 0)).toBe(true);
    expect(shift < suite && suite < check && check < restore).toBe(true);
    expect(steps[check].if).toBe("always() && steps.shift.outcome == 'success'");
    expect(steps[check].env).toEqual({
      PARKED_EPOCH_SECONDS: "${{ steps.shift.outputs.parked_epoch }}",
      PARKED_UPTIME_SECONDS: "${{ steps.shift.outputs.parked_uptime }}",
    });
    // Both readings are taken straight after the shift, from the clock itself:
    // never worked out from the target, which may be relative to the shifted clock.
    const lines = (steps[shift].run ?? "").split("\n").map((line) => line.trim());
    const shifted = lines.indexOf('sudo date -u -s "$TARGET"');
    expect(shifted).toBeGreaterThan(-1);
    const epochAt = lines.indexOf('PARKED_EPOCH="$(date -u +%s)"');
    const uptimeAt = lines.indexOf("read -r PARKED_UPTIME _ < /proc/uptime");
    expect(epochAt > shifted && uptimeAt > shifted).toBe(true);
    expect(lines).toContain('echo "parked_epoch=$PARKED_EPOCH"');
    expect(steps[shift].run).toMatch(/echo "parked_uptime=\$PARKED_UPTIME"/);
  });
});
