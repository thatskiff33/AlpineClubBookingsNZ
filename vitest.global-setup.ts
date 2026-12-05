// Starts the sweep of Vitest's leaked temp folders (#3671). This runs once per
// run in the main process, not per test file, so it has no ordering
// relationship with the `setupFiles`. What leaks, what is removed, and every
// guard are explained in `scripts/lib/vitest-temp-sweep.ts`.
import type { TestProject } from "vitest/node";

import { setupVitestTempSweep } from "./scripts/lib/vitest-temp-sweep";
import { RESOLVED_TIMEOUTS_KEY } from "./src/lib/__tests__/support/realdb-timeouts";

export default function setup(project: TestProject) {
  // #5351: the run's own limits (a `--testTimeout`/`--hookTimeout` flag
  // included) for the realdb timeout policy in `vitest.setup.ts`, which may
  // raise a limit but never lower one the run asked for.
  project.provide(RESOLVED_TIMEOUTS_KEY, {
    testTimeout: project.config.testTimeout,
    hookTimeout: project.config.hookTimeout,
  });
  return setupVitestTempSweep(project);
}
