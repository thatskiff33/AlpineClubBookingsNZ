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
  paymentRefundNoteCreateRowsWhere: (paymentId: string) => ({ localId: paymentId }),
}));
vi.mock("@/lib/refund-note-eligible-cash", () => ({ resolveRefundNoteEligibleCash: eligible }));
vi.mock("@/lib/late-capture-card-notes-in-xero", () => ({ readLateCapturePreCapOverNoteCents: preCap }));
vi.mock("@/lib/card-refund-paid-another-way-cash", () => ({
  cardRefundNoteRowsWhere: (paymentId: string, stripeRefundId: string) => ({ paymentId, stripeRefundId }),
  cardRefundNoteKeyTag: (stripeRefundId: string) => `:card-refund:${stripeRefundId}:`,
}));

import { readRefundNoteCoverageAboveCashCents } from "@/lib/refund-note-coverage-above-cash";

const PAYMENT = { id: "payment_1", bookingId: "booking_1", refundedAmountCents: 20000 };
const state = {
  refunds: [] as Array<{ stripeRefundId: string; stripePaymentIntentId: string; amountCents: number; status: string; createdAt: Date }>,
  /** What the notes naming each refund cover. */
  ownNoteCents: {} as Record<string, number>,
  /** The payment's refund-note creates, live ones only. */
  noteCreates: [] as Array<{
    createdAt: Date;
    completedAt: Date | null;
    updatedAt: Date;
    correlationKey: string | null;
    requestPayload: Record<string, unknown>;
  }>,
};
const REFUND_RECORDED_AT = new Date("2026-06-20T00:00:00.000Z");
const refundFindMany = vi.fn(async ({ where }: { where: { paymentId: string; stripePaymentIntentId: { in: string[] } } }) =>
  state.refunds.filter((row) => where.stripePaymentIntentId.in.includes(row.stripePaymentIntentId)),
);
/** Honour the production filter, including a reverted `updatedAt` match, so that revert fails the touch test. */
function noteMatchesSizedSince(row: (typeof state.noteCreates)[number], where: {
  updatedAt?: { gte: Date };
  AND?: Array<{ OR?: Array<{ createdAt?: { gte: Date }; completedAt?: { gte: Date }; updatedAt?: { gte: Date } }> }>;
}): boolean {
  const atOrAfter = (time: Date | null, bound: { gte: Date } | undefined) =>
    bound !== undefined && time !== null && time.getTime() >= bound.gte.getTime();
  if (where.updatedAt) return atOrAfter(row.updatedAt, where.updatedAt);
  const or = where.AND?.flatMap((clause) => clause.OR ?? []) ?? [];
  return or.some((arm) => atOrAfter(row.createdAt, arm.createdAt) || atOrAfter(row.completedAt, arm.completedAt) || atOrAfter(row.updatedAt, arm.updatedAt));
}
const noteCreateFindMany = vi.fn(async ({ where }: { where: Parameters<typeof noteMatchesSizedSince>[1] }) =>
  state.noteCreates.filter((row) => noteMatchesSizedSince(row, where)),
);
const db = {
  paymentRefund: { findMany: refundFindMany },
  xeroSyncOperation: { findMany: noteCreateFindMany },
} as unknown as Prisma.TransactionClient;
/**
 * A payment-wide refund note (it names no refund), queued and completed at
 * `at`. `touchedAt` is a later `@updatedAt` bump that did not re-size it.
 * `stamped`: sized by this release.
 */
const paymentWideNote = (at: Date, stamped = false, touchedAt = at) => ({
  createdAt: at,
  completedAt: at,
  updatedAt: touchedAt,
  correlationKey: "xero:refund-note:payment_1",
  requestPayload: { amountCents: 20000, ...(stamped ? { neverReceivedExcludedAtSizing: true } : {}) },
});
/** A note that names one refund or one close, queued and completed at `at`. */
const namedNote = (at: Date, requestPayload: Record<string, unknown>, correlationKey: string) => ({
  createdAt: at, completedAt: at, updatedAt: at, correlationKey, requestPayload,
});

/** The payment's notes cover this much, against this much note-eligible cash. */
function figures(coveredCents: number, eligibleCashCents: number, neverReceivedPaymentIntentIds: string[] = []) {
  covered.mockResolvedValue(coveredCents);
  eligible.mockResolvedValue({ eligibleCashCents, neverReceivedPaymentIntentIds });
}

beforeEach(() => {
  state.refunds = [{ stripeRefundId: "re_duplicate", stripePaymentIntentId: "pi_duplicate", amountCents: 20000, status: "succeeded", createdAt: REFUND_RECORDED_AT }];
  state.ownNoteCents = {};
  state.noteCreates = [];
  refundFindMany.mockClear();
  noteCreateFindMany.mockClear();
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
    it("MUTATION: takes a named note off whatever the sign: a pre-fix note with no excess reads as cover below cash", async () => {
      figures(20000, 20000, ["pi_duplicate"]);
      state.ownNoteCents = { re_duplicate: 20000 };
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(-20000);
    });

    it("MUTATION: a note raised before the fix that names that refund is not a refund that failed later", async () => {
      figures(20000, 0, ["pi_duplicate"]);
      state.ownNoteCents = { re_duplicate: 20000 };
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(0);
      expect(refundFindMany).toHaveBeenCalledExactlyOnceWith({
        where: { paymentId: "payment_1", stripePaymentIntentId: { in: ["pi_duplicate"] } },
        select: { stripeRefundId: true, amountCents: true, status: true, createdAt: true },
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

    it("MUTATION: a later touch of an unstamped note sized before the refund is not that refund's; execution that finished after it may be", async () => {
      figures(6000, 0, ["pi_duplicate"]);
      // Queued and completed the day before. A retry's error stamp moves updatedAt only.
      state.noteCreates = [paymentWideNote(new Date("2026-06-19T00:00:00.000Z"), false, new Date("2026-07-15T00:00:00.000Z"))];
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(6000);
      // The handler finished after the refund, so it may have re-sized the amount to include it, even if nothing has touched the row since.
      state.noteCreates = [{ ...paymentWideNote(new Date("2026-06-19T00:00:00.000Z")), completedAt: new Date("2026-06-21T00:00:00.000Z") }];
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBeNull();
    });

    it("is null where an unstamped payment-wide note queued after that refund may be its: the excess cannot be told apart", async () => {
      figures(20000, 0, ["pi_duplicate"]);
      state.noteCreates = [paymentWideNote(new Date("2026-06-21T00:00:00.000Z"))];
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBeNull();
    });

    it("MUTATION: answers a later-failed card refund's 6,000 note beside a refund the routing skipped (no note could be its)", async () => {
      // The same figures as the null case above: only the unstamped payment-wide note written after the refund differs.
      figures(6000, 0, ["pi_duplicate"]);
      state.noteCreates = [namedNote(new Date("2026-06-21T00:00:00.000Z"), { cardRefundId: "re_failed" }, "xero:refund-note:payment_1:card-refund:re_failed:")];
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(6000);
      // A payment-wide note queued and completed before the refund was recorded cannot be that refund's either.
      state.noteCreates.push(paymentWideNote(new Date("2026-06-19T00:00:00.000Z")));
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(6000);
      // Nor can a "Paid another way" close's note.
      state.noteCreates.push(namedNote(new Date("2026-06-22T00:00:00.000Z"), { paidAnotherWayTaskId: "close_1" }, "xero:refund-note:payment_1:close"));
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(6000);
      // An unstamped payment-wide note queued at the refund can.
      state.noteCreates.push(paymentWideNote(new Date("2026-06-20T00:00:00.000Z")));
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBeNull();
    });

    it("MUTATION: a card payment's failed-later 6,000 payment-wide note sized by this release is never the skipped refund's", async () => {
      // Card booking: the duplicate is refunded automatically at capture (no note). Weeks later a 6,000 refund of the
      // settling capture queues a payment-wide note (on a card payment every note is one); Stripe fails it.
      figures(6000, 0, ["pi_duplicate"]);
      state.noteCreates = [paymentWideNote(new Date("2026-07-15T00:00:00.000Z"), true)];
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(6000);
      expect(noteCreateFindMany).toHaveBeenLastCalledWith({
        where: {
          AND: [
            expect.objectContaining({ localId: "payment_1" }),
            { status: { not: "CANCELLED" } },
            { OR: [{ createdAt: { gte: REFUND_RECORDED_AT } }, { completedAt: { gte: REFUND_RECORDED_AT } }] },
          ],
        },
        select: { correlationKey: true, requestPayload: true },
      });
      // Control: the same note without the stamp (an older release sized it) may be the refund's.
      state.noteCreates = [paymentWideNote(new Date("2026-07-15T00:00:00.000Z"))];
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBeNull();
    });

    it("is null where the named note answers part of the refund, excess is left over, and a payment-wide note may answer the rest", async () => {
      figures(8000, 0, ["pi_duplicate"]);
      state.ownNoteCents = { re_duplicate: 5000 };
      state.noteCreates = [paymentWideNote(new Date("2026-06-21T00:00:00.000Z"))];
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBeNull();
      // With no excess left over there is nothing to attribute.
      figures(5000, 0, ["pi_duplicate"]);
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(0);
    });

    it("counts only recorded refunds of those captures: one Stripe refused answers for nothing", async () => {
      figures(6000, 0, ["pi_duplicate"]);
      state.refunds = [{ stripeRefundId: "re_refused", stripePaymentIntentId: "pi_duplicate", amountCents: 20000, status: "failed", createdAt: REFUND_RECORDED_AT }];
      state.ownNoteCents = { re_refused: 6000 };
      expect(await readRefundNoteCoverageAboveCashCents(PAYMENT, db)).toBe(6000);
      expect(ownNote).not.toHaveBeenCalled();
    });
  });
});
