/**
 * ALP-1347 (`INV-PAY-190`): when the failed-later writer asks what a hand-made refund's failure left on no list, and who is then told. How much
 * that is, is `card-refund-failed-after-answer.test.ts`; the dollars are `card-refund-failed-after-bank-close.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const asked = vi.hoisted(() => ({ short: vi.fn(), stands: vi.fn(async () => "as it stood"), owe: vi.fn() }));
vi.mock("@/lib/card-refund-dashboard-answer-release", () => ({ liveDashboardAnswersOf: async () => [] }));
vi.mock("@/lib/card-refund-failed-after-answer", () => ({
  isAppsOwnRefund: (refund: { metadata?: { bookingId?: string } }, bookingId: string) => refund.metadata?.bookingId === bookingId,
  paymentAsItStands: asked.stands, shortOfClosedRows: asked.short,
}));
vi.mock("@/lib/card-refund-failed-later-row", () => ({ oweOnFailedLaterRow: asked.owe }));

import { withClosedRowsShort } from "@/lib/card-refund-failed-later-short";

const slices = [{ paymentTransactionId: "charge-1", amountCents: 1_000 }];
const debt = (outcome: string, operationId: string | null = null) => ({ outcome, operationId, bookingId: "b-1", paymentIntentId: null, amountCents: 1_000, stripeRefundId: "re_x" }) as never;
const raised = debt("raised-counted-at-close", "raised");
const tx = { payment: { findUnique: async () => ({ bookingId: "b-1" }) } } as never;
const after = (decided: object, over: { kind?: "transition" | "replayed"; metadata?: Record<string, string> } = {}) =>
  withClosedRowsShort(tx, { paymentId: "pay-1", paymentTransactionId: "charge-1", paymentIntentId: null, refund: { id: "re_x", amount: 4_000, metadata: over.metadata ?? {} }, kind: over.kind ?? "transition" }, async () => decided);

beforeEach(() => {
  vi.clearAllMocks();
  asked.short.mockResolvedValue(slices);
  asked.owe.mockResolvedValue(raised);
});

describe("a failure its own decision left part of on no list", () => {
  it("MUTATION: owes the rest, asked against the payment as it stood before that decision", async () => {
    expect(await after({})).toEqual({ debt: raised });
    expect(asked.short).toHaveBeenCalledWith(tx, "as it stood", { stripeRefundId: "re_x", paymentTransactionId: "charge-1", amountCents: 4_000 });
    expect(asked.owe).toHaveBeenCalledWith(tx, expect.objectContaining({ slices, decided: undefined, failure: expect.objectContaining({ bookingId: "b-1", stripeRefundId: "re_x", amountCents: 4_000 }) }));
  });

  it("MUTATION: tells nobody it is not owed once it is", async () => {
    for (const outcome of ["not-resent", "not-resent-answered"]) expect(await after({ debt: debt(outcome) })).toEqual({ debt: raised });
  });

  it("MUTATION: its own row is told of once, with the new total, and another that owes some of it beside that", async () => {
    expect(await after({ debt: debt("raised-officer-answered", "raised") })).toEqual({ debt: raised });
    const where = debt("owed-where-counted", "other");
    expect(await after({ debt: where })).toEqual({ debt: where, beside: raised });
  });

  it("MUTATION: says so where a row was written meanwhile", async () => {
    asked.owe.mockResolvedValue("lost");
    expect(await after({})).toBe("lost");
  });

  it("leaves the decision as it is where nothing is short, or another row for the refund owes it", async () => {
    const decided = { debt: debt("not-resent") };
    asked.owe.mockResolvedValue(null);
    expect(await after(decided)).toBe(decided);
    asked.short.mockResolvedValue([]);
    asked.owe.mockClear();
    expect(await after(decided)).toBe(decided);
    expect(asked.owe).not.toHaveBeenCalled();
  });

  it("MUTATION: is not asked of the app's own refund, nor of one reported failed again", async () => {
    const decided = {};
    expect(await after(decided, { metadata: { bookingId: "b-1" } })).toBe(decided);
    expect(await after(decided, { kind: "replayed" })).toBe(decided);
    expect([asked.stands.mock.calls.length, asked.short.mock.calls.length]).toEqual([0, 0]);
  });
});
