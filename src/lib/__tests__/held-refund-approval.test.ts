/**
 * What an officer can approve of a held refund once other refunds have moved (ALP-1230, `INV-PAY-196`), on a fake store.
 * PostgreSQL: `bank-refund-beside-its-note.realdb.test.ts`.
 */
import { expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { refuseHeldApproval } from "@/lib/held-refund-approval";

const raisedAt = new Date("2026-06-20T00:00:00.000Z");
const madeAt = new Date("2026-06-21T00:00:00.000Z");
/** $200 by card, a $50 refund of it owed again, and perhaps $30 refunded by hand in Stripe since. */
const store = (answered: boolean | null, source = answered ? "officer" : "automatic", refundMadeAt = madeAt) => ({
  payment: {
    findUnique: async () => ({
      source: "INTERNET_BANKING", status: "PARTIALLY_REFUNDED", amountCents: 40_000, refundedAmountCents: 20_000,
      recoveryOperations: [{ id: "op", type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", idempotencyKey: "booking_modification_refund_x", amountCents: 5_000, allocationPlan: [{ paymentTransactionId: "card", amountCents: 5_000 }], paymentTransactionId: null, createdAt: raisedAt, succeededAt: null }],
      refunds: answered === null ? [] : [{ stripeRefundId: "re_hand", paymentTransactionId: "card", amountCents: 3_000, status: "succeeded", createdAt: refundMadeAt, stripeCreatedAt: refundMadeAt }],
      dashboardRefundAnswers: answered === null || source === "nobody asked" ? [] : [{ stripeRefundId: "re_hand", answered, source, paymentRecoveryOperationId: null, sliceIndex: null }],
    }),
  },
}) as never;
const refused = (answered: boolean | null, approvedCents: number, ceilingCents: number) => refuseHeldApproval(store(answered), { paymentId: "pay-1", heldCents: 7_000, ceilingCents, approvedCents });

it("MUTATION: takes what is on hold, or what is left of it, and nothing else", async () => {
  await expect(refused(null, 7_000, 9_000)).resolves.toBeNull();
  await expect(refused(null, 2_000, 2_000)).resolves.toBeNull();
  await expect(refused(null, 7_000, 2_000)).resolves.toEqual({ kind: "heldAmountMoved", payableCents: 2_000, waitsForStripe: false });
  await expect(refused(null, 2_000, 9_000)).resolves.toMatchObject({ payableCents: 7_000 });
});

it("MUTATION: waits for the answer to a hand-made Stripe refund only where it decides how much is left", async () => {
  await expect(refused(false, 2_000, 2_000)).resolves.toMatchObject({ waitsForStripe: true });
  await expect(refused(false, 7_000, 7_000)).resolves.toBeNull();
  await expect(refused(true, 2_000, 2_000)).resolves.toBeNull();
  // Nobody has been asked about it, so there is no answer to wait for.
  await expect(refuseHeldApproval(store(false, "nobody asked"), { paymentId: "pay-1", heldCents: 7_000, ceilingCents: 2_000, approvedCents: 2_000 })).resolves.toBeNull();
  // Made before the card refund was owed, it can't have paid it.
  await expect(refuseHeldApproval(store(false, "automatic", new Date("2026-06-19T00:00:00.000Z")), { paymentId: "pay-1", heldCents: 7_000, ceilingCents: 2_000, approvedCents: 2_000 })).resolves.toBeNull();
  // An officer who undid its match has said it did not pay that debt.
  await expect(refuseHeldApproval(store(false, "undo"), { paymentId: "pay-1", heldCents: 7_000, ceilingCents: 2_000, approvedCents: 2_000 })).resolves.toBeNull();
});

it("MUTATION: what is left of a refund an officer has answered for waits for no other answer", async () => {
  // The $30 by hand repaid a $10 debt; $50 is still owed on the same charge.
  const db = store(true) as unknown as { payment: { findUnique: () => Promise<Record<string, unknown>> } };
  const read = await db.payment.findUnique();
  const [debt] = read.recoveryOperations as Array<Record<string, unknown>>;
  const repaid = { ...debt, id: "op-2", idempotencyKey: "booking_modification_refund_y", status: "SUCCEEDED", amountCents: 1_000, allocationPlan: [{ paymentTransactionId: "card", amountCents: 1_000, madeRefundId: "re_hand" }], succeededAt: madeAt };
  const [answer] = read.dashboardRefundAnswers as object[];
  const payment = { ...read, recoveryOperations: [debt, repaid], dashboardRefundAnswers: [{ ...answer, paymentRecoveryOperationId: "op-2", sliceIndex: 0 }] };
  await expect(refuseHeldApproval({ payment: { findUnique: async () => payment } } as never, { paymentId: "pay-1", heldCents: 7_000, ceilingCents: 2_000, approvedCents: 2_000 })).resolves.toBeNull();
});
