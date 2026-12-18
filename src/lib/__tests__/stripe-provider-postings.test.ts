/**
 * The Stripe fee and payout postings stay off until the switch is turned on (#4520).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockSwitch = vi.hoisted(() => vi.fn());
const mockClock = vi.hoisted(() => vi.fn());
const mockRead = vi.hoisted(() => vi.fn());
const mockPost = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: (fn: (tx: unknown) => unknown) => fn({}) } }));
vi.mock("@/lib/stripe-provider-posting-settings", () => ({
  readStripeProviderPostingSwitch: (...args: unknown[]) => mockSwitch(...args),
}));
vi.mock("@/lib/member-money/doors", () => ({
  resolveStripeProviderFactClock: (...args: unknown[]) => mockClock(...args),
  readStripeProviderFactCandidates: (...args: unknown[]) => mockRead(...args),
  postStripeProviderFact: (...args: unknown[]) => mockPost(...args),
}));
vi.mock("@/lib/stripe-balance-classification", async () => {
  const actual = (await vi.importActual("@/lib/stripe-balance-classification")) as typeof import("@/lib/stripe-balance-classification");
  return { ...actual, readStripeClassificationIds: async () => ({ unrecognisedPaymentIds: new Set(), groupReceiptKeys: new Map([["pi-group", "group-receipt:settlement-1"]]), disputeIds: new Set() }) };
});

import { MemberMoneyPlanError, MemberMoneyPostingConflictError, memberMoneyEventKeys } from "@/lib/member-money";
import { postStripeProviderFacts } from "@/lib/stripe-provider-postings";
import type { StripeProviderFact } from "@/lib/member-money/internal/provider-facts";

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

  it("passes the frozen payout start into the candidate read", async () => {
    const payoutsFrom = new Date("2026-06-01T00:00:00.000Z");
    mockSwitch.mockResolvedValue({ enabled: true, payoutsFrom });
    mockClock.mockResolvedValue({ inactive: null, currency: "NZD", contextAt: () => ({}) });
    mockRead.mockResolvedValue({ facts: [], truncated: false, journalledEventKeys: new Set(), reversedEventKeys: new Set() });
    await postStripeProviderFacts();
    expect(mockRead).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ payoutsFrom, currency: "NZD" }));
    expect(mockPost).not.toHaveBeenCalled();
  });

  it("reads past a full window of skips and says so", async () => {
    const payoutsFrom = new Date("2026-06-01T00:00:00.000Z");
    const at = new Date("2026-07-01T00:00:00.000Z");
    const capture = memberMoneyEventKeys.capture("pi_1");
    const base = { amountCents: 100, feeCents: 10, netCents: 90, currency: "nzd", feeDetails: [], sourceId: null, stripeRefundId: null, payoutId: null, stripeCreatedAt: at };
    const skip = { ...base, id: "skip-1", type: "charge", reportingCategory: "charge", paymentIntentId: null, kind: "PAYOUT" } as StripeProviderFact;
    const fee = { ...base, id: "fee-1", type: "charge", reportingCategory: "charge", paymentIntentId: "pi_1", kind: "FEE" } as StripeProviderFact;
    mockSwitch.mockResolvedValue({ enabled: true, payoutsFrom });
    mockClock.mockResolvedValue({ inactive: null, currency: "NZD", contextAt: () => ({ currency: "NZD" }) });
    mockRead.mockImplementation(async (_db: unknown, args: { excludeIds?: string[] }) => {
      if (args.excludeIds?.includes("skip-1")) {
        return { facts: [fee], truncated: false, journalledEventKeys: new Set([capture]), reversedEventKeys: new Set() };
      }
      return { facts: [skip], truncated: true, journalledEventKeys: new Set(), reversedEventKeys: new Set() };
    });
    mockPost.mockResolvedValue({ replayed: false });
    await expect(postStripeProviderFacts({ limit: 1 })).resolves.toMatchObject({
      outcome: "posted", posted: { fees: 1 }, skipsOrRefusalsFilledWindow: true, skipped: [{ id: "skip-1" }],
    });
  });

  it("asks the clock for a payout's own kind, so an unread GST history does not refuse it", async () => {
    const payoutsFrom = new Date("2026-06-01T00:00:00.000Z");
    const at = new Date("2026-07-01T00:00:00.000Z");
    const fact = {
      id: "po-1", type: "payout", reportingCategory: "payout", amountCents: -100, feeCents: 0, netCents: -100, currency: "nzd",
      feeDetails: [], sourceId: null, paymentIntentId: null, stripeRefundId: null, payoutId: "po_1", stripeCreatedAt: at, kind: "PAYOUT",
    } as StripeProviderFact;
    const contextAt = vi.fn(() => ({ currency: "NZD" }));
    mockSwitch.mockResolvedValue({ enabled: true, payoutsFrom });
    mockClock.mockResolvedValue({ inactive: null, currency: "NZD", contextAt });
    mockRead.mockResolvedValue({ facts: [fact], truncated: false, journalledEventKeys: new Set(), reversedEventKeys: new Set() });
    mockPost.mockResolvedValue({ replayed: false });
    await expect(postStripeProviderFacts()).resolves.toMatchObject({ outcome: "posted", posted: { payouts: 1 } });
    expect(contextAt).toHaveBeenCalledWith(expect.anything(), "PAYOUT");
  });

  it("posts a group capture's fee against its one receipt, then replays without another fee", async () => {
    const group = memberMoneyEventKeys.groupReceipt("settlement-1");
    const fact = { id: "fee-group", type: "charge", reportingCategory: "charge", amountCents: 5000,
      feeCents: 190, netCents: 4810, currency: "nzd", feeDetails: [], sourceId: null,
      paymentIntentId: "pi-group", stripeRefundId: null, payoutId: null,
      stripeCreatedAt: new Date("2026-07-01T00:00:00.000Z"), kind: "FEE" } as StripeProviderFact;
    mockSwitch.mockResolvedValue({ enabled: true, payoutsFrom: null });
    mockClock.mockResolvedValue({ inactive: null, currency: "NZD", contextAt: () => ({ currency: "NZD" }) });
    mockRead.mockResolvedValue({ facts: [fact], truncated: false, journalledEventKeys: new Set([group]), reversedEventKeys: new Set() });
    mockPost.mockResolvedValueOnce({ replayed: false }).mockResolvedValueOnce({ replayed: true });
    await expect(postStripeProviderFacts()).resolves.toMatchObject({ outcome: "posted", posted: { fees: 1 }, skipped: [] });
    await expect(postStripeProviderFacts()).resolves.toMatchObject({ outcome: "posted", posted: { fees: 0 }, skipped: [] });
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost).toHaveBeenCalledWith(expect.anything(), expect.anything(), fact);
  });

  it("does not count a replay as a new posting", async () => {
    const payoutsFrom = new Date("2026-06-01T00:00:00.000Z");
    const at = new Date("2026-07-01T00:00:00.000Z");
    const capture = memberMoneyEventKeys.capture("pi_1");
    const fact = { id: "fee-1", type: "charge", reportingCategory: "charge", amountCents: 100, feeCents: 10, netCents: 90, currency: "nzd", feeDetails: [], sourceId: null, paymentIntentId: "pi_1", stripeRefundId: null, payoutId: null, stripeCreatedAt: at, kind: "FEE" } as StripeProviderFact;
    mockSwitch.mockResolvedValue({ enabled: true, payoutsFrom });
    mockClock.mockResolvedValue({ inactive: null, currency: "NZD", contextAt: () => ({ currency: "NZD" }) });
    mockRead.mockResolvedValue({ facts: [fact], truncated: false, journalledEventKeys: new Set([capture]), reversedEventKeys: new Set() });
    mockPost.mockResolvedValue({ replayed: true });
    await expect(postStripeProviderFacts()).resolves.toMatchObject({ outcome: "posted", posted: { fees: 0, payouts: 0, payoutReturns: 0 } });
  });

  it("names a plan refusal and still posts the next fact", async () => {
    const payoutsFrom = new Date("2026-06-01T00:00:00.000Z");
    const at = new Date("2026-07-01T00:00:00.000Z");
    const capture = memberMoneyEventKeys.capture("pi_1");
    const fact = (id: string) => ({ id, type: "charge", reportingCategory: "charge", amountCents: 100, feeCents: 10, netCents: 90, currency: "nzd", feeDetails: [], sourceId: null, paymentIntentId: "pi_1", stripeRefundId: null, payoutId: null, stripeCreatedAt: at, kind: "FEE" }) as StripeProviderFact;
    mockSwitch.mockResolvedValue({ enabled: true, payoutsFrom });
    mockClock.mockResolvedValue({ inactive: null, currency: "NZD", contextAt: () => ({ currency: "NZD" }) });
    mockRead.mockResolvedValue({ facts: [fact("bad"), fact("good")], truncated: false, journalledEventKeys: new Set([capture]), reversedEventKeys: new Set() });
    mockPost.mockRejectedValueOnce(new MemberMoneyPlanError(["does not sum"])).mockResolvedValueOnce({ replayed: false });
    await expect(postStripeProviderFacts()).resolves.toMatchObject({ outcome: "posted", posted: { fees: 1 }, refused: [{ id: "bad" }] });
  });

  it("posts the later fact and then raises a bug, a conflict stays a refusal", async () => {
    const payoutsFrom = new Date("2026-06-01T00:00:00.000Z");
    const at = new Date("2026-07-01T00:00:00.000Z");
    const capture = memberMoneyEventKeys.capture("pi_1");
    const fact = (id: string) => ({ id, type: "charge", reportingCategory: "charge", amountCents: 100, feeCents: 10, netCents: 90, currency: "nzd", feeDetails: [], sourceId: null, paymentIntentId: "pi_1", stripeRefundId: null, payoutId: null, stripeCreatedAt: at, kind: "FEE" }) as StripeProviderFact;
    mockSwitch.mockResolvedValue({ enabled: true, payoutsFrom });
    mockClock.mockResolvedValue({ inactive: null, currency: "NZD", contextAt: () => ({ currency: "NZD" }) });
    mockRead.mockResolvedValue({ facts: [fact("bug"), fact("good"), fact("clash")], truncated: false, journalledEventKeys: new Set([capture]), reversedEventKeys: new Set() });
    mockPost
      .mockRejectedValueOnce(new TypeError("boom"))
      .mockResolvedValueOnce({ replayed: false })
      .mockRejectedValueOnce(new MemberMoneyPostingConflictError("stripe-fee:clash", ["different"]));
    await expect(postStripeProviderFacts()).rejects.toThrow(TypeError);
    expect(mockPost).toHaveBeenCalledTimes(3);
  });

  it("does not spend the run's limit on a posting that rolled back", async () => {
    const payoutsFrom = new Date("2026-06-01T00:00:00.000Z");
    const at = new Date("2026-07-01T00:00:00.000Z");
    const capture = memberMoneyEventKeys.capture("pi_1");
    const fact = (id: string) => ({ id, type: "charge", reportingCategory: "charge", amountCents: 100, feeCents: 10, netCents: 90, currency: "nzd", feeDetails: [], sourceId: null, paymentIntentId: "pi_1", stripeRefundId: null, payoutId: null, stripeCreatedAt: at, kind: "FEE" }) as StripeProviderFact;
    mockSwitch.mockResolvedValue({ enabled: true, payoutsFrom });
    mockClock.mockResolvedValue({ inactive: null, currency: "NZD", contextAt: () => ({ currency: "NZD" }) });
    mockRead.mockResolvedValue({ facts: [fact("bug"), fact("good")], truncated: false, journalledEventKeys: new Set([capture]), reversedEventKeys: new Set() });
    mockPost.mockRejectedValueOnce(new TypeError("boom")).mockResolvedValueOnce({ replayed: false });
    await expect(postStripeProviderFacts({ limit: 1 })).rejects.toThrow(TypeError);
    expect(mockPost).toHaveBeenCalledTimes(2);
  });
});
