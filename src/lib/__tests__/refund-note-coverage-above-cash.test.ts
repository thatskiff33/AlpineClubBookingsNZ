import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";

/**
 * #4370 (`INV-PAY-128`), #4383 review M1 and #4322: how far a payment's refund
 * credit notes cover more than the cash still standing behind them. A note
 * raised before #4322 for a refund of a capture the invoice never received is
 * the officer's to void, never a refund that failed later.
 */
const { resolved, covered, ownNote, eligible, preCap } = vi.hoisted(() => ({
  resolved: vi.fn(), covered: vi.fn(), ownNote: vi.fn(), eligible: vi.fn(), preCap: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/xero-resolved-in-xero-fences", () => ({
  readResolvedRefundCreditNoteCoverage: resolved,
  sumRefundCreditNoteCoverageCents: covered,
  sumRefundCreditNoteCoverageOfRowsCents: ownNote,
}));
vi.mock("@/lib/refund-note-eligible-cash", () => ({ resolveRefundNoteEligibleCash: eligible }));
vi.mock("@/lib/late-capture-card-notes-in-xero", () => ({ readLateCapturePreCapOverNoteCents: preCap }));
vi.mock("@/lib/card-refund-paid-another-way-cash", () => ({
  cardRefundNoteRowsWhere: (paymentId: string, stripeRefundId: string) => ({ paymentId, stripeRefundId }),
}));

import { readRefundNoteCoverageAboveCashCents } from "@/lib/refund-note-coverage-above-cash";

const PAYMENT = { id: "payment_1", bookingId: "booking_1", refundedAmountCents: 20000 };
const state = {
  refunds: [] as Array<{ stripeRefundId: string; stripePaymentIntentId: string; amountCents: number; status: string }>,
  /** What the notes naming each refund cover. */
  ownNoteCents: {} as Record<string, number>,
};
const refundFindMany = vi.fn(async ({ where }: { where: { paymentId: string; stripePaymentIntentId: { in: string[] } } }) =>
  state.refunds.filter((row) => where.stripePaymentIntentId.in.includes(row.stripePaymentIntentId)),
);
const db = { paymentRefund: { findMany: refundFindMany } } as unknown as Prisma.TransactionClient;

/** The payment's notes cover this much, against this much note-eligible cash. */
function figures(coveredCents: number, eligibleCashCents: number, neverReceivedPaymentIntentIds: string[] = []) {
  covered.mockResolvedValue(coveredCents);
  eligible.mockResolvedValue({ eligibleCashCents, neverReceivedPaymentIntentIds });
}

beforeEach(() => {
  state.refunds = [{ stripeRefundId: "re_duplicate", stripePaymentIntentId: "pi_duplicate", amountCents: 20000, status: "succeeded" }];
  state.ownNoteCents = {};
  refundFindMany.mockClear();
  resolved.mockReset().mockResolvedValue({ unreadableOperationIds: [] });
  covered.mockReset();
  eligible.mockReset();
  preCap.mockReset().mockResolvedValue(0);
  ownNote.mockReset().mockImplementation(async (_paymentId: string, where: { stripeRefundId: string }) => state.ownNoteCents[where.stripeRefundId] ?? 0);
});

describe("readRefundNoteCoverageAboveCashCents", () => {
  it("is null when a note resolved by hand has an amount that cannot be read", async () => {
    resolved.mockResolvedValue({ unreadableOperationIds: ["op_1"] });
    expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBeNull();
    expect(eligible).not.toHaveBeenCalled();
  });

  it("is the notes' cover less the eligible cash and the pre-cap over-notes, signed, on the caller's client", async () => {
    figures(15000, 10000);
    expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(5000);
    preCap.mockResolvedValue(3000);
    expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(2000);
    figures(4000, 10000);
    expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(-9000);
    expect(eligible).toHaveBeenLastCalledWith(PAYMENT, db);
    expect(preCap).toHaveBeenLastCalledWith("payment_1", db);
    expect(refundFindMany).not.toHaveBeenCalled();
  });

  describe("#4322: a payment with a refund of a capture the invoice never received", () => {
    it("reads no refund where the notes cover no more than the eligible cash", async () => {
      figures(20000, 20000, ["pi_duplicate"]);
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(0);
      expect(refundFindMany).not.toHaveBeenCalled();
    });

    it("MUTATION: a note raised before the fix that names that refund is not a refund that failed later", async () => {
      figures(20000, 0, ["pi_duplicate"]);
      state.ownNoteCents = { re_duplicate: 20000 };
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(0);
      expect(refundFindMany).toHaveBeenCalledExactlyOnceWith({
        where: { paymentId: "payment_1", stripePaymentIntentId: { in: ["pi_duplicate"] } },
        select: { stripeRefundId: true, amountCents: true, status: true },
      });
      expect(ownNote).toHaveBeenCalledExactlyOnceWith("payment_1", { paymentId: "payment_1", stripeRefundId: "re_duplicate" }, db);
    });

    it("still answers a refund that failed later, beside a named note in full: only the named note is taken off", async () => {
      // 20,000 named for the duplicate's refund, 6,000 for an ordinary refund Stripe failed since.
      figures(26000, 0, ["pi_duplicate"]);
      state.ownNoteCents = { re_duplicate: 20000 };
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(6000);
    });

    it("never takes off more than the refund its note names", async () => {
      figures(26000, 0, ["pi_duplicate"]);
      state.ownNoteCents = { re_duplicate: 26000 };
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(6000);
    });

    it("is null where a payment-wide note may be that refund's: the excess cannot be told apart", async () => {
      figures(20000, 0, ["pi_duplicate"]);
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBeNull();
    });

    it("is null where the named note answers part of the refund and excess is left over", async () => {
      figures(8000, 0, ["pi_duplicate"]);
      state.ownNoteCents = { re_duplicate: 5000 };
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBeNull();
      // With no excess left over there is nothing to attribute.
      figures(5000, 0, ["pi_duplicate"]);
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(0);
    });

    it("counts only recorded refunds of those captures: one Stripe refused answers for nothing", async () => {
      figures(6000, 0, ["pi_duplicate"]);
      state.refunds = [{ stripeRefundId: "re_refused", stripePaymentIntentId: "pi_duplicate", amountCents: 20000, status: "failed" }];
      state.ownNoteCents = { re_refused: 6000 };
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(6000);
      expect(ownNote).not.toHaveBeenCalled();
    });
  });
});
