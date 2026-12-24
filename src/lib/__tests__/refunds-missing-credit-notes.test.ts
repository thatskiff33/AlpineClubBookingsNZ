import { beforeEach, describe, expect, it, vi } from "vitest";

// Issue #818 / #1162: surface refunds whose Xero credit-note follow-up never
// completed. Refunds can settle across several per-delta credit notes, so a
// payment is flagged when its refunded amount still exceeds the cents already
// covered by active refund credit notes (not merely when xeroRefundCreditNoteId
// is null).

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  sumCovered: vi.fn(),
  resolveEvidence: vi.fn(),
  readResolvedRefundCreditNoteCoverage: vi.fn(),
  readPaidAnotherWayUncoveredCents: vi.fn(),
  linkFindMany: vi.fn(),
}));

// #3924 round 8: the closes' bank cash their own notes do not cover. Its
// counting is `card-refund-paid-another-way.realdb.test.ts`'s.
vi.mock("@/lib/card-refund-paid-another-way-cash", () => ({
  readPaidAnotherWayUncoveredCents: (...a: unknown[]) => mocks.readPaidAnotherWayUncoveredCents(...a),
}));

vi.mock("@/lib/xero-resolved-in-xero-fences", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-resolved-in-xero-fences");
  return {
    readResolvedRefundCreditNoteCoverage: mocks.readResolvedRefundCreditNoteCoverage,
    // #4936: the pre-filter's bulk reversal read is the real one, over `linkFindMany`.
    readCardRefundReversalCentsByPayment: actual.readCardRefundReversalCentsByPayment,
    // The real composition over the mocked halves, less live reversals (#4369).
    sumRefundCreditNoteCoverageCents: async (paymentId: string, resolved: { coveredCents: number }) => {
      const reversed = (await actual.readCardRefundReversalCentsByPayment([paymentId])).get(paymentId) ?? 0;
      return Math.max(0, (await mocks.sumCovered(paymentId)) + resolved.coveredCents - reversed);
    },
    findResolvedBookingInvoiceCreate: vi.fn().mockResolvedValue(null),
  };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    payment: {
      findMany: mocks.findMany,
      // #6010: the void hold asks only whether it is a card payment.
      findUnique: async () => ({ source: "STRIPE" }),
    },
    // #6010: no create row raised a voided note here, so none is a "Paid another way" close's.
    xeroSyncOperation: { findFirst: async () => null },
    // #4936: the pre-filter's one read of the candidates' active refund-note links.
    xeroObjectLink: { findMany: mocks.linkFindMany },
    // #3635 round-3 R1: no refund row names a late capture unless a test says so.
    paymentRefund: { findMany: async () => [] },
  },
}));

// #4936: the pre-filter's bulk link read is the real one, over `linkFindMany`.
vi.mock("@/lib/xero-sync", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-sync")),
  sumCoveredRefundCreditNoteCents: mocks.sumCovered,
}));

// #2902: the flagged amount is the provider-backed cash refund evidence, not
// the refundedAmountCents mirror. Resolution rules are unit-tested in
// stripe-cash-refund-evidence.test.ts; here it defaults to cash === mirror so
// the pre-#2902 scenarios keep their meaning.
vi.mock("@/lib/stripe-cash-refund-evidence", () => ({
  resolveStripeCashRefundEvidence: mocks.resolveEvidence,
}));

import { getBookingProviderMismatches } from "@/lib/booking-provider-mismatches";
import {
  REFUND_CREDIT_NOTE_GRACE_HOURS,
  getRefundsMissingXeroCreditNotes,
} from "@/lib/xero-admin-health";
import { readRefundCreditNoteGap } from "@/lib/xero-refund-credit-note-gap";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sumCovered.mockResolvedValue(0);
  mocks.linkFindMany.mockResolvedValue([]);
  mocks.readPaidAnotherWayUncoveredCents.mockResolvedValue(0);
  mocks.readResolvedRefundCreditNoteCoverage.mockResolvedValue({
    coveredCents: 0,
    correlationKeys: [],
    operationIds: [],
    unreadableOperationIds: [],
    countedRows: [],
  });
  mocks.resolveEvidence.mockImplementation(
    async (payment: { refundedAmountCents: number }) => ({
      cashRefundCents: payment.refundedAmountCents,
      countedRefundCents: payment.refundedAmountCents,
      refundLedgerRowCount: 1,
      accountCreditCents: 0,
      source: "provider-ledger",
    })
  );
});

describe("getRefundsMissingXeroCreditNotes (issue #818/#1162)", () => {
  it("queries refunded, invoiced Stripe payments past the grace window without the credit-note flag", async () => {
    mocks.findMany.mockResolvedValue([]);
    const now = new Date("2026-06-21T12:00:00.000Z");

    const result = await getRefundsMissingXeroCreditNotes({ now });

    expect(result).toEqual({ count: 0, payments: [] });
    const where = mocks.findMany.mock.calls[0][0].where;
    expect(where.source).toBe("STRIPE");
    expect(where.refundedAmountCents).toEqual({ gt: 0 });
    // The single-note xeroRefundCreditNoteId filter is dropped: coverage is now
    // computed per payment so multi-note refunds are handled.
    expect(where.xeroRefundCreditNoteId).toBeUndefined();
    expect(where.xeroInvoiceId).toEqual({ not: null });
    expect(where.updatedAt.lt).toEqual(
      new Date(now.getTime() - REFUND_CREDIT_NOTE_GRACE_HOURS * 60 * 60 * 1000),
    );
  });

  it("formats divergent payments with member context and honours the limit", async () => {
    mocks.findMany.mockResolvedValue([
      {
        id: "pay_1",
        bookingId: "book_1",
        refundedAmountCents: 4200,
        updatedAt: new Date("2026-06-19T00:00:00.000Z"),
        booking: {
          member: {
            firstName: "Sam",
            lastName: "Lee",
            email: "sam@example.com",
          },
        },
      },
    ]);
    mocks.sumCovered.mockResolvedValue(0);

    const result = await getRefundsMissingXeroCreditNotes({ limit: 1 });

    expect(result.count).toBe(1);
    expect(result.payments[0]).toEqual({
      paymentId: "pay_1",
      bookingId: "book_1",
      memberName: "Sam Lee",
      memberEmail: "sam@example.com",
      refundedAmountCents: 4200,
      cashRefundedCents: 4200,
      uncoveredCents: 4200,
      paidAnotherWayUncoveredCents: 0,
      cardNoteRaisableCents: 4200,
      refundedAt: "2026-06-19T00:00:00.000Z",
    });
  });

  // #3924 round 8 (money review, `INV-PAY-122`): the part of the gap a card
  // note must not fill - never more than the gap itself.
  it("MUTATION: says how much of the gap is a paid-another-way close's bank cash its own notes do not cover", async () => {
    const row = (id: string, refundedAmountCents: number) => ({
      id,
      bookingId: `book_${id}`,
      refundedAmountCents,
      updatedAt: new Date("2026-06-19T00:00:00.000Z"),
      booking: { member: { firstName: "Sam", lastName: "Lee", email: "sam@example.com" } },
    });
    mocks.findMany.mockResolvedValue([row("pay_close", 8000), row("pay_capped", 3000)]);
    mocks.sumCovered.mockImplementation(async (paymentId: string) => (paymentId === "pay_capped" ? 1000 : 0));
    mocks.readPaidAnotherWayUncoveredCents.mockResolvedValue(3000);

    const result = await getRefundsMissingXeroCreditNotes();

    expect(mocks.readPaidAnotherWayUncoveredCents).toHaveBeenCalledWith(expect.anything(), "pay_close");
    expect(result.payments.map((payment) => [payment.uncoveredCents, payment.paidAnotherWayUncoveredCents])).toEqual([
      [8000, 3000],
      [2000, 2000],
    ]);
  });

  it("counts a hand-resolved note's amount as covered, and still lists a later refund beyond it (#3635 round 4)", async () => {
    // $50 refunded, its note raised by hand and resolved; then $30 more.
    const row = (id: string, refundedAmountCents: number) => ({
      id,
      bookingId: `book_${id}`,
      refundedAmountCents,
      updatedAt: new Date("2026-06-19T00:00:00.000Z"),
      booking: { member: { firstName: "Sam", lastName: "Lee", email: "sam@example.com" } },
    });
    mocks.findMany.mockResolvedValue([row("pay_only_resolved", 5000), row("pay_second_refund", 8000)]);
    mocks.readResolvedRefundCreditNoteCoverage.mockResolvedValue({
      coveredCents: 5000,
      correlationKeys: ["payment:x:refund-credit-note:5000:v2"],
      operationIds: ["op_note"],
      unreadableOperationIds: [],
      countedRows: [],
    });

    const result = await getRefundsMissingXeroCreditNotes();

    // The first is covered by the hand-made note, so the self-heal leaves it;
    // the second is listed for exactly the $30 no note covers.
    expect(result.payments).toEqual([
      expect.objectContaining({ paymentId: "pay_second_refund", uncoveredCents: 3000 }),
    ]);
  });

  it("flags only the still-uncovered remainder and drops fully-covered refunds", async () => {
    mocks.findMany.mockResolvedValue([
      {
        id: "pay_partial",
        bookingId: "book_1",
        refundedAmountCents: 8000,
        updatedAt: new Date("2026-06-19T00:00:00.000Z"),
        booking: {
          member: { firstName: "Sam", lastName: "Lee", email: "sam@example.com" },
        },
      },
      {
        id: "pay_covered",
        bookingId: "book_2",
        refundedAmountCents: 5000,
        updatedAt: new Date("2026-06-19T00:00:00.000Z"),
        booking: {
          member: { firstName: "Jo", lastName: "Ng", email: "jo@example.com" },
        },
      },
    ]);
    mocks.sumCovered.mockImplementation(async (paymentId: string) =>
      paymentId === "pay_partial" ? 5000 : 5000,
    );

    const result = await getRefundsMissingXeroCreditNotes();

    expect(result.count).toBe(1);
    expect(result.payments).toEqual([
      {
        paymentId: "pay_partial",
        bookingId: "book_1",
        memberName: "Sam Lee",
        memberEmail: "sam@example.com",
        refundedAmountCents: 8000,
        cashRefundedCents: 8000,
        uncoveredCents: 3000,
        paidAnotherWayUncoveredCents: 0,
        cardNoteRaisableCents: 3000,
        refundedAt: "2026-06-19T00:00:00.000Z",
      },
    ]);
  });

  it("excludes account-credit-only cancellations and flags only the cash-uncovered remainder (#2902)", async () => {
    mocks.findMany.mockResolvedValue([
      {
        // Account-credit-only cancellation: mirror > 0, cash evidence 0.
        id: "pay_credit_only",
        bookingId: "book_credit",
        refundedAmountCents: 34100,
        updatedAt: new Date("2026-06-19T00:00:00.000Z"),
        booking: {
          member: { firstName: "Ana", lastName: "Ito", email: "ana@example.com" },
        },
      },
      {
        // Mixed disposition: 9000 mirror of which only 4000 was Stripe cash.
        id: "pay_mixed",
        bookingId: "book_mixed",
        refundedAmountCents: 9000,
        updatedAt: new Date("2026-06-19T00:00:00.000Z"),
        booking: {
          member: { firstName: "Sam", lastName: "Lee", email: "sam@example.com" },
        },
      },
    ]);
    mocks.resolveEvidence.mockImplementation(async (payment: { id: string }) =>
      payment.id === "pay_credit_only"
        ? {
            cashRefundCents: 0,
            countedRefundCents: 0,
            refundLedgerRowCount: 0,
            accountCreditCents: 34100,
            source: "legacy-mirror",
          }
        : {
            cashRefundCents: 4000,
            countedRefundCents: 4000,
            refundLedgerRowCount: 1,
            accountCreditCents: 0,
            source: "provider-ledger",
          }
    );
    mocks.sumCovered.mockResolvedValue(1000);

    const result = await getRefundsMissingXeroCreditNotes();

    // The credit-only payment never reaches the coverage query at all.
    expect(mocks.sumCovered).toHaveBeenCalledTimes(1);
    expect(mocks.sumCovered).toHaveBeenCalledWith("pay_mixed");
    expect(result.count).toBe(1);
    expect(result.payments).toEqual([
      {
        paymentId: "pay_mixed",
        bookingId: "book_mixed",
        memberName: "Sam Lee",
        memberEmail: "sam@example.com",
        refundedAmountCents: 9000,
        cashRefundedCents: 4000,
        uncoveredCents: 3000,
        paidAnotherWayUncoveredCents: 0,
        cardNoteRaisableCents: 3000,
        refundedAt: "2026-06-19T00:00:00.000Z",
      },
    ]);
  });
});

// #4936: the refunded-payment list only grows, so payments its active links
// already cover up to the refunded mirror are dropped in one query before the
// per-payment exact reader. The reader's first read is the cash evidence, so
// `resolveEvidence`'s calls say which payments reached it.
describe("getRefundsMissingXeroCreditNotes link-coverage pre-filter (#4936)", () => {
  const row = (id: string, refundedAmountCents: number) => ({
    id,
    bookingId: `book_${id}`,
    refundedAmountCents,
    updatedAt: new Date("2026-06-19T00:00:00.000Z"),
    booking: { member: { firstName: "Sam", lastName: "Lee", email: "sam@example.com" } },
  });
  const link = (paymentId: string, metadata: Record<string, unknown>) => ({ localId: paymentId, metadata });
  /** The links a read asks for: active ones, or (#6010) every one of the payment's. */
  const serveLinks = (links: Array<ReturnType<typeof link>>) =>
    mocks.linkFindMany.mockImplementation(async ({ where }: { where: { localId: string | { in: string[] } } }) =>
      links.filter(({ localId }) => (typeof where.localId === "string" ? localId === where.localId : where.localId.in.includes(localId))),
    );
  const reachedExactReader = () => mocks.resolveEvidence.mock.calls.map(([payment]) => payment.id);

  it("never asks the exact reader about a payment its links' recorded amounts fully cover", async () => {
    mocks.findMany.mockResolvedValue([row("pay_covered", 5000), row("pay_over", 3000), row("pay_split", 6000)]);
    mocks.linkFindMany.mockResolvedValue([
      link("pay_covered", { amountCents: 5000 }),
      link("pay_over", { amountCents: 3500 }),
      link("pay_split", { amountCents: 2500 }),
      link("pay_split", { amountCents: 3500 }),
    ]);

    const result = await getRefundsMissingXeroCreditNotes();

    expect(reachedExactReader()).toEqual([]);
    expect(result).toEqual({ count: 0, payments: [] });
  });

  it("MUTATION: still reports a payment its links cover by even one cent less than refunded", async () => {
    mocks.findMany.mockResolvedValue([row("pay_short", 5000), row("pay_unlinked", 2000)]);
    mocks.linkFindMany.mockResolvedValue([link("pay_short", { amountCents: 4999 })]);
    mocks.sumCovered.mockImplementation(async (paymentId: string) => (paymentId === "pay_short" ? 4999 : 0));

    const result = await getRefundsMissingXeroCreditNotes();

    expect(reachedExactReader()).toEqual(["pay_short", "pay_unlinked"]);
    expect(result.payments.map((payment) => [payment.paymentId, payment.uncoveredCents])).toEqual([
      ["pay_short", 1],
      ["pay_unlinked", 2000],
    ]);
  });

  it("does not skip on a legacy link with no recorded amount, nor on a link Xero voided, which waits for an officer (#6010)", async () => {
    // The exact reader recovers a legacy link's amount from its create payload;
    // the pre-filter may not, so it counts 0 and lets the exact reader judge.
    mocks.findMany.mockResolvedValue([row("pay_legacy", 5000), row("pay_voided", 5000)]);
    serveLinks([
      link("pay_legacy", { status: "AUTHORISED" }),
      link("pay_voided", { amountCents: 5000, status: "VOIDED" }),
    ]);
    mocks.sumCovered.mockImplementation(async (paymentId: string) => (paymentId === "pay_legacy" ? 2000 : 0));

    const result = await getRefundsMissingXeroCreditNotes();

    expect(reachedExactReader()).toEqual(["pay_legacy", "pay_voided"]);
    expect(result.payments.map((payment) => [payment.paymentId, payment.uncoveredCents])).toEqual([["pay_legacy", 3000]]);
  });

  it("lists and counts only what a card note may be raised for, before the limit: held payments never crowd one out (#6010)", async () => {
    // Sixty older payments wait on an officer alone; the nightly check reads fifty.
    const held = Array.from({ length: 60 }, (_, index) => row(`pay_held_${index}`, 5000));
    mocks.findMany.mockResolvedValue([...held, row("pay_part", 8000), row("pay_plain", 3000)]);
    const voided = [...held.map(({ id }) => id), "pay_part"];
    serveLinks(
      voided.map((id) => ({
        id: `link_${id}`,
        xeroObjectId: `cn_${id}`,
        updatedAt: new Date("2026-06-20T00:00:00.000Z"),
        ...link(id, { amountCents: 5000, status: "VOIDED" }),
      })),
    );

    const result = await getRefundsMissingXeroCreditNotes({ limit: 50 });

    expect(result.count).toBe(2);
    // $80 refunded, a $50 note voided: the other $30 was never raised and still is.
    expect(result.payments.map((payment) => [payment.paymentId, payment.uncoveredCents, payment.cardNoteRaisableCents])).toEqual([
      ["pay_part", 8000, 3000],
      ["pay_plain", 3000, 3000],
    ]);
  });

  it("reads every candidate's links in one query per link kind and keeps count and order with limit 1", async () => {
    mocks.findMany.mockResolvedValue([row("pay_a", 4000), row("pay_covered", 5000), row("pay_b", 3000)]);
    mocks.linkFindMany.mockResolvedValue([link("pay_covered", { amountCents: 5000 })]);

    const result = await getRefundsMissingXeroCreditNotes({ limit: 1 });

    expect(mocks.linkFindMany.mock.calls.slice(0, 2).map(([args]) => args.where)).toEqual([
      {
        localModel: "Payment",
        localId: { in: ["pay_a", "pay_covered", "pay_b"] },
        xeroObjectType: "CREDIT_NOTE",
        role: "REFUND_CREDIT_NOTE",
        active: true,
      },
      {
        localModel: "Payment",
        localId: { in: ["pay_a", "pay_covered", "pay_b"] },
        xeroObjectType: "INVOICE",
        role: "CARD_REFUND_REVERSAL_INVOICE",
        active: true,
      },
    ]);
    expect(result.count).toBe(2);
    expect(result.payments.map((payment) => payment.paymentId)).toEqual(["pay_a"]);
  });

  it("MUTATION: still reports a payment whose notes cover the refund but a live reversal invoice undoes some (#4369)", async () => {
    // `INV-PAY-151`: a reversal invoice in Xero takes its cents off coverage, so
    // notes that cover the mirror no longer settle it; a voided one takes off nothing.
    mocks.findMany.mockResolvedValue([row("pay_reversed", 5000), row("pay_void_reversal", 5000)]);
    const reversal = (paymentId: string, metadata: Record<string, unknown>) => ({
      localId: paymentId,
      role: "CARD_REFUND_REVERSAL_INVOICE",
      metadata,
    });
    mocks.linkFindMany.mockImplementation(async ({ where }: { where: { role: string; localId: unknown } }) =>
      where.role === "CARD_REFUND_REVERSAL_INVOICE"
        ? [
            reversal("pay_reversed", { amountCents: 3000, status: "AUTHORISED" }),
            reversal("pay_void_reversal", { amountCents: 3000, status: "VOIDED" }),
          ].filter((row) => typeof where.localId !== "string" || row.localId === where.localId)
        : [link("pay_reversed", { amountCents: 5000 }), link("pay_void_reversal", { amountCents: 5000 })],
    );
    mocks.sumCovered.mockResolvedValue(5000);

    const result = await getRefundsMissingXeroCreditNotes();

    expect(reachedExactReader()).toEqual(["pay_reversed"]);
    expect(result.payments.map((payment) => [payment.paymentId, payment.uncoveredCents])).toEqual([
      ["pay_reversed", 3000],
    ]);
  });
});

describe("the booking page over the real refund-note gap", () => {
  // A card-paid booking cancelled wholly to account credit. The booking page's
  // gate reads the refunded-amount mirror, which counts account credit
  // (`INV-PAY-050`); the gap reader then finds no card cash (#2902). Composed,
  // so neither half can pass on a stub of the other.
  const creditOnlyPayment = { id: "pay_credit_only", bookingId: "book_credit", refundedAmountCents: 19500 };
  const creditOnlyBooking = {
    id: "book_credit",
    status: "CANCELLED",
    deletedAt: null,
    waitlistOfferedAt: null,
    waitlistOfferExpiresAt: null,
    noEmails: false,
    member: { email: "ana@example.com" },
    organisation: null,
    payment: {
      id: creditOnlyPayment.id,
      source: "STRIPE",
      refundedAmountCents: creditOnlyPayment.refundedAmountCents,
      xeroInvoiceId: "inv_1",
    },
  };
  const bookingPageMismatches = () =>
    getBookingProviderMismatches("book_credit", {
      deps: {
        db: { booking: { findUnique: async () => creditOnlyBooking } },
        loadEffectiveModuleFlags: (async () => ({ xeroIntegration: true, waitlist: true })) as never,
        getBookingInvoiceSyncFault: async () => null,
        readRefundCreditNoteGap,
      },
    });

  beforeEach(() => {
    mocks.resolveEvidence.mockResolvedValue({
      cashRefundCents: 0,
      countedRefundCents: 0,
      refundLedgerRowCount: 0,
      accountCreditCents: 19500,
      source: "legacy-mirror",
    });
  });

  it("shows no pending refund note for a card-paid booking cancelled wholly to account credit", async () => {
    expect(await bookingPageMismatches()).toEqual([]);
    expect(mocks.resolveEvidence).toHaveBeenCalledWith(
      expect.objectContaining({ id: "pay_credit_only", refundedAmountCents: 19500 }),
      expect.anything(),
    );
    expect(mocks.sumCovered).not.toHaveBeenCalled();
  });

  it("reports a refund note an officer resolved by hand there, while the list and the self-heal still leave the payment out (`INV-INT-025`, #2902)", async () => {
    mocks.readResolvedRefundCreditNoteCoverage.mockResolvedValue({
      coveredCents: 5000,
      correlationKeys: ["payment:pay_credit_only:refund-credit-note:5000:v2"],
      operationIds: ["op_note"],
      unreadableOperationIds: ["op_unreadable"],
      countedRows: [],
    });

    // Done is not absent: the page says an officer resolved it, and that no
    // note is owed, rather than nothing at all or "raise it by hand".
    const mismatches = await bookingPageMismatches();
    expect(mismatches.map((mismatch) => [mismatch.id, mismatch.label])).toEqual([
      ["xero-resolved-in-xero", "Xero refund credit note resolved by hand"],
    ]);
    expect(mismatches[0].description).toContain("The app owes no Xero refund credit note for it");
    expect(mismatches[0].description).not.toMatch(/raise it by hand/i);

    // The reader reports the resolved amount and still measures no cash and no
    // gap, so nothing sizes a note from it; an amount it could not read is
    // still named.
    expect(await readRefundCreditNoteGap(creditOnlyPayment)).toMatchObject({
      cashRefundCents: 0,
      coveredCents: 0,
      uncoveredCents: 0,
      resolvedInXeroCents: 5000,
      unreadableResolvedOperationIds: ["op_unreadable"],
    });

    mocks.findMany.mockResolvedValue([
      {
        ...creditOnlyPayment,
        updatedAt: new Date("2026-06-19T00:00:00.000Z"),
        booking: { member: { firstName: "Ana", lastName: "Ito", email: "ana@example.com" } },
      },
    ]);
    expect(await getRefundsMissingXeroCreditNotes()).toEqual({ count: 0, payments: [] });
    // No coverage is summed for a payment with no note-eligible cash.
    expect(mocks.sumCovered).not.toHaveBeenCalled();
  });
});
