/**
 * Comparison report v1 (#4627): the JOURNAL identity and the
 * `UNBRIDGED_CHARGE_LINE` finding, judged from a census row. Pure. The same
 * comparison over real door postings on PostgreSQL is in
 * `booking-ledger-journal.realdb.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { journalChargeComparison, withJournalInactiveFinding } from "@/lib/booking-ledger-projection-census-journal";
import { summarizeBookingLedgerCensus } from "@/lib/booking-ledger-projection-census-report";
import type { BookingLedgerCensusRow, CensusLedgerLine } from "@/lib/booking-ledger-projection-census-row";
import { refundRequestHandBackOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { bookingChargeIdentity, type BookingJournalCharges } from "@/lib/member-money";

const B = "census-4627";
const CHARGE = bookingChargeIdentity(B);
const AT = new Date("2026-06-01T00:00:00.000Z");

function line(id: string, overrides: Partial<CensusLedgerLine>): CensusLedgerLine {
  return {
    id, side: "CHARGE", kind: "GUEST_NIGHT", sign: 1, quantity: 1, unitCents: 0, amountCents: 0, bookingGuestId: null,
    nightStart: null, nightEndExclusive: null, anchorKind: "CONFIRMATION", anchorId: B, settlementMethod: null,
    reversesLineId: null, postingKey: `key-${id}`, postedAt: AT, ...overrides,
  };
}

function row(lines: CensusLedgerLine[], journal: Omit<BookingJournalCharges, "journalSince"> & { journalSince?: Date | null } | null, createdAt?: Date): BookingLedgerCensusRow {
  return {
    booking: { id: B, status: "PAID", deletedAt: null, organiserSettled: false, finalPriceCents: 0, ...(createdAt ? { createdAt } : {}) },
    payment: null, transactions: [], refunds: [], credits: [], tasks: [], modifications: [], recoveryOperations: [],
    cancellation: null, appeals: [], groupSettlement: null, groupChild: null, lines,
    journal: journal ? { journalSince: null, ...journal } : null,
  };
}

const nightA = line("n1", { amountCents: 6000, unitCents: 6000 });
const nightB = line("n2", { amountCents: 6000, unitCents: 6000 });
const promo = line("p1", { kind: "PROMOTION", sign: -1, unitCents: 1500, amountCents: -1500 });
const fee = line("f1", { kind: "CHANGE_FEE", amountCents: 2000, unitCents: 2000, anchorKind: "MODIFICATION", postingKey: "modification:m1:change-fee" });
const capture = line("c1", { side: "SETTLEMENT", kind: "CARD_CAPTURE", sign: -1, amountCents: -12500, settlementMethod: "CARD" });
const all = (ids: string[]) => new Set(ids);

describe("the JOURNAL comparison (#4627)", () => {
  it("does not compare a booking whose confirmation is not in the journal: M9 back-posts it", () => {
    expect(journalChargeComparison(row([nightA], null)).identity.status).toBe("NOT_APPLICABLE");
    expect(journalChargeComparison(row([nightA], { charged: false, components: [], bridgedLineIds: all([]) })).identity.status).toBe("NOT_APPLICABLE");
  });

  it("agrees when each live component equals its bridged lines, settlement lines aside", () => {
    const result = journalChargeComparison(row([nightA, nightB, promo, fee, capture], {
      charged: true,
      components: [
        { account: "BOOKING_REVENUE", chargeIdentity: CHARGE, liveGrossCents: 10500 },
        { account: "FEE_REVENUE", chargeIdentity: "modification:m1:change-fee", liveGrossCents: 2000 },
      ],
      bridgedLineIds: all(["n1", "n2", "p1", "f1"]),
    }));
    expect(result.identity).toMatchObject({ identity: "JOURNAL", status: "AGREE", columnCents: 12500, ledgerCents: 12500, deltaCents: 0 });
    expect(result.integrity).toEqual([]);
  });

  it("MUTATION (#4516 review M2): a part \"Paid another way\" close's kept rest counts as its record says, so the journal's close-out agrees", () => {
    const record = { id: "close-1", kind: "CANCELLED_BOOKING_HAND_BACK" as const, status: "COMPLETED" as const, amountCents: 5000, raisedAmountCents: 8000,
      settlementDirection: null, paymentId: null, lateCaptureApprovalIntentId: null, occurrenceKey: "card-refund-paid-another-way:op-1", reason: "" };
    const charges = (closeOutCents: number) => ({
      charged: true,
      components: [
        { account: "BOOKING_REVENUE" as const, chargeIdentity: CHARGE, liveGrossCents: 12000 },
        { account: "BOOKING_REVENUE" as const, chargeIdentity: `booking:${B}:refund-close-out:close-1`, liveGrossCents: closeOutCents },
      ],
      bridgedLineIds: all(["n1", "n2"]),
    });
    const agreed = journalChargeComparison({ ...row([nightA, nightB], charges(3000)), tasks: [record] });
    expect(agreed.identity).toMatchObject({ status: "AGREE", columnCents: 15000, ledgerCents: 15000 });
    // A close-out the record does not say, or whose record is gone, disagrees.
    expect(journalChargeComparison({ ...row([nightA, nightB], charges(2500)), tasks: [record] }).identity).toMatchObject({ status: "DISAGREE", deltaCents: -500 });
    expect(journalChargeComparison(row([nightA, nightB], charges(3000))).identity).toMatchObject({ status: "DISAGREE", deltaCents: 3000 });
  });

  // #5355 review: a declined hand-back's close-out counts its whole amount while it stays kept; put back on the queue
  // (the close-out reversed to zero) and later reduced, it is not read as a part close's rest. MUTATION: falling back
  // to the close's unpaid rest for every task fails the reopened case by the 3000 reduction.
  it("#5355: a declined hand-back's close-out agrees while kept, and still agrees once reopened and reduced", () => {
    const task = { id: "task-1", kind: "CANCELLED_BOOKING_HAND_BACK" as const, settlementDirection: null, paymentId: null, lateCaptureApprovalIntentId: null,
      occurrenceKey: null, reason: "" };
    const charges = (closeOutCents: number) => ({
      charged: true,
      components: [
        { account: "BOOKING_REVENUE" as const, chargeIdentity: CHARGE, liveGrossCents: 12000 },
        { account: "BOOKING_REVENUE" as const, chargeIdentity: `booking:${B}:refund-close-out:task-1`, liveGrossCents: closeOutCents },
      ],
      bridgedLineIds: all(["n1", "n2"]),
    });
    const kept = { ...task, status: "DISMISSED" as const, dismissalOutcome: "CLUB_KEEPS" as const, amountCents: 9000, raisedAmountCents: 9000 };
    expect(journalChargeComparison({ ...row([nightA, nightB], charges(9000)), tasks: [kept] }).identity).toMatchObject({ status: "AGREE", columnCents: 21000 });
    const reopened = { ...task, status: "OPEN" as const, dismissalOutcome: null, amountCents: 6000, raisedAmountCents: 9000 };
    expect(journalChargeComparison({ ...row([nightA, nightB], charges(0)), tasks: [reopened] }).identity).toMatchObject({ status: "AGREE", columnCents: 12000 });
  });

  // #5740: an approved appeal's refund the member declined is cancelled, never kept. MUTATION: reading it as kept agrees
  // with a close-out that recorded $90 of booking income nobody earned.
  it("#5740: a declined appeal's hand-back keeps nothing, so a close-out posted for it disagrees", () => {
    const declined = { id: "task-1", kind: "CANCELLED_BOOKING_HAND_BACK" as const, settlementDirection: null, paymentId: null, lateCaptureApprovalIntentId: null,
      occurrenceKey: refundRequestHandBackOccurrenceKey("rr-1"), reason: "", status: "DISMISSED" as const, dismissalOutcome: "CLUB_KEEPS" as const, amountCents: 9000, raisedAmountCents: 9000 };
    const charge = { account: "BOOKING_REVENUE" as const, chargeIdentity: CHARGE, liveGrossCents: 12000 };
    const closeOut = { account: "BOOKING_REVENUE" as const, chargeIdentity: `booking:${B}:refund-close-out:task-1`, liveGrossCents: 9000 };
    const compare = (components: Array<typeof charge>) =>
      journalChargeComparison({ ...row([nightA, nightB], { charged: true, components, bridgedLineIds: all(["n1", "n2"]) }), tasks: [declined] }).identity;
    expect(compare([charge])).toMatchObject({ status: "AGREE", columnCents: 12000 });
    expect(compare([charge, closeOut])).toMatchObject({ status: "DISAGREE", columnCents: 21000, ledgerCents: 12000 });
  });

  it("counts a kept late capture on the ledger side as the gross the journal still carries (#4516 M4d)", () => {
    const kept = {
      charged: true,
      components: [
        { account: "BOOKING_REVENUE" as const, chargeIdentity: CHARGE, liveGrossCents: 12000 },
        { account: "BOOKING_REVENUE" as const, chargeIdentity: `booking:${B}:kept-capture:pi_kept`, liveGrossCents: 4000 },
      ],
      bridgedLineIds: all(["n1", "n2"]),
    };
    expect(journalChargeComparison(row([nightA, nightB], kept)).identity).toMatchObject({ status: "AGREE", columnCents: 16000, ledgerCents: 16000 });
  });

  it("disagrees when the journal carries a different total from the bridged lines", () => {
    const result = journalChargeComparison(row([nightA, fee], {
      charged: true,
      components: [
        { account: "BOOKING_REVENUE", chargeIdentity: CHARGE, liveGrossCents: 6000 },
        { account: "FEE_REVENUE", chargeIdentity: "modification:m1:change-fee", liveGrossCents: 0 },
      ],
      bridgedLineIds: all(["n1", "f1"]),
    }));
    expect(result.identity).toMatchObject({ status: "DISAGREE", columnCents: 6000, ledgerCents: 8000, deltaCents: -2000 });
  });

  it("agrees when a give-back the charge could not absorb was taken from a change fee: the total is what counts", () => {
    const kept = line("k1", { kind: "CANCELLATION_FEE", anchorKind: "CANCELLATION", amountCents: 1000, unitCents: 1000 });
    const giveBack = line("a1", { side: "ADJUSTMENT", kind: "AGREED_ADJUSTMENT", sign: -1, amountCents: -1500, unitCents: 1500, anchorKind: "REVIEW_TASK" });
    const result = journalChargeComparison(row([kept, fee, giveBack], {
      charged: true,
      components: [
        { account: "BOOKING_REVENUE", chargeIdentity: CHARGE, liveGrossCents: 0 },
        { account: "FEE_REVENUE", chargeIdentity: "modification:m1:change-fee", liveGrossCents: 1500 },
      ],
      bridgedLineIds: all(["k1", "f1", "a1"]),
    }));
    expect(result.identity).toMatchObject({ status: "AGREE", columnCents: 1500, ledgerCents: 1500 });
  });

  it("names a fee reversal by the fee it reverses", () => {
    const back = line("f2", { kind: "CHANGE_FEE", sign: -1, amountCents: -2000, unitCents: 2000, reversesLineId: "f1", postingKey: "reversal:f1" });
    const result = journalChargeComparison(row([nightA, fee, back], {
      charged: true,
      components: [
        { account: "BOOKING_REVENUE", chargeIdentity: CHARGE, liveGrossCents: 6000 },
        { account: "FEE_REVENUE", chargeIdentity: "modification:m1:change-fee", liveGrossCents: 0 },
      ],
      bridgedLineIds: all(["n1", "f1", "f2"]),
    }));
    expect(result.identity.status).toBe("AGREE");
  });

  it("finds a charge line no batch links, as an integrity finding that holds the gate", () => {
    const result = journalChargeComparison(row([nightA, nightB, line("z1", { amountCents: 0 })], {
      charged: true,
      components: [{ account: "BOOKING_REVENUE", chargeIdentity: CHARGE, liveGrossCents: 6000 }],
      bridgedLineIds: all(["n1"]),
    }));
    expect(result.identity.status).toBe("AGREE");
    // The zero-cent line carries no money and is never bridged; the unbridged night is the finding.
    expect(result.integrity).toEqual([expect.objectContaining({ lineId: "n2", kind: "UNBRIDGED_CHARGE_LINE" })]);
  });

  it("raises CONFIRMED_WITHOUT_R01 for a booking created after the journal's first R01, confirmed on the ledger, with none", () => {
    const since = new Date("2026-06-01T00:00:00.000Z");
    const after = new Date("2026-06-02T00:00:00.000Z");
    const skipped = journalChargeComparison(row([nightA], { charged: false, components: [], bridgedLineIds: all([]), journalSince: since }, after));
    expect(skipped.identity.status).toBe("NOT_APPLICABLE");
    expect(skipped.integrity).toEqual([expect.objectContaining({ kind: "CONFIRMED_WITHOUT_R01", lineId: "n1" })]);
    // Created before the journal began: confirmed before M3b, for M9, no finding.
    const before = new Date("2026-05-01T00:00:00.000Z");
    expect(journalChargeComparison(row([nightA], { charged: false, components: [], bridgedLineIds: all([]), journalSince: since }, before)).integrity).toEqual([]);
    // Not confirmed on the ledger at all: nothing to say.
    expect(journalChargeComparison(row([], { charged: false, components: [], bridgedLineIds: all([]), journalSince: since }, after)).integrity).toEqual([]);
    // A journal with no R01 anywhere yet: no boundary, no finding.
    expect(journalChargeComparison(row([nightA], { charged: false, components: [], bridgedLineIds: all([]) }, after)).integrity).toEqual([]);
  });

  it("agrees on a booking whose R01 posted with no money (a ZERO event)", () => {
    const free = line("z0", { amountCents: 0 });
    expect(journalChargeComparison(row([free], { charged: true, components: [], bridgedLineIds: all([]) })).identity)
      .toMatchObject({ status: "AGREE", columnCents: 0, ledgerCents: 0 });
  });

  it("reports an inactive journal as one integrity finding that closes the gate", () => {
    const report = withJournalInactiveFinding(summarizeBookingLedgerCensus([], null), "the club's stored currency (JPY) cannot be charged");
    expect(report.integrity.counts.JOURNAL_INACTIVE).toBe(1);
    expect(report.integrity.findings).toEqual([expect.objectContaining({ kind: "JOURNAL_INACTIVE" })]);
    expect(report.verdict).toBe("GATE_CLOSED");
    expect(report.gateClosedBecause.join(" ")).toMatch(/journal is inactive/);
  });
});

describe("comparison report v2: a bank-transfer charge pending in the journal (#4628)", () => {
  const pending = (status: "PAYMENT_PENDING" | "CANCELLED", liveGrossCents: number, extra: Partial<BookingLedgerCensusRow> = {}, lines: CensusLedgerLine[] = []) => ({
    ...row(lines, { charged: true, pending: true, components: [{ account: "BOOKING_REVENUE", chargeIdentity: CHARGE, liveGrossCents }], bridgedLineIds: all([]) }),
    booking: { id: B, status, deletedAt: null, organiserSettled: false, finalPriceCents: 12000 },
    ...extra,
  });
  const payment = (changeFeeCents: number) => ({
    id: "pay", source: "INTERNET_BANKING", status: "PENDING", amountCents: 12000, creditAppliedCents: 0, refundedAmountCents: 0,
    changeFeeCents, additionalAmountCents: 0, additionalPaymentStatus: null, xeroInvoiceId: null, manuallyMarkedPaidAt: null,
  }) as BookingLedgerCensusRow["payment"];

  it("agrees when the journal carries the booking's final price plus the fees on its payment, under JOURNAL_PENDING", () => {
    const result = journalChargeComparison(pending("PAYMENT_PENDING", 14500, { payment: payment(2500) }));
    expect(result.identity).toMatchObject({ identity: "JOURNAL_PENDING", status: "AGREE", columnCents: 14500, ledgerCents: 14500 });
    expect(result.integrity).toEqual([]);
  });

  it("disagrees, to the cent, when a writer moved the price without posting", () => {
    expect(journalChargeComparison(pending("PAYMENT_PENDING", 10000, { payment: payment(0) })).identity)
      .toMatchObject({ identity: "JOURNAL_PENDING", status: "DISAGREE", columnCents: 10000, ledgerCents: 12000, deltaCents: -2000 });
  });

  it("compares a cancelled pending charge with what the CANCELLED snapshot kept, nothing where it froze none", () => {
    expect(journalChargeComparison(pending("CANCELLED", 0)).identity).toMatchObject({ status: "AGREE", ledgerCents: 0 });
    const kept = { cancellation: { refundMethod: null, settledAmountCents: null, keptCents: 3000 } };
    expect(journalChargeComparison(pending("CANCELLED", 3000, kept)).identity).toMatchObject({ status: "AGREE", ledgerCents: 3000 });
  });

  it("finds a legacy charge line on a pending booking: a confirmation that skipped the bridge", () => {
    const result = journalChargeComparison(pending("PAYMENT_PENDING", 12000, {}, [nightA, capture]));
    expect(result.integrity).toEqual([expect.objectContaining({ lineId: "n1", kind: "UNBRIDGED_CHARGE_LINE" })]);
  });
});
