/**
 * The census's reading of a group organiser's settlement (#3854): a settled
 * child's share and plan refund agree with its columns and its settlement, a
 * corrupted one disagrees, and the shapes the back-post has not reached yet
 * read as coverage or a named in-flight refund, never as an unexplained
 * disagreement. Rows are built from the real planners.
 */
import { describe, expect, it } from "vitest";

import { planConfirmationChargeLines } from "@/lib/booking-ledger-confirmation-posting";
import {
  groupChildHandBacksFromRows,
  mirrorPlanShareWritten,
  organiserCardAppealRefundsFromRows,
  organiserChildRefundEvidenceFromRows,
  planGroupChildLines,
} from "@/lib/booking-ledger-group-child-plan";
import { organiserChildCommittedRefundFrom, serializeDividedRefundPlan } from "@/lib/group-settlement-refund-plan";
import { planGroupSettlementRefundLine, planGroupSettlementShareLines } from "@/lib/booking-ledger-group-settlement-posting";
import { planCancellationChargeLines } from "@/lib/booking-ledger-cancellation-posting";
import { captureKey, refundKey } from "@/lib/booking-ledger-posting-keys";
import { cardRefundPaidAnotherWayOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { isPaymentRecoveryOperationInFlight } from "@/lib/payment-recovery-constants";
import {
  buildOrganiserChildAppealRefundKey,
  buildOrganiserChildCancellationRefundKey,
} from "@/lib/payment-recovery-keys";
import { summarizeBookingLedgerCensus } from "@/lib/booking-ledger-projection-census-report";
import { evaluateBookingLedgerIdentities } from "@/lib/booking-ledger-projection-census";
import { unpostedSettlements } from "@/lib/booking-ledger-projection-census-classes";
import { groupRefundDividedAfreshCents, plannedGroupChildLines } from "@/lib/booking-ledger-projection-census-group";
import type { BookingLedgerCensusRow, CensusLedgerLine } from "@/lib/booking-ledger-projection-census-row";
import { ORGANISER_EXTRA_RECEIPT_REASON, ORGANISER_SHARE_RECEIPT_REASON } from "@/lib/organiser-extra-state";
import { ledgerLineAmountCents, type BookingLedgerPosting } from "@/lib/booking-ledger-write";

const B = "child-1";
const PI = "pi-group";
const D1 = new Date("2027-09-01T00:00:00.000Z");
const D2 = new Date("2027-09-02T00:00:00.000Z");
const LATER = new Date("2027-08-01T00:00:00.000Z");
let seq = 0;

function toLines(postings: readonly BookingLedgerPosting[]): CensusLedgerLine[] {
  return postings.map((posting) => ({
    id: `line-${(seq += 1)}`,
    side: posting.side,
    kind: posting.kind,
    sign: posting.sign,
    quantity: posting.quantity,
    unitCents: posting.unitCents,
    amountCents: ledgerLineAmountCents(posting),
    bookingGuestId: posting.bookingGuestId ?? null,
    nightStart: posting.nightStart ?? null,
    nightEndExclusive: posting.nightEndExclusive ?? null,
    anchorKind: posting.anchorKind,
    anchorId: posting.anchorId,
    settlementMethod: posting.settlementMethod ?? null,
    reversesLineId: posting.reversesLineId ?? null,
    postingKey: posting.postingKey,
    postedAt: new Date(1_000 * seq),
  }));
}

/** The child's night rows: one guest, two nights at $22.50. */
const PRICING = {
  id: B,
  lodgeId: "l1",
  totalPriceCents: 4_500,
  promoAdjustmentCents: 0,
  guests: [
    {
      id: "g1",
      firstName: "Joiner",
      lastName: "One",
      ageTier: "ADULT" as const,
      rateMembershipTypeId: null,
      nights: [
        { stayDate: D1, priceCents: 2_250 },
        { stayDate: D2, priceCents: 2_250 },
      ],
    },
  ],
};

/** A $45 child its organiser settled, confirmed and its share posted by the settle's own planners. */
function settledChild(source: "STRIPE" | "INTERNET_BANKING"): { row: BookingLedgerCensusRow; settlement: { id: string; source: typeof source } } {
  const settlement = { id: "gs1", source };
  const charges = planConfirmationChargeLines(PRICING).postings;
  const share = planGroupSettlementShareLines({
    settlement: { ...settlement, amountCents: 4_500 },
    children: [{ bookingId: B, lodgeId: "l1", shareCents: 4_500 }],
  }).postings;
  return {
    settlement,
    row: {
      booking: { id: B, status: "PAID", deletedAt: null, organiserSettled: true, finalPriceCents: 4_500 },
      payment: {
        id: "pay-1",
        source,
        status: "SUCCEEDED",
        amountCents: 4_500,
        creditAppliedCents: 0,
        refundedAmountCents: 0,
        changeFeeCents: 0,
        additionalAmountCents: 0,
        additionalPaymentStatus: null,
        xeroInvoiceId: null,
        manuallyMarkedPaidAt: null,
      },
      transactions: [],
      refunds: [],
      credits: [],
      tasks: [],
      modifications: [],
      recoveryOperations: [],
      cancellation: null,
      groupSettlement: { id: "gs1", source, status: "SUCCEEDED", amountCents: 4_500, stripePaymentIntentId: source === "STRIPE" ? PI : null, refundPlan: null, refundRecoveryInFlight: false, refundPaidByBank: false },
      appeals: [],
      groupChild: null,
      lines: toLines([...charges, ...share]),
    },
  };
}

/** The organiser cancel under a mirror plan: the refund beside the mirror, the stay reversed, the rest kept. */
function cancelledUnderPlan(
  source: "STRIPE" | "INTERNET_BANKING",
  options: { refundPosted: boolean; refundPaidByBank?: boolean },
): BookingLedgerCensusRow {
  const { row, settlement } = settledChild(source);
  const refundPaidByBank = options.refundPaidByBank ?? false;
  const refund = planGroupSettlementRefundLine({ settlement: { ...settlement, refundPaidByBank }, bookingId: B, lodgeId: "l1", refundCents: 2_250 });
  const cancellation = planCancellationChargeLines({
    bookingId: B,
    lodgeId: "l1",
    keptCents: 2_250,
    chargeLines: row.lines
      .filter((line) => line.kind === "GUEST_NIGHT")
      .map((line) => ({ ...line, kind: "GUEST_NIGHT" as const, sign: line.sign === -1 ? -1 : 1, rateMembershipTypeId: null, ageTier: "ADULT", guestNames: ["Joiner One"], narration: "night" })),
    adjustmentLines: [],
  });
  if (cancellation.kind !== "lines") throw new Error("expected cancellation lines");
  return {
    ...row,
    booking: { ...row.booking, status: "CANCELLED" },
    payment: { ...row.payment!, status: "PARTIALLY_REFUNDED", refundedAmountCents: options.refundPosted ? 2_250 : 0 },
    groupSettlement: { ...row.groupSettlement!, refundPlan: { [B]: 2_250 }, refundRecoveryInFlight: !options.refundPosted, refundPaidByBank },
    lines: [...row.lines, ...toLines([...(options.refundPosted && refund ? [refund] : []), ...cancellation.postings])],
  };
}

const statuses = (subject: BookingLedgerCensusRow) =>
  Object.fromEntries(evaluateBookingLedgerIdentities(subject).identities.map((result) => [result.identity, result.status]));
const integrity = (subject: BookingLedgerCensusRow) => evaluateBookingLedgerIdentities(subject).integrity.map((finding) => finding.kind);

describe("the census on a group-settled child (#3854)", () => {
  it.each(["STRIPE", "INTERNET_BANKING"] as const)("a %s settlement's child agrees on every identity, with no integrity finding", (source) => {
    const { row } = settledChild(source);
    expect(statuses(row)).toMatchObject({ PRICE: "AGREE", CAPTURED: "AGREE", REFUNDED: "AGREE", OWED: "AGREE" });
    expect(integrity(row)).toEqual([]);
    expect(evaluateBookingLedgerIdentities(row).bookingClass).toBeNull();
  });

  it("a share that no longer matches the child's payment, or under another settlement, is SOURCE_DRIFT", () => {
    const { row } = settledChild("STRIPE");
    expect(integrity({ ...row, payment: { ...row.payment!, amountCents: 4_400 } })).toContain("SOURCE_DRIFT");
    expect(integrity({ ...row, groupSettlement: { ...row.groupSettlement!, id: "gs-other" } })).toContain("SOURCE_DRIFT");
    expect(integrity({ ...row, groupSettlement: { ...row.groupSettlement!, status: "FAILED" } })).toContain("SOURCE_DRIFT");
  });

  it("an Internet Banking plan's BANK_REFUND counts on REFUNDED, and the cancelled child's owed(b) is zero", () => {
    const subject = cancelledUnderPlan("INTERNET_BANKING", { refundPosted: true });
    expect(statuses(subject)).toMatchObject({ PRICE: "AGREE", CAPTURED: "AGREE", REFUNDED: "AGREE" });
    expect(integrity(subject)).toEqual([]);
  });

  it("#4851: a card plan closed on Stuck States as paid by bank posts BANK_REFUND, which agrees; CARD_REFUND there is SOURCE_DRIFT", () => {
    const paidByBank = cancelledUnderPlan("STRIPE", { refundPosted: true, refundPaidByBank: true });
    expect(paidByBank.lines.filter((line) => line.anchorKind === "GROUP_SETTLEMENT" && line.sign === -1).map((line) => line.kind)).toEqual(["BANK_REFUND"]);
    expect(statuses(paidByBank)).toMatchObject({ PRICE: "AGREE", CAPTURED: "AGREE", REFUNDED: "AGREE" });
    expect(integrity(paidByBank)).toEqual([]);
    // The same bank line without the close's note, or a card line with it, misstates the method.
    expect(integrity({ ...paidByBank, groupSettlement: { ...paidByBank.groupSettlement!, refundPaidByBank: false } })).toContain("SOURCE_DRIFT");
    const card = cancelledUnderPlan("STRIPE", { refundPosted: true });
    expect(integrity(card)).toEqual([]);
    expect(integrity({ ...card, groupSettlement: { ...card.groupSettlement!, refundPaidByBank: true } })).toContain("SOURCE_DRIFT");
  });

  it.each([
    ["more than it was saved", 1_750],
    ["less than it was saved", 2_600],
  ])("#5631: a divided refund that gave this joiner %s is GROUP_REFUND_DIVIDED_AFRESH to the cent, and no drift", (_name, savedCents) => {
    // $22.50 went back; the kept figure was posted from the saved share, before the division.
    const agreed = cancelledUnderPlan("STRIPE", { refundPosted: true, refundPaidByBank: true });
    const keptCents = 4_500 - savedCents;
    const subject: BookingLedgerCensusRow = {
      ...agreed,
      groupSettlement: { ...agreed.groupSettlement!, refundPlan: serializeDividedRefundPlan(new Map([[B, 2_250]]), { [B]: savedCents, gone: 500 }) },
      lines: agreed.lines.map((line) => (line.kind === "CANCELLATION_FEE" ? { ...line, unitCents: keptCents, amountCents: keptCents } : line)),
    };
    const price = evaluateBookingLedgerIdentities(subject).identities.find((result) => result.identity === "PRICE");
    expect(price).toMatchObject({ status: "CLASSIFIED", explainedBy: [{ name: "GROUP_REFUND_DIVIDED_AFRESH", cents: savedCents - 2_250 }] });
    expect(integrity(subject)).toEqual([]);
    // MUTATION: without the record of what it was divided from, the same figures are an unexplained disagreement.
    expect(statuses({ ...subject, groupSettlement: { ...subject.groupSettlement!, refundPlan: { [B]: 2_250 } } })).toMatchObject({ PRICE: "DISAGREE" });
  });

  it("#5631: the saved share is capped as the kept figure capped it, over the refund standing at the cancel", () => {
    // Paid $45.00, $15.00 back by an edit, $40.00 saved: the cancel could keep nothing. The division then gave $22.50.
    const agreed = cancelledUnderPlan("STRIPE", { refundPosted: true, refundPaidByBank: true });
    const row = {
      ...agreed,
      payment: { ...agreed.payment!, refundedAmountCents: 2_250 + 1_500 },
      groupSettlement: { ...agreed.groupSettlement!, refundPlan: serializeDividedRefundPlan(new Map([[B, 2_250]]), { [B]: 4_000 }) },
    };
    expect(groupRefundDividedAfreshCents(row)).toBe(3_000 - 2_250);
    // An appeal paid since did not stand at the cancel, so it takes nothing off that cap.
    const appealed = { ...row, payment: { ...row.payment, refundedAmountCents: row.payment.refundedAmountCents + 500 }, appeals: [{ id: "rr-1", refundedCents: 500 }] };
    expect(groupRefundDividedAfreshCents(appealed)).toBe(3_000 - 2_250);
  });

  it("MUTATION: #5631: an appeal paid after the cancel from the joiner's own card leaves the divided joiner explained to the cent", () => {
    // $45.00 paid and $44.02 saved, so $0.98 was kept. The division gave $20.00, and the appeal then gave $5.00 back.
    const base = cancelledUnderPlan("STRIPE", { refundPosted: true, refundPaidByBank: true });
    const subject = (refundPlan: unknown, appeals: BookingLedgerCensusRow["appeals"]): BookingLedgerCensusRow => {
      const shareLine = base.lines.find((line) => line.anchorKind === "GROUP_SETTLEMENT" && line.sign === -1)!;
      const appealLine: CensusLedgerLine = { ...shareLine, id: "line-appeal", kind: "CARD_REFUND", settlementMethod: "CARD", anchorKind: "PAYMENT_REFUND", anchorId: "re-1", postingKey: refundKey("re-1"), unitCents: 500, amountCents: -500 };
      return {
        ...base,
        payment: { ...base.payment!, refundedAmountCents: 2_500 },
        refunds: [{ id: "re-1", status: "succeeded", amountCents: 500, paymentTransactionId: null }],
        appeals,
        groupSettlement: { ...base.groupSettlement!, refundPlan },
        lines: [...base.lines.map((line) => (line === shareLine ? { ...line, unitCents: 2_000, amountCents: -2_000 } : line.kind === "CANCELLATION_FEE" ? { ...line, unitCents: 98, amountCents: 98 } : line)), appealLine],
      };
    };
    const price = (row: BookingLedgerCensusRow) => evaluateBookingLedgerIdentities(row).identities.find((result) => result.identity === "PRICE");
    const divided = serializeDividedRefundPlan(new Map([[B, 2_000]]), { [B]: 4_402 });
    expect(price(subject(divided, [{ id: "rr-1", refundedCents: 500 }]))).toMatchObject({
      status: "CLASSIFIED",
      explainedBy: [{ name: "REFUND_APPEAL_PAID", cents: -500 }, { name: "GROUP_REFUND_DIVIDED_AFRESH", cents: 2_402 }],
    });
  });

  it("#5631: a joiner left out is out by its whole saved share; one its own member cancelled has none to explain", () => {
    const agreed = cancelledUnderPlan("STRIPE", { refundPosted: false });
    const row = { ...agreed, groupSettlement: { ...agreed.groupSettlement!, refundPlan: serializeDividedRefundPlan(new Map([["other", 2_250]]), { [B]: 2_250 }) } };
    expect(groupRefundDividedAfreshCents(row)).toBe(2_250);
    expect(groupRefundDividedAfreshCents({ ...row, cancellation: { refundMethod: "card", settledAmountCents: 0, keptCents: 4_500 } })).toBe(0);
  });

  it("#5631: a divided child whose kept figure was worked out afterwards simply agrees", () => {
    const agreed = cancelledUnderPlan("STRIPE", { refundPosted: true, refundPaidByBank: true });
    const subject = { ...agreed, groupSettlement: { ...agreed.groupSettlement!, refundPlan: serializeDividedRefundPlan(new Map([[B, 2_250]]), { [B]: 1_000 }) } };
    expect(statuses(subject)).toMatchObject({ PRICE: "AGREE", REFUNDED: "AGREE" });
  });

  it("#5267: the joiner's own close record beside that bank line is counted once, as the plan's refund - no hand-back, no drift", () => {
    const paidByBank = cancelledUnderPlan("STRIPE", { refundPosted: true, refundPaidByBank: true });
    const record = {
      id: "close-record-1",
      kind: "CANCELLED_BOOKING_HAND_BACK" as const,
      status: "COMPLETED" as const,
      amountCents: 2_250,
      raisedAmountCents: 2_250,
      settlementDirection: null,
      paymentId: paidByBank.payment!.id,
      lateCaptureApprovalIntentId: null,
      occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("op-legacy", { xeroRefundNote: "now", childBookingId: B }),
      reason: "A refund to the group organiser paid back by bank transfer (#4851).",
    };
    const subject = { ...paidByBank, tasks: [record] };
    expect(statuses(subject)).toMatchObject({ PRICE: "AGREE", CAPTURED: "AGREE", REFUNDED: "AGREE" });
    expect(integrity(subject)).toEqual([]);
    const refunded = evaluateBookingLedgerIdentities(subject).identities.find((result) => result.identity === "REFUNDED")!;
    expect(JSON.stringify(refunded)).not.toContain("REFUND_MIRROR_HAND_BACK");
    // Nor is the record a mirror write of its own: the plan's share still reads written, from the refunded total alone.
    const handBacks = groupChildHandBacksFromRows(record.paymentId, [record]);
    expect(handBacks).toEqual({ openEditRefundHandBackCents: 0, completedRefundRequestHandBackCents: 0, completedOtherMirrorWritesCents: 0 });
    expect(mirrorPlanShareWritten(2_250, handBacks)).toBe(true);
  });

  it("MUTATION (ALP-1059): a review completed before #3170 with no direction never wrote the mirror, so it is no mirror write", () => {
    // It refunded the member (`settlementRefundedMember`), but only #3949's
    // completion moves `refundedAmountCents`, and every review completed
    // since #3170 carries a direction: the sum takes exactly REFUND_TO_MEMBER.
    const review = (settlementDirection: "REFUND_TO_MEMBER" | "CHARGE_TO_MEMBER" | null) => ({
      kind: "EDIT_FINANCIAL_REVIEW",
      status: "COMPLETED",
      occurrenceKey: null,
      paymentId: "pay-1",
      amountCents: 1_000,
      settlementDirection,
    });
    const mirrorWrites = (direction: "REFUND_TO_MEMBER" | "CHARGE_TO_MEMBER" | null) =>
      groupChildHandBacksFromRows("pay-1", [review(direction)]).completedOtherMirrorWritesCents;
    expect(mirrorWrites("REFUND_TO_MEMBER")).toBe(1_000);
    expect(mirrorWrites("CHARGE_TO_MEMBER")).toBe(0);
    expect(mirrorWrites(null)).toBe(0);
  });

  it("a plan refund line that disagrees with the frozen plan is SOURCE_DRIFT", () => {
    const subject = cancelledUnderPlan("INTERNET_BANKING", { refundPosted: true });
    expect(integrity({ ...subject, groupSettlement: { ...subject.groupSettlement!, refundPlan: { [B]: 2_000 } } })).toContain("SOURCE_DRIFT");
  });

  it("a pre-#3653 card plan whose one group retry is still in flight names the child's share of it IN_FLIGHT_REFUND", () => {
    const subject = cancelledUnderPlan("STRIPE", { refundPosted: false });
    const price = evaluateBookingLedgerIdentities(subject).identities.find((result) => result.identity === "PRICE")!;
    expect(price).toMatchObject({ status: "CLASSIFIED", deltaCents: 2_250, explainedBy: [{ name: "IN_FLIGHT_REFUND", cents: 2_250 }] });
    // Without the retry in flight, the same gap is a disagreement.
    expect(statuses({ ...subject, groupSettlement: { ...subject.groupSettlement!, refundRecoveryInFlight: false } }).PRICE).toBe("DISAGREE");
  });

  it("a child settled before #3854 that holds only a #3653 refund line is coverage, not a PRICE disagreement", () => {
    const { row } = settledChild("STRIPE");
    const refundLine = toLines([
      {
        bookingId: B,
        lodgeId: "l1",
        side: "SETTLEMENT",
        kind: "CARD_REFUND",
        sign: -1,
        quantity: 1,
        unitCents: 2_250,
        anchorKind: "PAYMENT_REFUND",
        anchorId: "re-1",
        settlementMethod: "CARD",
        narration: "Card refund",
        postingKey: refundKey("re-1"),
      },
    ]);
    const subject: BookingLedgerCensusRow = {
      ...row,
      booking: { ...row.booking, status: "CANCELLED" },
      payment: { ...row.payment!, refundedAmountCents: 2_250, status: "PARTIALLY_REFUNDED" },
      refunds: [{ id: "re-1", status: "succeeded", amountCents: 2_250, paymentTransactionId: null }],
      lines: refundLine,
    };
    const result = evaluateBookingLedgerIdentities(subject);
    expect(result.identities.find((identity) => identity.identity === "PRICE")).toMatchObject({ status: "COVERAGE" });
    expect(result.coverage).toContain("NOT_CONFIRMED_ON_LEDGER");
  });
});

// ---------------------------------------------------------------------------
// #3854's delta review: F1, K1, K2
// ---------------------------------------------------------------------------

type Op = BookingLedgerCensusRow["recoveryOperations"][number];

/** The #3653 debt the organiser cancel wrote for this child, in the state given. */
function childDebt(cents: number, state: Pick<Op, "status" | "attempts" | "nextRetryAt">): Op {
  return {
    id: "debt-1",
    createdAt: LATER,
    type: "REFUND_BOOKING_MODIFICATION",
    ...state,
    amountCents: cents,
    idempotencyKey: buildOrganiserChildCancellationRefundKey("gs1", B),
    paymentId: "pay-1",
    paymentIntentId: PI,
  };
}

const PENDING = { status: "PENDING", attempts: 0, nextRetryAt: LATER } as const;
const RETRYING = { status: "FAILED", attempts: 2, nextRetryAt: LATER } as const;
const EXHAUSTED = { status: "FAILED", attempts: 5, nextRetryAt: null } as const;

/**
 * A child settled by card before #3854, holding no line, that its organiser
 * cancelled under #3653's per-child plan with `refundCents` owed back to it as a
 * debt (none made yet): the census plans its lines from the snapshot's evidence.
 */
function offLedgerCancelledChild(refundCents: number, debt: Pick<Op, "status" | "attempts" | "nextRetryAt"> | null): BookingLedgerCensusRow {
  const { row } = settledChild("STRIPE");
  return {
    ...row,
    booking: { ...row.booking, status: "CANCELLED" },
    groupSettlement: { ...row.groupSettlement!, refundPlan: { perChildRefunds: { [B]: refundCents } } },
    recoveryOperations: debt ? [childDebt(refundCents, debt)] : [],
    groupChild: {
      pricing: PRICING,
      siblings: [{ id: B, lodgeId: "l1", payment: { amountCents: 4_500, status: "SUCCEEDED", source: "STRIPE", transactions: [] }, paymentRecoveryOperations: [] }],
      cancelledWithoutSnapshot: true,
      snapshotKept: null,
    },
    lines: [],
  };
}

const census = (rows: BookingLedgerCensusRow[]) => summarizeBookingLedgerCensus(rows.map(evaluateBookingLedgerIdentities), null, []);

describe("F1: GROUP_SETTLEMENT_OFF_LEDGER only where the back-post's planned lines would agree (#3854)", () => {
  it("a settled child whose planned confirmation and share agree is in the class, and the gate stays open", () => {
    const { row } = settledChild("STRIPE");
    const subject = { ...row, lines: [], groupChild: { pricing: PRICING, siblings: [{ id: B, lodgeId: "l1", payment: { amountCents: 4_500, status: "SUCCEEDED", source: "STRIPE" as const, transactions: [] }, paymentRecoveryOperations: [] }], cancelledWithoutSnapshot: false, snapshotKept: null } };
    expect(evaluateBookingLedgerIdentities(subject)).toMatchObject({ bookingClass: "GROUP_SETTLEMENT_OFF_LEDGER", coverage: [], info: { groupSettlementUnpostable: null } });
    expect(census([subject]).verdict).toBe("GATE_OPEN");
  });

  it("an organiser cancel that refunds the child nothing: kept is the whole share, the planned lines agree, still in the class", () => {
    const subject = offLedgerCancelledChild(0, null);
    expect(evaluateBookingLedgerIdentities(subject)).toMatchObject({ bookingClass: "GROUP_SETTLEMENT_OFF_LEDGER", coverage: [] });
  });

  it("the review's scenario: a 100% #3653 refund whose retry is exhausted, never paid, holds the gate (unsignable), live", () => {
    const subject = offLedgerCancelledChild(4_500, EXHAUSTED);
    const evaluation = evaluateBookingLedgerIdentities(subject);
    expect(evaluation).toMatchObject({ bookingClass: null, coverage: ["GROUP_SETTLEMENT_UNPOSTABLE"], info: { groupSettlementUnpostable: "POSTS_NOT_AGREEING" } });
    const report = census([subject]);
    expect(report.info.groupSettlementUnpostable).toEqual({ REFUSED: [], POSTS_WITH_CLASS: [], POSTS_NOT_AGREEING: [B] });
    expect(report.classes.GROUP_SETTLEMENT_OFF_LEDGER.bookings).toBe(0);
    expect(report.verdict).toBe("GATE_CLOSED");
    expect(report.gateClosedBecause).toEqual(["1 booking(s) with coverage gap GROUP_SETTLEMENT_UNPOSTABLE"]);
  });

  it("a refund still in flight is not waved through either: once posted it is a class the owner acknowledges, so until then it holds", () => {
    for (const state of [PENDING, RETRYING]) {
      const evaluation = evaluateBookingLedgerIdentities(offLedgerCancelledChild(4_500, state));
      expect(evaluation.coverage, state.status).toEqual(["GROUP_SETTLEMENT_UNPOSTABLE"]);
      // Not refused: the back-post posts it, then the owner acknowledges the class.
      expect(evaluation.info.groupSettlementUnpostable, state.status).toBe("POSTS_WITH_CLASS");
    }
    expect(census([offLedgerCancelledChild(4_500, PENDING)]).info.groupSettlementUnpostable).toEqual({ REFUSED: [], POSTS_WITH_CLASS: [B], POSTS_NOT_AGREEING: [] });
  });

  it("shares that do not add up to what the settlement collected hold the gate", () => {
    const { row } = settledChild("STRIPE");
    const subject = {
      ...row,
      lines: [],
      groupChild: {
        pricing: PRICING,
        siblings: [
          { id: B, lodgeId: "l1", payment: { amountCents: 4_500, status: "SUCCEEDED", source: "STRIPE" as const, transactions: [] }, paymentRecoveryOperations: [] },
          { id: "child-2", lodgeId: "l1", payment: { amountCents: 1, status: "SUCCEEDED", source: "STRIPE" as const, transactions: [] }, paymentRecoveryOperations: [] },
        ],
        cancelledWithoutSnapshot: false,
        snapshotKept: null,
      },
    };
    expect(evaluateBookingLedgerIdentities(subject)).toMatchObject({ bookingClass: null, coverage: ["GROUP_SETTLEMENT_UNPOSTABLE"], info: { groupSettlementUnpostable: "REFUSED" } });
  });

  it("night rows that do not make the price, or an unreadable snapshot on a cancelled child, hold the gate", () => {
    const { row } = settledChild("STRIPE");
    const evidence = { pricing: PRICING, siblings: [{ id: B, lodgeId: "l1", payment: { amountCents: 4_500, status: "SUCCEEDED", source: "STRIPE" as const, transactions: [] }, paymentRecoveryOperations: [] }], cancelledWithoutSnapshot: false, snapshotKept: null };
    const unpriced = { ...row, lines: [], groupChild: { ...evidence, pricing: { ...PRICING, guests: [{ ...PRICING.guests[0]!, nights: [{ stayDate: D1, priceCents: null }] }] } } };
    expect(evaluateBookingLedgerIdentities(unpriced)).toMatchObject({ coverage: ["GROUP_SETTLEMENT_UNPOSTABLE"], info: { groupSettlementUnpostable: "REFUSED" } });
    const unreadable = { ...offLedgerCancelledChild(0, null), groupChild: { ...evidence, cancelledWithoutSnapshot: false, snapshotKept: null } };
    expect(evaluateBookingLedgerIdentities(unreadable)).toMatchObject({ coverage: ["GROUP_SETTLEMENT_UNPOSTABLE"], info: { groupSettlementUnpostable: "REFUSED" } });
  });
});

/** The same child after the back-post: confirmation, share, and the cancellation keeping nothing. */
function backPostedCancelledChild(debt: Pick<Op, "status" | "attempts" | "nextRetryAt">): BookingLedgerCensusRow {
  const { row } = settledChild("STRIPE");
  const cancellation = planCancellationChargeLines({
    bookingId: B,
    lodgeId: "l1",
    keptCents: 0,
    chargeLines: row.lines
      .filter((line) => line.kind === "GUEST_NIGHT")
      .map((line) => ({ ...line, kind: "GUEST_NIGHT" as const, sign: line.sign === -1 ? -1 : 1, rateMembershipTypeId: null, ageTier: "ADULT", guestNames: ["Joiner One"], narration: "night" })),
    adjustmentLines: [],
  });
  if (cancellation.kind !== "lines") throw new Error("expected cancellation lines");
  return {
    ...offLedgerCancelledChild(4_500, debt),
    appeals: [],
    groupChild: null,
    lines: [...row.lines, ...toLines(cancellation.postings)],
  };
}

describe("K1: a FAILED refund the runner will retry is in flight; an exhausted one is not (#3854)", () => {
  it("the one predicate: PENDING, PROCESSING, and FAILED with a retry scheduled and attempts left", () => {
    expect(isPaymentRecoveryOperationInFlight({ status: "PENDING", attempts: 0, nextRetryAt: LATER })).toBe(true);
    expect(isPaymentRecoveryOperationInFlight({ status: "PROCESSING", attempts: 5, nextRetryAt: null })).toBe(true);
    expect(isPaymentRecoveryOperationInFlight({ status: "FAILED", attempts: 4, nextRetryAt: LATER })).toBe(true);
    expect(isPaymentRecoveryOperationInFlight({ status: "FAILED", attempts: 5, nextRetryAt: LATER })).toBe(false);
    expect(isPaymentRecoveryOperationInFlight({ status: "FAILED", attempts: 1, nextRetryAt: null })).toBe(false);
    expect(isPaymentRecoveryOperationInFlight({ status: "SUCCEEDED", attempts: 1, nextRetryAt: null })).toBe(false);
  });

  it("a back-posted child whose #3653 refund is pending or retrying names it IN_FLIGHT_REFUND; exhausted, it disagrees", () => {
    for (const state of [PENDING, RETRYING]) {
      const price = evaluateBookingLedgerIdentities(backPostedCancelledChild(state)).identities.find((result) => result.identity === "PRICE");
      expect(price, `${state.status}/${state.attempts}`).toMatchObject({ status: "CLASSIFIED", explainedBy: [{ name: "IN_FLIGHT_REFUND", cents: 4_500 }] });
    }
    const exhausted = evaluateBookingLedgerIdentities(backPostedCancelledChild(EXHAUSTED));
    expect(exhausted.identities.find((result) => result.identity === "PRICE")).toMatchObject({ status: "DISAGREE", deltaCents: 4_500 });
    expect(census([backPostedCancelledChild(EXHAUSTED)]).verdict).toBe("GATE_CLOSED");
  });

  it("MUTATION (#4120): an appeal's pending debt to the organiser's card is not the cancel's in-flight refund", () => {
    // The cancel's $45 debt in flight, and a $10 appeal approved after it, its debt not yet made.
    const subject = backPostedCancelledChild(PENDING);
    const withAppeal: BookingLedgerCensusRow = {
      ...subject,
      recoveryOperations: [...subject.recoveryOperations, { ...childDebt(1_000, PENDING), idempotencyKey: buildOrganiserChildAppealRefundKey("rr1") }],
    };
    const result = evaluateBookingLedgerIdentities(withAppeal);
    expect(result.identities.find((identity) => identity.identity === "PRICE")).toMatchObject({
      status: "CLASSIFIED",
      deltaCents: 4_500,
      explainedBy: [{ name: "IN_FLIGHT_REFUND", cents: 4_500 }],
    });
    expect(result.identities.filter((identity) => identity.status === "DISAGREE")).toEqual([]);
  });
});

describe("K2: a share's evidence is that the settlement captured, a REFUNDED one included (#3854)", () => {
  it("a child of a settlement an organiser cancel refunded in full agrees, live and back-posted", () => {
    // Live (or back-posted, the same lines): the share and the plan's whole refund beside it, nothing kept.
    const { row, settlement } = settledChild("INTERNET_BANKING");
    const refund = planGroupSettlementRefundLine({ settlement: { ...settlement, refundPaidByBank: false }, bookingId: B, lodgeId: "l1", refundCents: 4_500 })!;
    const cancellation = planCancellationChargeLines({
      bookingId: B,
      lodgeId: "l1",
      keptCents: 0,
      chargeLines: row.lines
        .filter((line) => line.kind === "GUEST_NIGHT")
        .map((line) => ({ ...line, kind: "GUEST_NIGHT" as const, sign: line.sign === -1 ? -1 : 1, rateMembershipTypeId: null, ageTier: "ADULT", guestNames: ["Joiner One"], narration: "night" })),
      adjustmentLines: [],
    });
    if (cancellation.kind !== "lines") throw new Error("expected cancellation lines");
    const subject: BookingLedgerCensusRow = {
      ...row,
      booking: { ...row.booking, status: "CANCELLED" },
      payment: { ...row.payment!, status: "REFUNDED", refundedAmountCents: 4_500 },
      groupSettlement: { ...row.groupSettlement!, status: "REFUNDED", refundPlan: { [B]: 4_500 } },
      lines: [...row.lines, ...toLines([refund, ...cancellation.postings])],
    };
    expect(statuses(subject)).toMatchObject({ PRICE: "AGREE", CAPTURED: "AGREE", REFUNDED: "AGREE" });
    expect(integrity(subject)).toEqual([]);
    // A settled, uncancelled child under a REFUNDED settlement: the share still stands.
    const settled = settledChild("STRIPE").row;
    expect(integrity({ ...settled, groupSettlement: { ...settled.groupSettlement!, status: "REFUNDED" } })).toEqual([]);
    // A settlement that never captured is still drift.
    for (const status of ["PENDING", "FAILED"] as const) {
      expect(integrity({ ...settled, groupSettlement: { ...settled.groupSettlement!, status } }), status).toContain("SOURCE_DRIFT");
    }
  });

  it("before the back-post, a child with no lines under a REFUNDED settlement is planned to agree, so it is in the class", () => {
    const { row } = settledChild("STRIPE");
    const subject = {
      ...row,
      lines: [],
      groupSettlement: { ...row.groupSettlement!, status: "REFUNDED" as const },
      groupChild: { pricing: PRICING, siblings: [{ id: B, lodgeId: "l1", payment: { amountCents: 4_500, status: "SUCCEEDED", source: "STRIPE" as const, transactions: [] }, paymentRecoveryOperations: [] }], cancelledWithoutSnapshot: false, snapshotKept: null },
    };
    expect(evaluateBookingLedgerIdentities(subject)).toMatchObject({ bookingClass: "GROUP_SETTLEMENT_OFF_LEDGER", coverage: [] });
  });
});

// ---------------------------------------------------------------------------
// #3854 sync lens F1: an appeal after the organiser cancel is not the cancel's
// ---------------------------------------------------------------------------

describe("sync lens F1: a refund appeal approved after the organiser cancel leaves the planned kept figure alone (#3854)", () => {
  // The lens's probe: a $45 Internet Banking child settled before #3854, its
  // organiser cancel's 50% plan mirrored ($22.50 back, $22.50 kept). The member
  // then appeals and the admin approves $10, which goes back by bank transfer.
  const settlement = { id: "gs1", source: "INTERNET_BANKING" as const, amountCents: 4_500, stripePaymentIntentId: null, refundPlan: { [B]: 2_250 }, refundPaidByBank: false };
  const child = { id: B, lodgeId: "l1", status: "CANCELLED" as const, cancelledWithoutSnapshot: true };
  const siblings = [{ id: B, lodgeId: "l1", payment: { amountCents: 4_500, status: "PARTIALLY_REFUNDED", source: "INTERNET_BANKING" as const, transactions: [] }, paymentRecoveryOperations: [] }];
  const task = (status: "OPEN" | "COMPLETED" | "DISMISSED", occurrenceKey: string | null, amountCents: number, kind: "CANCELLED_BOOKING_HAND_BACK" | "EDIT_FINANCIAL_REVIEW" = "CANCELLED_BOOKING_HAND_BACK") => ({
    kind,
    status,
    occurrenceKey,
    paymentId: "pay-1",
    amountCents,
    settlementDirection: kind === "EDIT_FINANCIAL_REVIEW" && status === "COMPLETED" ? ("REFUND_TO_MEMBER" as const) : null,
  });
  const kept = (refundedAmountCents: number, tasks: ReturnType<typeof task>[]) => {
    const plan = planGroupChildLines({
      child,
      settlement,
      siblings,
      perChildCommittedRefundCents: null,
      payment: { status: "PARTIALLY_REFUNDED", source: "INTERNET_BANKING", amountCents: 4_500, refundedAmountCents },
      handBacks: groupChildHandBacksFromRows("pay-1", tasks),
      appealRefunds: { recordedCents: 0, committedCents: 0 },
    });
    if (plan?.kind !== "plan") throw new Error("expected a plan");
    return plan.cancellationKeptCents;
  };
  const appeal = "refund-request-hand-back:rr1";

  it("kept stays the cancel's $22.50 with no appeal, the appeal open, the appeal paid, or the appeal dismissed", () => {
    expect(kept(2_250, [])).toBe(2_250);
    expect(kept(2_250, [task("OPEN", appeal, 1_000)])).toBe(2_250);
    // Paid: the completion moved `refundedAmountCents` by the $10; it posts its own refund.
    expect(kept(3_250, [task("COMPLETED", appeal, 1_000)])).toBe(2_250);
    expect(kept(2_250, [task("DISMISSED", appeal, 1_000)])).toBe(2_250);
  });

  it("#3827 unchanged: an edit refund hand-back open at the cancel is netted, open or paid since", () => {
    const edit = "edit-refund-hand-back:m1";
    expect(kept(2_250, [task("OPEN", edit, 1_000)])).toBe(1_250);
    expect(kept(3_250, [task("COMPLETED", edit, 1_000)])).toBe(1_250);
    // Both at once: the edit's is the cancel's, the appeal's is not.
    expect(kept(4_250, [task("COMPLETED", edit, 1_000), task("COMPLETED", appeal, 1_000)])).toBe(1_250);
  });

  it("a paid appeal never stands in for an unwritten mirror: the plan's share is still added", () => {
    // Defensive: refunds made since the cancel that are the appeal's say nothing about the mirror.
    expect(kept(1_000, [task("COMPLETED", appeal, 1_000)])).toBe(2_250);
  });

  // #3949 (`INV-PAY-137`): an IB child's paid-back edit hand-back is in `refundedAmountCents` too,
  // so it no longer says the plan's share is written; only what is above the paid-back hand-backs does.
  it("#3949: a paid-back edit hand-back never stands in for an unwritten mirror either", () => {
    const edit = "edit-refund-hand-back:m1";
    // Only the $10 hand-back is on the mirror: the plan's $22.50 is still added to what goes back.
    expect(kept(1_000, [task("COMPLETED", edit, 1_000)])).toBe(1_250);
    // Hand-back paid before the cancel, plan sized net of it and written beside it: kept the same.
    expect(kept(3_250, [task("COMPLETED", edit, 1_000)])).toBe(1_250);
    const handBacks = groupChildHandBacksFromRows("pay-1", [task("COMPLETED", edit, 1_000), task("COMPLETED", appeal, 500)]);
    expect(handBacks.completedOtherMirrorWritesCents).toBe(1_000);
    expect(mirrorPlanShareWritten(1_500, handBacks)).toBe(false);
    expect(mirrorPlanShareWritten(1_501, handBacks)).toBe(true);
    // And the plan's refund line is posted only once its share is on the mirror.
    const planRefund = (refundedAmountCents: number) => {
      const plan = planGroupChildLines({
        child,
        settlement,
        siblings,
        perChildCommittedRefundCents: null,
        payment: { status: "PARTIALLY_REFUNDED", source: "INTERNET_BANKING", amountCents: 4_500, refundedAmountCents },
        handBacks: groupChildHandBacksFromRows("pay-1", [task("COMPLETED", edit, 1_000)]),
        appealRefunds: { recordedCents: 0, committedCents: 0 },
      });
      if (plan?.kind !== "plan") throw new Error("expected a plan");
      return plan.postings.filter((posting) => posting.kind === "BANK_REFUND").map((posting) => posting.unitCents);
    };
    expect(planRefund(1_000)).toEqual([]);
    expect(planRefund(3_250)).toEqual([2_250]);
  });

  it("review round 3: a review's refund and a joiner cancel's hand-back are mirror writes too, and a child the cancel never claimed plans no refund", () => {
    const writes = groupChildHandBacksFromRows("pay-1", [
      task("COMPLETED", null, 700),
      task("COMPLETED", null, 300, "EDIT_FINANCIAL_REVIEW"),
      task("DISMISSED", null, 900),
      { ...task("COMPLETED", null, 400, "EDIT_FINANCIAL_REVIEW"), settlementDirection: "CHARGE_TO_MEMBER" as never },
    ]);
    expect(writes.completedOtherMirrorWritesCents).toBe(1_000);
    expect(mirrorPlanShareWritten(1_000, writes)).toBe(false);
    // A child its member cancelled (a snapshot), or a live one mid-cancel, holds no plan refund line however much is on its mirror.
    for (const unclaimed of [{ ...child, cancelledWithoutSnapshot: false }, { ...child, status: "PAID" as const, cancelledWithoutSnapshot: false }]) {
      const plan = planGroupChildLines({
        child: unclaimed as never,
        settlement,
        siblings,
        perChildCommittedRefundCents: null,
        payment: { status: "PARTIALLY_REFUNDED", source: "INTERNET_BANKING", amountCents: 4_500, refundedAmountCents: 3_250 },
        handBacks: groupChildHandBacksFromRows("pay-1", []),
        appealRefunds: { recordedCents: 0, committedCents: 0 },
      });
      if (plan?.kind !== "plan") throw new Error("expected a plan");
      expect(plan.postings.filter((posting) => posting.kind === "BANK_REFUND")).toEqual([]);
    }
  });

  it("the census plans the same, and once the back-post posts it the child agrees: no in-flight or dismissed hand-back to acknowledge", () => {
    const { row } = settledChild("INTERNET_BANKING");
    for (const status of ["OPEN", "DISMISSED"] as const) {
      // A pre-#3854 child with its mirror written holds no line (`NO_LINES`, which the back-post clears).
      const subject: BookingLedgerCensusRow = {
        ...row,
        booking: { ...row.booking, status: "CANCELLED" },
        payment: { ...row.payment!, status: "PARTIALLY_REFUNDED", refundedAmountCents: 2_250 },
        groupSettlement: { ...row.groupSettlement!, refundPlan: { [B]: 2_250 } },
        tasks: [{ id: "t1", ...task(status, appeal, 1_000), settlementDirection: null, lateCaptureApprovalIntentId: null, reason: "" }],
        groupChild: { pricing: PRICING, siblings, cancelledWithoutSnapshot: true, snapshotKept: null },
        lines: [],
      };
      const planned = plannedGroupChildLines(subject);
      expect(planned?.filter((line) => line.kind === "CANCELLATION_FEE").map((line) => line.amountCents), status).toEqual([2_250]);
      const posted = evaluateBookingLedgerIdentities({ ...subject, lines: planned! });
      expect(posted, status).toMatchObject({ coverage: [], integrity: [], bookingInstances: [] });
      expect(posted.identities.map((identity) => [identity.identity, identity.status]), status).toEqual(
        posted.identities.map((identity) => [identity.identity, identity.status === "NOT_APPLICABLE" ? "NOT_APPLICABLE" : "AGREE"]),
      );
    }
  });
});

// ---------------------------------------------------------------------------
// #3956: an appeal refunded to the organiser's card is not the cancel's either
// ---------------------------------------------------------------------------

describe("#3956: an appeal refunded to the organiser's card leaves the planned kept figure alone (INV-PAY-123)", () => {
  // A $45 card child under #3653's per-child plan: the organiser cancel's 50%
  // debt refunded $22.50 and the club kept $22.50. The joiner then appeals and
  // the admin approves $10, refunded out of the combined payment by its own debt.
  const settlement = { id: "gs1", source: "STRIPE" as const, amountCents: 4_500, stripePaymentIntentId: PI, refundPlan: { perChildRefunds: { [B]: 2_250 } }, refundPaidByBank: false };
  const child = { id: B, lodgeId: "l1", status: "CANCELLED" as const, cancelledWithoutSnapshot: true };
  const siblings = [{ id: B, lodgeId: "l1", payment: { amountCents: 4_500, status: "PARTIALLY_REFUNDED", source: "STRIPE" as const, transactions: [] }, paymentRecoveryOperations: [] }];
  const debt = (idempotencyKey: string, amountCents: number, status: string) => ({
    idempotencyKey,
    amountCents,
    status,
    paymentId: "pay-1",
    paymentIntentId: PI,
  });
  const cancelDebt = debt(buildOrganiserChildCancellationRefundKey("gs1", B), 2_250, "SUCCEEDED");
  const appealKey = buildOrganiserChildAppealRefundKey("rr1");

  /** What the back-post and the census both hand the planner, from the child's rows. */
  function kept(refundedAmountCents: number, operations: ReturnType<typeof debt>[], recorded: number[]) {
    const refunds = recorded.map((amountCents) => ({ status: "succeeded", amountCents }));
    const plan = planGroupChildLines({
      child,
      settlement,
      siblings,
      perChildCommittedRefundCents: organiserChildCommittedRefundFrom(
        refundedAmountCents,
        organiserChildRefundEvidenceFromRows({ paymentId: "pay-1", paymentIntentId: PI, refunds, operations }),
      ),
      payment: { status: "PARTIALLY_REFUNDED", source: "STRIPE", amountCents: 4_500, refundedAmountCents },
      handBacks: groupChildHandBacksFromRows("pay-1", []),
      appealRefunds: organiserCardAppealRefundsFromRows({ paymentId: "pay-1", paymentIntentId: PI, operations }),
    });
    if (plan?.kind !== "plan") throw new Error("expected a plan");
    return plan.cancellationKeptCents;
  }

  it("kept stays the cancel's $22.50 with no appeal, the appeal owed, or the appeal refunded", () => {
    expect(kept(2_250, [cancelDebt], [2_250])).toBe(2_250);
    for (const status of ["PENDING", "PROCESSING", "FAILED"]) {
      expect(kept(2_250, [cancelDebt, debt(appealKey, 1_000, status)], [2_250]), status).toBe(2_250);
    }
    // Refunded: the executor moved the mirror and wrote the refund row.
    expect(kept(3_250, [cancelDebt, debt(appealKey, 1_000, "SUCCEEDED")], [2_250, 1_000])).toBe(2_250);
  });

  it("under a pre-#3653 card mirror plan, a refunded appeal is not the mirror: kept and the plan refund line stand", () => {
    // The settlement stayed PARTIALLY_REFUNDED, so it still holds money and an appeal can reserve against it.
    const mirror = { ...settlement, refundPlan: { [B]: 2_250 } };
    const operations = [debt(appealKey, 1_000, "SUCCEEDED")];
    const plan = (refundedAmountCents: number) => {
      const planned = planGroupChildLines({
        child,
        settlement: mirror,
        siblings,
        perChildCommittedRefundCents: null,
        payment: { status: "PARTIALLY_REFUNDED", source: "STRIPE", amountCents: 4_500, refundedAmountCents },
        handBacks: groupChildHandBacksFromRows("pay-1", []),
        appealRefunds: organiserCardAppealRefundsFromRows({ paymentId: "pay-1", paymentIntentId: PI, operations }),
      });
      if (planned?.kind !== "plan") throw new Error("expected a plan");
      return planned;
    };
    // Mirror written ($22.50), then the $10 appeal: kept is still the cancel's.
    expect(plan(3_250).cancellationKeptCents).toBe(2_250);
    expect(plan(3_250).steps).toContain("group plan refund (2250)");
    // Mirror never written: the appeal's $10 does not stand in for it, so the
    // plan's line is still the replay's to post, and its share still counts.
    const unwritten = plan(1_000);
    expect(unwritten.cancellationKeptCents).toBe(2_250);
    expect(unwritten.steps).toEqual(["group share (4500)"]);
  });

  it("reads only this payment's appeal debts on this intent, and counts made ones as recorded", () => {
    const operations = [
      cancelDebt,
      debt(appealKey, 1_000, "SUCCEEDED"),
      debt(buildOrganiserChildAppealRefundKey("rr2"), 500, "PENDING"),
      { ...debt(buildOrganiserChildAppealRefundKey("rr3"), 700, "PENDING"), paymentId: "pay-other" },
      { ...debt(buildOrganiserChildAppealRefundKey("rr4"), 900, "PENDING"), paymentIntentId: "pi-other" },
    ];
    expect(organiserCardAppealRefundsFromRows({ paymentId: "pay-1", paymentIntentId: PI, operations })).toEqual({
      recordedCents: 1_000,
      committedCents: 1_500,
    });
    // An Internet Banking settlement has no intent, so no appeal debt is its.
    expect(organiserCardAppealRefundsFromRows({ paymentId: "pay-1", paymentIntentId: null, operations })).toEqual({
      recordedCents: 0,
      committedCents: 0,
    });
  });
});

describe("#4521: a group paid again after its card payment went back whole", () => {
  const MADE = { status: "SUCCEEDED", attempts: 1, nextRetryAt: null } as const;
  /** A joiner the first card payment paid for, who cancelled at 100%: $45.00 in, $45.00 due back to the organiser's card. */
  const earlierJoiner = (refund: "made" | "failed later"): BookingLedgerCensusRow => {
    const { row } = settledChild("STRIPE");
    const made = refund === "made";
    const cancellation = planCancellationChargeLines({
      bookingId: B, lodgeId: "l1", keptCents: 0, adjustmentLines: [],
      chargeLines: row.lines.filter((line) => line.kind === "GUEST_NIGHT")
        .map((line) => ({ ...line, kind: "GUEST_NIGHT" as const, sign: 1 as const, rateMembershipTypeId: null, ageTier: "ADULT", guestNames: ["Joiner One"], narration: "night" })),
    });
    if (cancellation.kind !== "lines") throw new Error("expected cancellation lines");
    const refundLine: BookingLedgerPosting = { bookingId: B, lodgeId: "l1", side: "SETTLEMENT", kind: "CARD_REFUND", sign: -1, quantity: 1, unitCents: 4_500, anchorKind: "PAYMENT_REFUND", anchorId: "re-1",
      settlementMethod: "CARD", narration: "Card refund", postingKey: refundKey("re-1") };
    return {
      ...row,
      booking: { ...row.booking, status: "CANCELLED" },
      payment: { ...row.payment!, status: made ? "REFUNDED" : "SUCCEEDED", refundedAmountCents: made ? 4_500 : 0 },
      refunds: [{ id: "re-1", status: made ? "succeeded" : "failed", amountCents: 4_500, paymentTransactionId: null }],
      recoveryOperations: [childDebt(4_500, made ? MADE : PENDING)],
      cancellation: { refundMethod: "card", settledAmountCents: 4_500, keptCents: 0 },
      lines: [...row.lines, ...toLines([...cancellation.postings, ...(made ? [refundLine] : [])])],
    };
  };
  const now = (row: BookingLedgerCensusRow, over: Partial<NonNullable<BookingLedgerCensusRow["groupSettlement"]>>) => ({ ...row, groupSettlement: { ...row.groupSettlement!, ...over } });
  const disagreeing = (row: BookingLedgerCensusRow) => evaluateBookingLedgerIdentities(row).identities.filter((identity) => identity.status === "DISAGREE");

  it.each([
    ["by card, not paid yet", { stripePaymentIntentId: "pi-second", status: "PENDING" as const }],
    ["by card, paid", { stripePaymentIntentId: "pi-second" }],
    ["by bank transfer, not paid yet", { source: "INTERNET_BANKING" as const, stripePaymentIntentId: null, status: "PENDING" as const }],
    ["by bank transfer, paid", { source: "INTERNET_BANKING" as const, stripePaymentIntentId: null }],
  ])("MUTATION: %s: the earlier joiner's correct $45.00 card share is no SOURCE_DRIFT, and the later payment's own still must be captured and of its kind", (_name, over) => {
    expect(integrity(now(earlierJoiner("made"), over))).toEqual([]);
    // What the joiner's own payment says still has to agree.
    const wrong = earlierJoiner("made");
    expect(integrity(now({ ...wrong, payment: { ...wrong.payment!, amountCents: 4_400 } }, over))).toContain("SOURCE_DRIFT");
    // A joiner with no debt was paid by the payment the settlement is on now.
    const card = settledChild("STRIPE").row;
    const isCapturedCard = !("source" in over) && !("status" in over);
    expect(integrity(now(card, over)).includes("SOURCE_DRIFT")).toBe(!isCapturedCard);
  });

  it("MUTATION: a settlement changed by hand to bank transfer, its card payment still named, is a SOURCE_DRIFT for a refunded joiner", () => {
    const made = earlierJoiner("made");
    expect(integrity(made)).toEqual([]);
    expect(integrity(now(made, { source: "INTERNET_BANKING" }))).toContain("SOURCE_DRIFT");
  });

  it("MUTATION: the back-post plans no share of the later payment for an earlier joiner, and counts theirs in nobody's", () => {
    const sibling = (id: string, debts: ReturnType<typeof childDebt>[]) => ({ id, lodgeId: "l1", payment: { amountCents: 4_500, status: "SUCCEEDED", source: "STRIPE" as const, transactions: [] }, paymentRecoveryOperations: debts });
    const plan = (id: string) => planGroupChildLines({
      child: { id, lodgeId: "l1", status: "PAID", cancelledWithoutSnapshot: false },
      payment: { status: "SUCCEEDED", source: "STRIPE", amountCents: 4_500, refundedAmountCents: 0 },
      settlement: { id: "gs1", source: "STRIPE", amountCents: 4_500, stripePaymentIntentId: "pi-second", refundPlan: null, refundPaidByBank: false },
      siblings: [sibling(B, [childDebt(4_500, MADE)]), sibling("new-joiner", [])],
      perChildCommittedRefundCents: null,
      handBacks: { openEditRefundHandBackCents: 0, completedRefundRequestHandBackCents: 0, completedOtherMirrorWritesCents: 0 },
      appealRefunds: { recordedCents: 0, committedCents: 0 },
    });
    expect(plan(B)).toBeNull();
    expect(plan("new-joiner")).toMatchObject({ kind: "plan", postings: [{ bookingId: "new-joiner", unitCents: 4_500 }] });
  });

  it("MUTATION: a payment that does not add up is no fault of a joiner whose place is free, and still is of one it was for", () => {
    const sibling = (id: string, amountCents: number) => ({ id, lodgeId: "l1", payment: { amountCents, status: "SUCCEEDED", source: "STRIPE" as const, transactions: [] }, paymentRecoveryOperations: [] });
    const plan = (id: string, amountCents: number) => planGroupChildLines({
      child: { id, lodgeId: "l1", status: "PAID", cancelledWithoutSnapshot: false },
      payment: { status: "SUCCEEDED", source: "STRIPE", amountCents, refundedAmountCents: 0 },
      settlement: { id: "gs1", source: "STRIPE", amountCents: 9_000, stripePaymentIntentId: "pi-late", refundPlan: null, refundPaidByBank: false },
      siblings: [sibling("free", 0), sibling("paying", 4_500)],
      perChildCommittedRefundCents: null,
      handBacks: { openEditRefundHandBackCents: 0, completedRefundRequestHandBackCents: 0, completedOtherMirrorWritesCents: 0 },
      appealRefunds: { recordedCents: 0, committedCents: 0 },
    });
    expect(plan("free", 0)).toMatchObject({ kind: "plan", postings: [] });
    expect(plan("paying", 4_500)).toMatchObject({ kind: "refuse", reason: "GROUP_SHARES_DO_NOT_RECONCILE" });
  });

  it("MUTATION: a joiner's own cancellation whose card refund Stripe fails later agrees: the $45.00 is owed once, and was planned whole", () => {
    expect(disagreeing(earlierJoiner("made"))).toEqual([]);
    expect(disagreeing(earlierJoiner("failed later"))).toEqual([]);
    expect(disagreeing(now(earlierJoiner("failed later"), { stripePaymentIntentId: "pi-second" }))).toEqual([]);
  });

  /**
   * $45.00 in the group's bank payment, then $10.00 for a dearer night on an invoice of its own: the app adds the extra to
   * the joiner's payment and gives the share a row of its own (`organiser-extra-receipt.ts`).
   */
  const withExtra = (): BookingLedgerCensusRow => {
    const { row } = settledChild("INTERNET_BANKING");
    const money = { source: "INTERNET_BANKING" as const, xeroInvoiceId: null, refundedAmountCents: 0, withdrawnAt: null, createdAt: LATER, insertionSeq: 1 };
    const extra: BookingLedgerPosting = { bookingId: B, lodgeId: "l1", side: "SETTLEMENT", kind: "BANK_RECEIPT", sign: 1, quantity: 1, unitCents: 1_000, anchorKind: "PAYMENT_TRANSACTION", anchorId: "extra",
      settlementMethod: "INTERNET_BANKING", narration: "Extra paid", postingKey: captureKey("extra") };
    return {
      ...row,
      payment: { ...row.payment!, amountCents: 5_500 },
      transactions: [
        { ...money, id: "share", kind: "PRIMARY", status: "SUCCEEDED", amountCents: 4_500, reason: ORGANISER_SHARE_RECEIPT_REASON },
        { ...money, id: "extra", kind: "ADDITIONAL", status: "SUCCEEDED", amountCents: 1_000, reason: ORGANISER_EXTRA_RECEIPT_REASON },
      ],
      lines: [...row.lines, ...toLines([extra])],
    };
  };

  it("MUTATION: an extra the organiser paid later is no part of the joiner's share, so the share's line is no SOURCE_DRIFT", () => {
    expect(integrity(withExtra())).toEqual([]);
    const wrong = withExtra();
    expect(integrity({ ...wrong, payment: { ...wrong.payment!, amountCents: 5_600 } })).toContain("SOURCE_DRIFT");
  });

  it("MUTATION: the share's own row is not a second payment with no line, and the extra's is where its line is missing", () => {
    expect(unpostedSettlements(withExtra()).count).toBe(0);
    const unposted = withExtra();
    expect(unpostedSettlements({ ...unposted, lines: unposted.lines.filter((line) => line.anchorId !== "extra") })).toMatchObject({ capturedCents: 1_000, count: 1 });
    // A share the settlement never posted is still named as one the back-post has to add.
    expect(unpostedSettlements({ ...unposted, lines: unposted.lines.filter((line) => line.anchorId === "extra") })).toMatchObject({ capturedCents: 4_500, count: 1 });
  });
});
