/**
 * The Stripe fee and payout postings stay off until the switch is turned on (#4520).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockSwitch = vi.hoisted(() => vi.fn());
const mockClock = vi.hoisted(() => vi.fn());
const mockRead = vi.hoisted(() => vi.fn());
const mockPost = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/stripe-provider-posting-settings", () => ({
  readStripeProviderPostingSwitch: (...args: unknown[]) => mockSwitch(...args),
}));
vi.mock("@/lib/member-money/doors", () => ({
  resolveStripeProviderFactClock: (...args: unknown[]) => mockClock(...args),
  readStripeProviderFactCandidates: (...args: unknown[]) => mockRead(...args),
  postStripeProviderFact: (...args: unknown[]) => mockPost(...args),
}));
vi.mock("@/lib/stripe-balance-classification", async () => {
  const actual = await vi.importActual<typeof import("@/lib/stripe-balance-classification")>("@/lib/stripe-balance-classification");
  return { ...actual, readStripeClassificationIds: async () => ({ unrecognisedPaymentIds: new Set(), disputeIds: new Set() }) };
});

import { postStripeProviderFacts } from "@/lib/stripe-provider-postings";

describe("postStripeProviderFacts while the switch is off (#4520)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSwitch.mockResolvedValue({ enabled: false });
  });

  it("posts nothing and does not read candidates", async () => {
    await expect(postStripeProviderFacts()).resolves.toEqual({ outcome: "disabled" });
    expect(mockClock).not.toHaveBeenCalled();
    expect(mockRead).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
  });
});
