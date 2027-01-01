/**
 * #3956 round 3 (`INV-PAY-123`): `organiserCardAppealCeilingFor` - what the
 * screens and the member's appeal read - says a zero ceiling is only a WAIT
 * while the group cancel's own combined refund is not made, so no screen reads
 * it as "nothing left". The cap's own database behaviour is proved in
 * `organiser-child-refund.realdb.test.ts`; this pins the mapping.
 *
 * ALP-1433: and, once the group has been paid again, the cents an earlier
 * joiner's ceiling reads from the payment that paid for them.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/edit-refund-hand-back", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/edit-refund-hand-back")),
  refundAppealHandedBackParts: vi.fn().mockResolvedValue({ handBackCents: 0, lateCashCreditCents: 0, cardRefundOwedCents: 0 }),
}));

import { organiserCardAppealCap, organiserCardAppealCeilingFor } from "@/lib/organiser-child-refund";
import { buildGroupSettlementRefundRecoveryIdempotencyKey, ORGANISER_CHILD_REFUND_KEY_PREFIX } from "@/lib/payment-recovery-keys";
import { groupCardPaymentFake, groupPaidAgainRows, type GroupCardPaymentRows } from "./support/group-card-payment-fake";

const BOOKING = { id: "child-1", organiserSettled: true, parentBookingId: "organiser-1", payment: { source: "STRIPE" } };
const PAYMENT = { id: "pay-1", amountCents: 10_000, refundedAmountCents: 0 };

function dbWith(settlement: Record<string, unknown> | null) {
  return {
    groupBookingSettlement: { findFirst: vi.fn().mockResolvedValue(settlement) },
    paymentRecoveryOperation: { findUnique: vi.fn().mockResolvedValue(null), findFirst: vi.fn().mockResolvedValue(null) },
  };
}

describe("organiserCardAppealCeilingFor (#3956)", () => {
  it("is null unless the organiser paid for the booking by card", async () => {
    const db = dbWith(null);
    expect(await organiserCardAppealCeilingFor(db as never, { ...BOOKING, organiserSettled: false }, PAYMENT as never)).toBeNull();
  });

  it("reads a pre-#3653 plan whose one combined refund is unmade as a wait, not as nothing left", async () => {
    const db = dbWith({
      id: "settlement-1",
      stripePaymentIntentId: "pi_1",
      amountCents: 30_000,
      status: "SUCCEEDED",
      refundPlan: { "child-1": 1_000 },
    });
    expect(await organiserCardAppealCeilingFor(db as never, BOOKING, PAYMENT as never)).toEqual({
      ceilingCents: 0,
      combinedRefundPending: true,
    });
  });

  it("reads a settlement that no longer holds the money as nothing left, not as a wait", async () => {
    expect(await organiserCardAppealCeilingFor(dbWith(null) as never, BOOKING, PAYMENT as never)).toEqual({
      ceilingCents: 0,
      combinedRefundPending: false,
    });
  });
});

describe("the appeal cap once the group has been paid again (ALP-1433)", () => {
  const JOINER = { id: "pay-1", status: "SUCCEEDED", amountCents: 4_500, refundedAmountCents: 0 };
  const debt = (paymentIntentId: string, amountCents: number, status: string, paymentId = JOINER.id) =>
    ({ id: `op-${paymentId}`, paymentId, paymentIntentId, amountCents, status, idempotencyKey: `${ORGANISER_CHILD_REFUND_KEY_PREFIX}cancel_settle-1_${paymentId}`, createdAt: new Date("2026-06-01T00:00:00.000Z") });
  const cap = (rows: GroupCardPaymentRows, handBackCents = 0) =>
    organiserCardAppealCap(groupCardPaymentFake(rows) as never, BOOKING, JOINER as never, { handBackCents, lateCashCreditCents: 0, cardRefundOwedCents: 0 });
  const FIRST = { id: "settle-1", stripePaymentIntentId: "pi_first", amountCents: 9_000 };

  it.each([
    ["by card", {}],
    ["by bank transfer", { source: "INTERNET_BANKING", stripePaymentIntentId: null }],
  ])("MUTATION: is $0.00, out of the first payment, for a joiner already owed their whole $45.00 from it, paid again %s", async (_name, now) => {
    const rows = groupPaidAgainRows();
    rows.settlement = { ...rows.settlement, ...now };
    rows.refunds = [{ paymentId: "pay-2", stripePaymentIntentId: "pi_first", amountCents: 4_500 }];
    rows.debts = [debt("pi_first", 4_500, "PENDING")];
    expect(await cap(rows)).toEqual({ settlement: FIRST, maxRefundableCents: 0, combinedRefundPending: false });
  });

  it("is the first payment's room to the cent, never the second's $45.00", async () => {
    const rows = groupPaidAgainRows();
    // $45.00 went to the other joiner and $30.00 to this one, so $15.00 of the first payment is left.
    rows.refunds = [{ paymentId: "pay-2", stripePaymentIntentId: "pi_first", amountCents: 4_500 }, { paymentId: JOINER.id, stripePaymentIntentId: "pi_first", amountCents: 3_000 }];
    rows.debts = [debt("pi_first", 3_000, "SUCCEEDED")];
    expect(await cap(rows)).toEqual({ settlement: FIRST, maxRefundableCents: 1_500, combinedRefundPending: false });
    expect(await cap(rows, 500)).toMatchObject({ maxRefundableCents: 1_000 });
    // Money gone out of the second payment changes nothing here; a cent more out of the first does.
    rows.refunds.push({ paymentId: "pay-3", stripePaymentIntentId: "pi_second", amountCents: 4_500 });
    rows.refunds.push({ paymentId: JOINER.id, stripePaymentIntentId: "pi_first", amountCents: 1_500, status: "failed" });
    expect(await cap(rows)).toMatchObject({ maxRefundableCents: 1_500 });
    rows.refunds.push({ paymentId: "pay-2", stripePaymentIntentId: "pi_first", amountCents: 1 });
    expect(await cap(rows)).toMatchObject({ maxRefundableCents: 1_499 });
  });

  it("MUTATION: is $0.00 with nothing to refund from when the app's rows do not prove the first payment", async () => {
    const rows = groupPaidAgainRows();
    rows.receipts = [];
    rows.debts = [debt("pi_first", 3_000, "SUCCEEDED")];
    expect(await cap(rows)).toEqual({ settlement: null, maxRefundableCents: 0, combinedRefundPending: false });
  });

  it("is still the second payment's for the joiner it paid for, and still waits for the group's own refund", async () => {
    const rows = groupPaidAgainRows();
    rows.refunds = [{ paymentId: JOINER.id, stripePaymentIntentId: "pi_second", amountCents: 2_250 }];
    rows.debts = [debt("pi_second", 2_250, "SUCCEEDED")];
    expect(await cap(rows)).toEqual({ settlement: { id: "settle-1", stripePaymentIntentId: "pi_second", amountCents: 4_500 }, maxRefundableCents: 2_250, combinedRefundPending: false });
    rows.debts.push({ ...debt("pi_second", 4_500, "PENDING", "pay-group"), idempotencyKey: buildGroupSettlementRefundRecoveryIdempotencyKey("settle-1") });
    expect(await cap(rows)).toEqual({ settlement: null, maxRefundableCents: 0, combinedRefundPending: true });
  });
});
