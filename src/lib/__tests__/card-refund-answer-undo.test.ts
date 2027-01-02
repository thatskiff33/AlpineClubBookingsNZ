/**
 * ALP-1203 (`INV-PAY-190`): when an answer that cut a card refund can no longer be undone, because the app has sent the rest or may have
 * (`restNotUndoable`). $80.00 was owed; Stripe refund `re_x` paid $50.00 of it and $30.00 is the app's to send. The Undo itself is
 * proved on PostgreSQL in `card-refund-part-repaid.realdb.test.ts`.
 */
import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import type { ListedRefund } from "@/lib/card-refund-answer-plan";
import { keepsItsMark, restNotUndoable } from "@/lib/card-refund-answer-undo";
import { NOTHING_LEFT_OWED_MARKER } from "@/lib/card-refund-repair-copy";
import { refundsToCheckSentence } from "@/lib/card-refund-hold-refunds";
import { planPaidBy } from "@/lib/card-refund-part-repaid";
import { CLUB_FORMAT_TEST as format } from "@/lib/__tests__/support/club-format-fixture";
import { buildBookingModificationRefundRecoveryIdempotencyKey, cardRefundOperationRefundMetadata } from "@/lib/payment-recovery-keys";

const asOwed = { id: "A", bookingId: "b-1", type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: buildBookingModificationRefundRecoveryIdempotencyKey("A"), stripeKeyPrefix: "modify_dates_refund_A", amountCents: 8_000, paymentTransactionId: null } as const;
const cut = planPaidBy({ ...asOwed, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }] }, [{ stripeRefundId: "re_x", paymentTransactionId: "txn-1", cents: 5_000 }])!;
const row = (over: Partial<PaymentRecoveryOperation> = {}) => ({ ...asOwed, status: "FAILED", attempts: 5, lastError: refundsToCheckSentence(["re_z"]), allocationPlan: cut as unknown as Prisma.JsonArray, ...over }) as PaymentRecoveryOperation;
/** The app's own request for the rest, as Stripe would list it. */
const rest: ListedRefund = { id: "re_rest", amount: 3_000, status: "succeeded", paymentTransactionId: "txn-1", metadata: { ...cardRefundOperationRefundMetadata(row()), refundSliceKey: "modify_dates_refund_A_txn-1_3000" } };
const why = (over: Partial<PaymentRecoveryOperation>, listed: ListedRefund[] | null = [], madeByHand = ["re_x"]) => restNotUndoable(row(over), "re_x", { madeByHand: new Set(madeByHand), listed, format });

describe("undoing an answer that paid part of a card refund", () => {
  it("can be undone while the rest is queued and not asked for, whatever Stripe says", () => {
    expect(why({ status: "PENDING", attempts: 0, lastError: null }, null)).toBeNull();
  });

  it("MUTATION: cannot be while another try is coming, whose last request may have reached Stripe", () => {
    for (const status of ["PENDING", "FAILED"] as const) expect(why({ status, attempts: 1, lastError: "timed out" })).toMatch(/does not yet know whether it did/);
  });

  it("MUTATION: once retries have stopped, can be only if Stripe lists nothing the app sent for the rest", () => {
    // Held on another refund, or stopped by Stripe itself: no try is coming either way.
    for (const lastError of [refundsToCheckSentence(["re_z"]), "Your card's bank declined the refund."]) {
      expect(why({ lastError })).toBeNull();
      expect(why({ lastError }, null)).toMatch(/could not be read just now/);
      expect(why({ lastError }, [rest])).toBe("$30.00 has already gone back to the card, so this answer cannot be undone.");
      expect(why({ lastError }, [{ ...rest, status: "failed" }])).toBeNull();
    }
  });

  it("MUTATION: cannot be once part of the rest was sent, though the card refund is still open", () => {
    const sentOne = cut.flatMap((slice) => (slice.madeRefundId ? [slice] : [{ ...slice, amountCents: 1_000, madeRefundId: "re_sent" }, { ...slice, amountCents: 2_000 }]));
    expect(why({ allocationPlan: sentOne as unknown as Prisma.JsonArray, status: "PENDING", attempts: 0, lastError: null })).toBe("$10.00 has already gone back to the card, so this answer cannot be undone.");
  });

  it("MUTATION: can be where another answer's refund paid the rest, and not where the app or an officer closed it", () => {
    const paidRest = (by: string) => cut.map((slice) => (slice.madeRefundId ? slice : { ...slice, madeRefundId: by })) as unknown as Prisma.JsonArray;
    expect(why({ status: "SUCCEEDED", allocationPlan: paidRest("re_z") }, [], ["re_x", "re_z"])).toBeNull();
    expect(why({ status: "SUCCEEDED", allocationPlan: paidRest("re_app"), lastError: null })).toBe("$30.00 has already gone back to the card, so this answer cannot be undone.");
    expect(why({ status: "SUCCEEDED", lastError: NOTHING_LEFT_OWED_MARKER })).toMatch(/An officer has closed the rest/);
  });

  // ALP-1347: a bank payment of $30.00 closed $30.00 and $50.00, and the refund an answer names elsewhere paid the $50.00 whole.
  it("MUTATION: a card refund an officer closed since keeps the mark, on a piece or on a whole part, but not a match the app made of it by itself", () => {
    const slices = (...parts: object[]) => parts.map((each) => ({ paymentTransactionId: "txn-1", ...each })) as unknown as Prisma.JsonArray;
    const whole = slices({ amountCents: 3_000 }, { amountCents: 5_000, madeRefundId: "re_x" });
    const closed = { status: "SUCCEEDED", lastError: "Closed by the treasurer: paid another way (#3372)", allocationPlan: whole } as const;
    const keeps = (over: Partial<PaymentRecoveryOperation>, source = "officer", paymentRecoveryOperationId: string | null = "U") =>
      keepsItsMark(row({ ...closed, ...over }), { stripeRefundId: "re_x", source, paymentRecoveryOperationId }, { madeByHand: new Set(["re_x"]), format });
    expect([keeps({}), keeps({}, "officer", "A"), keeps({}, "automatic", "U")]).toEqual([true, true, true]);
    expect(keeps({}, "automatic", "A")).toBe(false);
    expect(keeps({ allocationPlan: cut as unknown as Prisma.JsonArray })).toBe(true);
    // Still open, closed by the app, or with nothing left that the bank can have paid.
    expect([keeps({ status: "FAILED" }), keeps({ lastError: null })]).toEqual([false, false]);
    for (const other of [{ madeRefundId: "re_z" }, { owedAgain: true }]) expect(keeps({ allocationPlan: slices({ amountCents: 3_000, ...other }, { amountCents: 5_000, madeRefundId: "re_x" }) })).toBe(false);
    expect(keeps({ allocationPlan: slices({ amountCents: 3_000 }, { amountCents: 5_000, madeRefundId: "re_z" }) })).toBe(false);
  });
});
