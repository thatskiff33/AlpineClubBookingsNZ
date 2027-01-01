/**
 * ALP-1433 (`INV-PAY-126`, `INV-PAY-195`): what a cancelled joiner's card booking still holds for a shared Xero credit
 * note (`readCardAnchorHeldCents`), once the group has been paid again. The refund still owed out of the payment that
 * paid for them is owed back, so it is not held, whichever payment the settlement is on now.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/card-plan-held-back", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/card-plan-held-back")),
  readCardPlanHeldBackAsAdvice: vi.fn(async () => ({ superseded: { totalCents: 0, byTransaction: new Map() }, byTransaction: new Map(), owedHeldCents: 0 })),
}));
vi.mock("@/lib/manual-refund-task-hand-back-journal", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/manual-refund-task-hand-back-journal")),
  readHandBackDisputeContext: vi.fn(async () => ({ disputes: [], paymentTasks: [] })),
}));

import { ORGANISER_CHILD_REFUND_KEY_PREFIX } from "@/lib/payment-recovery-keys";
import { readCardAnchorHeldCents } from "@/lib/xero-inbound/card-anchor-held";
import { groupCardPaymentFake, groupPaidAgainRows } from "./support/group-card-payment-fake";

const ANCHOR = {
  id: "pay-1", bookingId: "child-1", source: "STRIPE", amountCents: 4_500, refundedAmountCents: 0, changeFeeCents: 0, creditAppliedCents: 0,
  booking: { organiserSettled: true, parentBookingId: "organiser-1", status: "CANCELLED", finalPriceCents: 4_500 },
};
const none = { aggregate: async () => ({ _sum: { amountCents: null } }) };

/** What is held, with the joiner's `owedCents` refund debt still open on `intent`. */
function held(intent: string, owedCents: number) {
  const rows = groupPaidAgainRows();
  rows.debts = [{ id: "op-1", paymentId: ANCHOR.id, paymentIntentId: intent, amountCents: owedCents, status: "PENDING",
    idempotencyKey: `${ORGANISER_CHILD_REFUND_KEY_PREFIX}cancel_settle-1_child-1`, createdAt: new Date("2026-06-01T00:00:00.000Z") }];
  const store = {
    ...groupCardPaymentFake(rows),
    payment: { findUnique: async () => ({ refundedAmountCents: 0 }) },
    memberCredit: none,
    manualRefundTask: none,
    bookingEvent: { findFirst: async () => null },
    bookingModification: { findMany: async () => [] },
  };
  return readCardAnchorHeldCents(store as never, ANCHOR as never);
}

describe("what a joiner's card booking holds for its shared notes", () => {
  it.each([
    ["the earlier payment, after the group was paid again", "pi_first"],
    ["the payment the settlement is on now", "pi_second"],
  ])("MUTATION: counts a refund still owed out of %s, to the cent", async (_name, intent) => {
    expect(await held(intent, 4_500)).toBe(0);
    expect(await held(intent, 3_000)).toBe(1_500);
  });
});
