import { describe, expect, it } from "vitest";
import {
  auditCardAppliedCreditDoublePays,
  deriveCardAppliedCreditDoublePayFinding,
  type CardAppliedCreditDoublePayRow,
} from "@/lib/ib-hold-clearing-audit";
import {
  auditIbHoldClearingUnderclears,
  deriveIbHoldClearingFinding,
  formatIbHoldClearingAuditReport,
  resolveIbHoldClearingNotes,
  type IbHoldClearingNote,
  type IbHoldClearingRow,
} from "@/lib/ib-hold-clearing-underclear-audit";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { NOTE_ALLOCATION_ROLE, ROLELESS_ALLOCATION_ROLE } from "@/lib/xero-clearing-allocations";

// When a fixture link was last written; the money readers order by it (#4786).
const LINK_WRITTEN_AT = new Date("2026-06-01T00:00:00.000Z");

function makeNote(overrides: Partial<IbHoldClearingNote> = {}): IbHoldClearingNote {
  return {
    kind: "allocated-clearing-note",
    creditNoteId: "cn_1",
    amountCents: 15000,
    operationStatus: "SUCCEEDED",
    allocatedCents: 15000,
    ...overrides,
  };
}

function makeRow(overrides: Partial<IbHoldClearingRow> = {}): IbHoldClearingRow {
  return {
    paymentId: "pay_1",
    bookingId: "booking_1",
    bookingStatus: "CANCELLED",
    changeFeeCents: 0,
    xeroInvoiceId: "inv_1",
    xeroInvoiceNumber: "INV-001",
    finalPriceCents: 15000,
    xeroAllocatedAppliedCreditCents: 0,
    xeroAllocatedCashCreditCents: 0,
    clearingNotes: [makeNote()],
    paidInCashAfterRelease: false,
    ...overrides,
  };
}

describe("deriveIbHoldClearingFinding (INV-PAY-017 audit sizing)", () => {
  it("accepts a clearing note whose allocation covers the INV-PAY-017 size", () => {
    expect(deriveIbHoldClearingFinding(makeRow())).toBeNull();
  });

  it("returns null for a released hold with no issued invoice", () => {
    expect(
      deriveIbHoldClearingFinding(makeRow({ xeroInvoiceId: null, xeroInvoiceNumber: null })),
    ).toBeNull();
  });

  it("flags a pre-#1597 note allocated only up to the credit-reduced amount", () => {
    const finding = deriveIbHoldClearingFinding(
      makeRow({
        clearingNotes: [
          makeNote({ kind: "refund-note", amountCents: 12345, allocatedCents: 12345 }),
        ],
      }),
    );
    expect(finding?.expectedClearingCents).toBe(15000);
    expect(finding?.allocatedClearingCents).toBe(12345);
    expect(finding?.deltaCents).toBe(2655);
    expect(finding?.invoiceRef).toBe("INV-001");
  });

  it("subtracts only credit allocated to the invoice as a Xero credit note", () => {
    expect(
      deriveIbHoldClearingFinding(
        makeRow({
          xeroAllocatedAppliedCreditCents: 5000,
          clearingNotes: [makeNote({ amountCents: 10000, allocatedCents: 10000 })],
        }),
      ),
    ).toBeNull();
  });

  it("subtracts overpayment cents still held on the invoice as their own cover (#5204)", () => {
    expect(
      deriveIbHoldClearingFinding(
        makeRow({
          xeroAllocatedAppliedCreditCents: 2000,
          xeroAllocatedCashCreditCents: 3000,
          clearingNotes: [makeNote({ amountCents: 10000, allocatedCents: 10000 })],
        }),
      ),
    ).toBeNull();
  });

  it("floors expected clearing at zero when Xero credit notes exceed the invoice", () => {
    expect(
      deriveIbHoldClearingFinding(
        makeRow({ xeroAllocatedAppliedCreditCents: 20000, clearingNotes: [] }),
      ),
    ).toBeNull();
  });

  it("includes any billed change fee in the expected outstanding", () => {
    const finding = deriveIbHoldClearingFinding(makeRow({ changeFeeCents: 1000 }));
    expect(finding?.expectedClearingCents).toBe(16000);
    expect(finding?.deltaCents).toBe(1000);
  });

  // #3535 review: a FAILED operation created nothing, so it clears nothing.
  it("counts nothing for a FAILED newest clearing operation, and reports the invoice fully open", () => {
    const finding = deriveIbHoldClearingFinding(
      makeRow({
        clearingNotes: [
          makeNote({ creditNoteId: null, operationStatus: "FAILED", allocatedCents: 0 }),
        ],
      }),
    );
    expect(finding?.allocatedClearingCents).toBe(0);
    expect(finding?.deltaCents).toBe(15000);
  });

  // #3535 review: a legacy refund note was never allocated by the system.
  it("reports a legacy refund note that nobody allocated as issued but not clearing", () => {
    const finding = deriveIbHoldClearingFinding(
      makeRow({
        clearingNotes: [
          makeNote({ kind: "refund-note", amountCents: 15000, allocatedCents: 0 }),
        ],
      }),
    );
    expect(finding?.deltaCents).toBe(15000);
    const report = formatIbHoldClearingAuditReport(
      {
        scannedReleasedHolds: 1,
        invoiceBearingHolds: 1,
        noInvoiceReleasedHolds: 0,
        underCleared: [finding!],
        totalDeltaCents: 15000,
        paidInCashAfterRelease: [],
      },
      CLUB_FORMAT_TEST,
    );
    expect(report).toContain(
      "refund note (before #3535) issued, invoice NOT cleared unless allocated by hand ($150.00, SUCCEEDED; $0.00 allocated)",
    );
    expect(report).not.toContain("Nothing to repair");
  });

  it("counts a legacy refund note as far as someone allocated it by hand", () => {
    expect(
      deriveIbHoldClearingFinding(
        makeRow({
          clearingNotes: [makeNote({ kind: "refund-note", allocatedCents: 15000 })],
        }),
      ),
    ).toBeNull();
  });

  it("reports a hold with no clearing note at all as fully open", () => {
    const finding = deriveIbHoldClearingFinding(makeRow({ clearingNotes: [] }));
    expect(finding?.allocatedClearingCents).toBe(0);
    expect(finding?.deltaCents).toBe(15000);
    expect(finding?.clearingNotes).toEqual([]);
  });
});

describe("resolveIbHoldClearingNotes (#3535: both note shapes)", () => {
  it("reads the clearing note's allocations off the booking's allocation links, once each", () => {
    expect(
      resolveIbHoldClearingNotes({
        operations: [
          {
            localModel: "Booking",
            status: "SUCCEEDED",
            xeroObjectId: "cn_clear",
            requestPayload: { invoiceId: "inv_1", refundAmountCents: 41000, clearsUnpaidInvoice: true },
          },
        ],
        allocationLinks: [
          { localModel: "Booking", role: NOTE_ALLOCATION_ROLE, metadata: { creditNoteId: "cn_clear", invoiceId: "inv_1", amountCents: 30000 }, updatedAt: LINK_WRITTEN_AT },
          { localModel: "Booking", role: NOTE_ALLOCATION_ROLE, metadata: { creditNoteId: "cn_clear", invoiceId: "inv_supp", amountCents: 11000 }, updatedAt: LINK_WRITTEN_AT },
          // The inbound reconcile's copy of the first allocation.
          { localModel: "Booking", role: NOTE_ALLOCATION_ROLE, metadata: { creditNoteId: "cn_clear", invoiceId: "inv_1", amountCents: 30000 }, updatedAt: LINK_WRITTEN_AT },
          // A payment-anchored allocation is the refund note's, not this one's.
          { localModel: "Payment", role: ROLELESS_ALLOCATION_ROLE, metadata: { creditNoteId: "cn_other", invoiceId: "inv_1", amountCents: 999 }, updatedAt: LINK_WRITTEN_AT },
        ],
        xeroRefundCreditNoteId: null,
      }),
    ).toEqual([
      {
        kind: "allocated-clearing-note",
        creditNoteId: "cn_clear",
        amountCents: 41000,
        operationStatus: "SUCCEEDED",
        allocatedCents: 41000,
      },
    ]);
  });

  it("gives a FAILED clearing operation no note and no allocation", () => {
    expect(
      resolveIbHoldClearingNotes({
        operations: [
          {
            localModel: "Booking",
            status: "FAILED",
            xeroObjectId: null,
            requestPayload: { queueType: "MODIFICATION_CREDIT_NOTE", refundAmountCents: 15000 },
          },
        ],
        allocationLinks: [],
        xeroRefundCreditNoteId: null,
      }),
    ).toEqual([
      {
        kind: "allocated-clearing-note",
        creditNoteId: null,
        amountCents: 15000,
        operationStatus: "FAILED",
        allocatedCents: 0,
      },
    ]);
  });

  it("reads an older refund note's size and any hand allocation on the payment", () => {
    expect(
      resolveIbHoldClearingNotes({
        operations: [
          {
            localModel: "Payment",
            status: "SUCCEEDED",
            xeroObjectId: "cn_refund",
            requestPayload: { allocation: { invoiceId: "inv_1", amount: 150 } },
          },
        ],
        allocationLinks: [
          // The inbound mirror of a refund note links its hand allocation role-less.
          { localModel: "Payment", role: ROLELESS_ALLOCATION_ROLE, metadata: { creditNoteId: "cn_refund", invoiceId: "inv_1", amountCents: 5000 }, updatedAt: LINK_WRITTEN_AT },
        ],
        xeroRefundCreditNoteId: "cn_refund",
      }),
    ).toEqual([
      {
        kind: "refund-note",
        creditNoteId: "cn_refund",
        amountCents: 15000,
        operationStatus: "SUCCEEDED",
        allocatedCents: 5000,
      },
    ]);
  });

  it("keeps a refund note known only from the payment's link field, size unknown", () => {
    expect(
      resolveIbHoldClearingNotes({ operations: [], allocationLinks: [], xeroRefundCreditNoteId: "cn_1" }),
    ).toEqual([
      { kind: "refund-note", creditNoteId: "cn_1", amountCents: null, operationStatus: null, allocatedCents: 0 },
    ]);
  });

  it("takes the newest operation per shape and reports both shapes when both exist", () => {
    const notes = resolveIbHoldClearingNotes({
      operations: [
        { localModel: "Booking", status: "FAILED", xeroObjectId: null, requestPayload: { refundAmountCents: 2655 } },
        { localModel: "Booking", status: "SUCCEEDED", xeroObjectId: "cn_old", requestPayload: { refundAmountCents: 999 } },
        { localModel: "Payment", status: "SUCCEEDED", xeroObjectId: "cn_1", requestPayload: { refundAmountCents: 12345 } },
      ],
      allocationLinks: [],
      xeroRefundCreditNoteId: "cn_1",
    });
    expect(notes.map((note) => [note.kind, note.operationStatus, note.amountCents])).toEqual([
      ["allocated-clearing-note", "FAILED", 2655],
      ["refund-note", "SUCCEEDED", 12345],
    ]);
  });
});

// #4786: a clearing note's PARTIAL retry can close a note whose allocation an
// older repair linked role-less (`CREDIT_NOTE_ALLOCATION`). The audit counts
// each allocation once, by whichever links record it (`distinctClearingAllocations`).
describe("resolveIbHoldClearingNotes reads role-less allocation links (#4786)", () => {
  const clearingOperation = {
    localModel: "Booking",
    status: "SUCCEEDED",
    xeroObjectId: "cn_clear",
    requestPayload: { invoiceId: "inv_1", refundAmountCents: 30000 },
  };
  const link = (role: string, amountCents: number | undefined, invoiceId = "inv_1", updatedAt = "2026-06-01T00:00:00.000Z") => ({
    localModel: "Booking",
    role,
    metadata: { creditNoteId: "cn_clear", invoiceId, amountCents },
    updatedAt: new Date(updatedAt),
  });
  const allocated = (allocationLinks: Array<ReturnType<typeof link>>) =>
    resolveIbHoldClearingNotes({ operations: [clearingOperation], allocationLinks, xeroRefundCreditNoteId: null })[0]
      ?.allocatedCents;

  it("counts an allocation linked with the note's own role only", () => {
    expect(allocated([link(NOTE_ALLOCATION_ROLE, 30000)])).toBe(30000);
  });

  it("MUTATION: counts an allocation linked only role-less", () => {
    expect(allocated([link(ROLELESS_ALLOCATION_ROLE, 30000)])).toBe(30000);
  });

  it("MUTATION: the inbound mirror's own-role link and the role-less one for the same allocation count once", () => {
    expect(allocated([link(ROLELESS_ALLOCATION_ROLE, 30000), link(NOTE_ALLOCATION_ROLE, 30000)])).toBe(30000);
  });

  // The inbound mirror writes one own-role link per note and invoice carrying
  // the note's applications to it SUMMED, beside the builder's per-allocation
  // link and any role-less piece. Adding them would double the cleared figure
  // and hide an under-clear, so the newest per note and invoice counts.
  it("MUTATION: a role-less piece and the mirror's summed link count the summed figure once, never 60000", () => {
    const rolelessPiece = link(ROLELESS_ALLOCATION_ROLE, 10000, "inv_1", "2026-06-01T00:00:00.000Z");
    const builderPiece = link(NOTE_ALLOCATION_ROLE, 20000, "inv_1", "2026-06-02T00:00:00.000Z");
    const mirrorSum = link(NOTE_ALLOCATION_ROLE, 30000, "inv_1", "2026-06-03T00:00:00.000Z");
    expect(allocated([rolelessPiece, builderPiece, mirrorSum])).toBe(30000);
    expect(allocated([mirrorSum, rolelessPiece])).toBe(30000);
  });

  it("MUTATION: the builder's per-allocation link and the mirror's summed link count once", () => {
    const builderPiece = link(NOTE_ALLOCATION_ROLE, 20000, "inv_1", "2026-06-01T00:00:00.000Z");
    const mirrorSum = link(NOTE_ALLOCATION_ROLE, 30000, "inv_1", "2026-06-03T00:00:00.000Z");
    expect(allocated([mirrorSum, builderPiece])).toBe(30000);
  });

  it("before the mirror writes, two pieces on one invoice count one - the audit then reports an under-clear the mirror's next write clears", () => {
    expect(
      allocated([
        link(ROLELESS_ALLOCATION_ROLE, 10000, "inv_1", "2026-06-01T00:00:00.000Z"),
        link(NOTE_ALLOCATION_ROLE, 20000, "inv_1", "2026-06-02T00:00:00.000Z"),
      ]),
    ).toBe(20000);
  });

  it("MUTATION: a role-less link written after the mirror's own-role sum never replaces it", () => {
    expect(
      allocated([
        link(NOTE_ALLOCATION_ROLE, 30000, "inv_1", "2026-06-03T00:00:00.000Z"),
        link(ROLELESS_ALLOCATION_ROLE, 10000, "inv_1", "2026-06-05T00:00:00.000Z"),
      ]),
    ).toBe(30000);
  });

  it.each([
    ["no amount", undefined],
    ["a zero amount", 0],
    ["a negative amount", -500],
  ])("MUTATION: a newer own-role link with %s never hides an older one on the same note and invoice", (_label, amountCents) => {
    expect(
      allocated([
        link(NOTE_ALLOCATION_ROLE, 30000, "inv_1", "2026-06-01T00:00:00.000Z"),
        link(NOTE_ALLOCATION_ROLE, amountCents, "inv_1", "2026-06-03T00:00:00.000Z"),
      ]),
    ).toBe(30000);
  });

  it("each invoice's application counts, the primary and a supplementary one", () => {
    expect(allocated([link(NOTE_ALLOCATION_ROLE, 20000), link(ROLELESS_ALLOCATION_ROLE, 10000, "inv_supp")])).toBe(30000);
  });

  it("MUTATION: a role-less link with no amount, or a link with any other role, counts nothing", () => {
    expect(allocated([link(ROLELESS_ALLOCATION_ROLE, undefined)])).toBe(0);
    expect(allocated([link("APPLIED_CREDIT_ALLOCATION", 30000)])).toBe(0);
  });

  it("reads a refund note's links on the payment once per invoice, and only that note's", () => {
    const notes = resolveIbHoldClearingNotes({
      operations: [],
      allocationLinks: [
        { localModel: "Payment", role: ROLELESS_ALLOCATION_ROLE, metadata: { creditNoteId: "cn_refund", invoiceId: "inv_1", amountCents: 5000 }, updatedAt: LINK_WRITTEN_AT },
        { localModel: "Payment", role: NOTE_ALLOCATION_ROLE, metadata: { creditNoteId: "cn_refund", invoiceId: "inv_1", amountCents: 5000 }, updatedAt: LINK_WRITTEN_AT },
        { localModel: "Payment", role: ROLELESS_ALLOCATION_ROLE, metadata: { creditNoteId: "cn_other", invoiceId: "inv_1", amountCents: 999 }, updatedAt: LINK_WRITTEN_AT },
      ],
      xeroRefundCreditNoteId: "cn_refund",
    });
    expect(notes).toEqual([
      { kind: "refund-note", creditNoteId: "cn_refund", amountCents: null, operationStatus: null, allocatedCents: 5000 },
    ]);
  });
});

describe("auditIbHoldClearingUnderclears (#3535 scan)", () => {
  it("judges each released hold by the ledger the release reads and what its notes allocated", async () => {
    const payments = [
      // Released after #3535, applied credit allocated to the invoice: cleared
      // by the allocated note at 10000 — correct, not flagged.
      {
        id: "pay_new",
        bookingId: "booking_new",
        changeFeeCents: 0,
        xeroInvoiceId: "inv_new",
        xeroInvoiceNumber: "INV-NEW",
        xeroRefundCreditNoteId: null,
        booking: { finalPriceCents: 15000, status: "CANCELLED" },
      },
      // Released after #3535, but its clearing operation FAILED: fully open.
      {
        id: "pay_failed",
        bookingId: "booking_failed",
        changeFeeCents: 0,
        xeroInvoiceId: "inv_failed",
        xeroInvoiceNumber: "INV-FAILED",
        xeroRefundCreditNoteId: null,
        booking: { finalPriceCents: 15000, status: "CANCELLED" },
      },
      // Released before #3535: a refund note nobody allocated.
      {
        id: "pay_old",
        bookingId: "booking_old",
        changeFeeCents: 0,
        xeroInvoiceId: "inv_old",
        xeroInvoiceNumber: "INV-OLD",
        xeroRefundCreditNoteId: "cn_old",
        booking: { finalPriceCents: 15000, status: "CANCELLED" },
      },
      // Released after #3535; its operation A FAILED and a retry B (queue type
      // column null, written before the builder stamped it) created and
      // allocated the note: cleared, not flagged.
      {
        id: "pay_retried",
        bookingId: "booking_retried",
        changeFeeCents: 0,
        xeroInvoiceId: "inv_retried",
        xeroInvoiceNumber: "INV-RETRIED",
        xeroRefundCreditNoteId: null,
        booking: { finalPriceCents: 15000, status: "CANCELLED" },
      },
      // Released after #3535, then the member's transfer landed: the pending
      // note was retired and the member credited. Not an under-clear.
      {
        id: "pay_cash",
        bookingId: "booking_cash",
        changeFeeCents: 0,
        xeroInvoiceId: "inv_cash",
        xeroInvoiceNumber: "INV-CASH",
        xeroRefundCreditNoteId: null,
        booking: { finalPriceCents: 15000, status: "CANCELLED" },
      },
      // No invoice: skipped.
      {
        id: "pay_none",
        bookingId: "booking_none",
        changeFeeCents: 0,
        xeroInvoiceId: null,
        xeroInvoiceNumber: null,
        xeroRefundCreditNoteId: null,
        booking: { finalPriceCents: 5000, status: "CANCELLED" },
      },
    ];
    const allocatedByBooking: Record<string, number> = { booking_new: 5000 };
    const operations = [
      {
        localModel: "Booking",
        localId: "booking_new",
        status: "SUCCEEDED",
        xeroObjectId: "cn_new",
        requestPayload: { refundAmountCents: 10000, clearsUnpaidInvoice: true },
      },
      {
        localModel: "Booking",
        localId: "booking_failed",
        status: "FAILED",
        xeroObjectId: null,
        requestPayload: { queueType: "MODIFICATION_CREDIT_NOTE", refundAmountCents: 15000 },
      },
      {
        localModel: "Payment",
        localId: "pay_old",
        status: "SUCCEEDED",
        xeroObjectId: "cn_old",
        requestPayload: { refundAmountCents: 15000 },
      },
      // Newest first, as the query orders them: retry B, then the FAILED A.
      {
        localModel: "Booking",
        localId: "booking_retried",
        status: "SUCCEEDED",
        xeroObjectId: "cn_retried",
        requestPayload: { invoiceId: "inv_retried", refundAmountCents: 15000, clearsUnpaidInvoice: true },
      },
      {
        localModel: "Booking",
        localId: "booking_retried",
        status: "FAILED",
        xeroObjectId: null,
        requestPayload: { queueType: "MODIFICATION_CREDIT_NOTE", refundAmountCents: 15000 },
      },
      {
        localModel: "Booking",
        localId: "booking_cash",
        status: "CANCELLED",
        xeroObjectId: null,
        requestPayload: { queueType: "MODIFICATION_CREDIT_NOTE", refundAmountCents: 15000 },
      },
    ];
    const links = [
      {
        localModel: "Booking",
        localId: "booking_new",
        xeroObjectType: "ALLOCATION",
        role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
        metadata: { creditNoteId: "cn_new", invoiceId: "inv_new", amountCents: 10000 },
        updatedAt: new Date("2026-06-03T00:00:00.000Z"),
      },
      // #4786: an older piece of the same note's application to that invoice,
      // which the newer link above already holds summed: read by its
      // `updatedAt`, never added to it nor taken for it.
      {
        localModel: "Booking",
        localId: "booking_new",
        xeroObjectType: "ALLOCATION",
        role: "CREDIT_NOTE_ALLOCATION",
        metadata: { creditNoteId: "cn_new", invoiceId: "inv_new", amountCents: 4000 },
        updatedAt: new Date("2026-06-01T00:00:00.000Z"),
      },
      {
        localModel: "Booking",
        localId: "booking_retried",
        xeroObjectType: "ALLOCATION",
        role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
        metadata: { creditNoteId: "cn_retried", invoiceId: "inv_retried", amountCents: 15000 },
        updatedAt: LINK_WRITTEN_AT,
      },
      {
        localModel: "Payment",
        localId: "pay_cash",
        xeroObjectType: "PAYMENT",
        role: "INVOICE_PAYMENT",
        metadata: { invoiceId: "inv_cash", amount: 150, status: "AUTHORISED" },
      },
    ];
    const operationQueries: unknown[] = [];
    const matches = (
      arms: Array<{ localModel: string; localId: string }>,
      row: { localModel: string; localId: string },
    ) => arms.some((arm) => arm.localModel === row.localModel && arm.localId === row.localId);

    const fakeDb = {
      payment: { findMany: async () => payments },
      memberCreditNoteAllocation: {
        aggregate: async ({ where }: { where: { appliedToBookingId: string } }) => ({
          _sum: { amountCents: allocatedByBooking[where.appliedToBookingId] ?? 0 },
        }),
      },
      // #5204: no overpayment cents held on the invoice.
      memberCreditCashAllocation: { aggregate: async () => ({ _sum: { heldCents: null } }) },
      xeroSyncOperation: {
        findMany: async (query: { where: { OR: Array<{ localModel: string; localId: string }> } }) => {
          operationQueries.push(query);
          return operations.filter((op) => matches(query.where.OR, op));
        },
      },
      xeroObjectLink: {
        // Only the selected columns, as Prisma returns them.
        findMany: async (query: { where: { OR: Array<{ localModel: string; localId: string }> }; select: Record<string, boolean> }) =>
          links
            .filter((link) => matches(query.where.OR, link))
            .map((link) => Object.fromEntries(Object.entries(link).filter(([column]) => query.select[column]))),
      },
    };

    const result = await auditIbHoldClearingUnderclears({ db: fakeDb as never });

    expect(result.invoiceBearingHolds).toBe(5);
    expect(result.noInvoiceReleasedHolds).toBe(1);
    expect(result.underCleared.map((finding) => [finding.bookingId, finding.deltaCents])).toEqual([
      ["booking_failed", 15000],
      ["booking_old", 15000],
    ]);
    expect(result.totalDeltaCents).toBe(30000);
    expect(result.paidInCashAfterRelease.map((hold) => hold.bookingId)).toEqual(["booking_cash"]);
    const report = formatIbHoldClearingAuditReport(result, CLUB_FORMAT_TEST);
    expect(report).toContain("Paid in cash after release, note retired - NO credit note is owed");
    expect(report).toContain(
      "booking booking_cash (payment pay_cash), invoice INV-CASH: clearing note (#3535) retired before it was sent ($150.00, CANCELLED)",
    );
    // Both shapes are asked for: the booking's clearing note and the payment's
    // refund note.
    expect(operationQueries[0]).toMatchObject({
      where: {
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        OR: [
          { localModel: "Booking", localId: "booking_new" },
          { localModel: "Payment", localId: "pay_new", queueType: "REFUND_CREDIT_NOTE" },
        ],
      },
    });
  });
});

function makeCardRow(
  overrides: Partial<CardAppliedCreditDoublePayRow> = {},
): CardAppliedCreditDoublePayRow {
  return {
    paymentId: "pay_card_1",
    bookingId: "booking_card_1",
    bookingStatus: "PAID",
    paymentStatus: "SUCCEEDED",
    paymentSource: "STRIPE",
    // Pre-fix double-pay: full charge, no mirror, unallocated ledger credit.
    amountCents: 10000,
    creditAppliedCents: 0,
    finalPriceCents: 10000,
    ledgerAppliedCents: 3000,
    ...overrides,
  };
}

describe("deriveCardAppliedCreditDoublePayFinding (#1641 card double-pay)", () => {
  it("flags a full-price card capture that consumed unallocated applied credit", () => {
    const finding = deriveCardAppliedCreditDoublePayFinding(makeCardRow());
    expect(finding).not.toBeNull();
    expect(finding?.strandExposureCents).toBe(3000);
  });

  it("returns null when the booking carries no unallocated applied credit", () => {
    expect(
      deriveCardAppliedCreditDoublePayFinding(
        makeCardRow({ ledgerAppliedCents: 0 }),
      ),
    ).toBeNull();
  });

  it("does NOT flag a #1641-fixed booking (positive mirror, effective charge)", () => {
    // A fixed card booking: charged the effective 7000, mirror = applied 3000, and
    // its BOOKING_APPLIED rows are stamped so the unallocated ledger sum is 0.
    // Every discriminating clause fails, so it never appears.
    expect(
      deriveCardAppliedCreditDoublePayFinding(
        makeCardRow({
          amountCents: 7000,
          creditAppliedCents: 3000,
          ledgerAppliedCents: 0,
        }),
      ),
    ).toBeNull();
    // Even if a fixed booking still had an unallocated row transiently, the
    // positive mirror + effective amount exclude it.
    expect(
      deriveCardAppliedCreditDoublePayFinding(
        makeCardRow({
          amountCents: 7000,
          creditAppliedCents: 3000,
          ledgerAppliedCents: 3000,
        }),
      ),
    ).toBeNull();
  });
});

describe("auditCardAppliedCreditDoublePays (#1641 card scan)", () => {
  it("enumerates only the realized card double-pays and sizes the restore", async () => {
    const payments = [
      // A pre-fix double-pay (should be flagged).
      {
        id: "pay_bad",
        bookingId: "booking_bad",
        source: "STRIPE",
        amountCents: 10000,
        creditAppliedCents: 0,
        status: "SUCCEEDED",
        booking: { finalPriceCents: 10000, status: "PAID" },
      },
      // A no-credit card payment (ledger sum 0 -> not flagged).
      {
        id: "pay_nocredit",
        bookingId: "booking_nocredit",
        source: "STRIPE",
        amountCents: 8000,
        creditAppliedCents: 0,
        status: "SUCCEEDED",
        booking: { finalPriceCents: 8000, status: "PAID" },
      },
      // A #1641-fixed booking (effective charge + positive mirror -> not flagged).
      {
        id: "pay_fixed",
        bookingId: "booking_fixed",
        source: "STRIPE",
        amountCents: 7000,
        creditAppliedCents: 3000,
        status: "SUCCEEDED",
        booking: { finalPriceCents: 10000, status: "PAID" },
      },
    ];
    const ledgerByBooking: Record<string, number> = {
      // stored negative; the pre-fix booking has 3000 unallocated applied credit
      booking_bad: -3000,
      booking_nocredit: 0,
      // the fixed booking's rows are stamped -> unallocated sum is 0
      booking_fixed: 0,
    };

    const fakeDb = {
      payment: {
        findMany: async () => payments,
      },
      memberCredit: {
        aggregate: async ({
          where,
        }: {
          where: { appliedToBookingId: string };
        }) => ({
          _sum: {
            amountCents: ledgerByBooking[where.appliedToBookingId] ?? 0,
          },
        }),
      },
    };

    const result = await auditCardAppliedCreditDoublePays({
      db: fakeDb as never,
    });

    expect(result.scannedCardPayments).toBe(3);
    expect(result.doublePays).toHaveLength(1);
    expect(result.doublePays[0].bookingId).toBe("booking_bad");
    expect(result.doublePaidCents).toBe(3000);
  });
});

describe("formatIbHoldClearingAuditReport (#3302, #3325)", () => {
  // This report's amounts render through the shared `formatCents` (#3325);
  // under the default configuration (en-NZ, NZD) that is a plain "$". Pinned
  // so a future edit back to a hand-rolled prefix is a deliberate decision
  // rather than accidental drift.
  it("renders the total open delta in the club's configured currency", () => {
    const report = formatIbHoldClearingAuditReport({
      scannedReleasedHolds: 0,
      invoiceBearingHolds: 0,
      noInvoiceReleasedHolds: 0,
      underCleared: [],
      totalDeltaCents: 0,
      paidInCashAfterRelease: [],
    }, CLUB_FORMAT_TEST);

    expect(report).toContain("Total open delta:              $0.00");
    expect(report).toContain("No under-cleared invoices. Nothing to repair.");
  });

  // #3302 review (equivalence lens F6): the zero-cents fixture above cannot
  // distinguish the current rendering from mutations that would change a real
  // line — dropping thousands grouping, re-adding a hard-coded prefix, or
  // moving the sign — because all render identically to "$0.00" at zero. A
  // price in the thousands plus a negative delta catches each of them.
  it("groups a >=$1,000 price and puts a negative delta's sign before the currency symbol", () => {
    const finding = {
      bookingId: "booking_1",
      paymentId: "pay_1",
      bookingStatus: "CANCELLED",
      invoiceRef: "INV-001",
      clearingNotes: [],
      finalPriceCents: 123456,
      // Not a value #1597's own sizing can produce (the interface's own
      // comment says "always > 0"); the formatter must still render it as a
      // plain synthetic-but-instructive fixture value — this test is
      // exercising the FORMATTER's every arithmetic branch, not the finding's
      // domain derivation, which `deriveIbHoldClearingFinding` above already
      // covers.
      changeFeeCents: -500,
      xeroAllocatedAppliedCreditCents: 0,
      xeroAllocatedCashCreditCents: 0,
      expectedClearingCents: 122956,
      allocatedClearingCents: 0,
      deltaCents: 122956,
    };
    const report = formatIbHoldClearingAuditReport({
      scannedReleasedHolds: 1,
      invoiceBearingHolds: 1,
      noInvoiceReleasedHolds: 0,
      underCleared: [finding],
      totalDeltaCents: 122956,
      paidInCashAfterRelease: [],
    }, CLUB_FORMAT_TEST);

    // Thousands grouping, as `formatCents` renders it everywhere else: catches
    // a swap back to a hand-rolled `toFixed(2)` (which would print "$1234.56").
    expect(report).toContain("final price:      $1,234.56");
    // The sign sits BEFORE the symbol: catches a mutation that dropped it or
    // rendered the absolute value.
    expect(report).toContain("change fee:       -$5.00");
    // The hard-coded prefix #3325 removed must not come back.
    expect(report).not.toContain("NZ$");
    expect(report).not.toContain("$1234.56");
    expect(report).toContain("clearing notes:   none - the invoice may be fully open");
  });

  // #3535: the operator reads which shape cleared the invoice, and when a size
  // was assumed rather than recorded.
  it("names each clearing note's shape, size and operation status", () => {
    const report = formatIbHoldClearingAuditReport({
      scannedReleasedHolds: 1,
      invoiceBearingHolds: 1,
      noInvoiceReleasedHolds: 0,
      underCleared: [
        {
          bookingId: "booking_1",
          paymentId: "pay_1",
          bookingStatus: "CANCELLED",
          invoiceRef: "INV-001",
          clearingNotes: [
            {
              kind: "allocated-clearing-note",
              creditNoteId: "cn_1",
              amountCents: 1000,
              operationStatus: "PARTIAL",
              allocatedCents: 0,
            },
            {
              kind: "allocated-clearing-note",
              creditNoteId: null,
              amountCents: 15000,
              operationStatus: "FAILED",
              allocatedCents: 0,
            },
            { kind: "refund-note", creditNoteId: "cn_2", amountCents: null, operationStatus: null, allocatedCents: 0 },
          ],
          finalPriceCents: 15000,
          changeFeeCents: 0,
          xeroAllocatedAppliedCreditCents: 0,
          xeroAllocatedCashCreditCents: 0,
          expectedClearingCents: 15000,
          allocatedClearingCents: 0,
          deltaCents: 15000,
        },
      ],
      totalDeltaCents: 15000,
      paidInCashAfterRelease: [],
    }, CLUB_FORMAT_TEST);

    expect(report).toContain(
      "clearing notes:   allocated clearing note (#3535) ($10.00, PARTIAL; $0.00 allocated); clearing note (#3535) NOT created ($150.00, FAILED); refund note (before #3535) issued, invoice NOT cleared unless allocated by hand (size not recorded; $0.00 allocated)",
    );
  });
});
