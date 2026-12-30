import { vi } from "vitest";

import { MinimumStayPolicies } from "../../minimum-night-stay-section";

// These suites are about the list, and answer the list's requests only.
vi.mock("../../waitlist-minimum-stay-card", () => ({
  WaitlistMinimumStayCard: () => null,
}));

/**
 * The minimum-stay list under the page's real banner and "Rules for" select,
 * without the waitlist card that shares them.
 */
export const ScopedMinimumNightStaySection = MinimumStayPolicies;
