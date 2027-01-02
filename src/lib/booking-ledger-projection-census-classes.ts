/**
 * THE NAMED CLASSES OF THE BOOKING-LEDGER PROJECTION CENSUS (#3583, `INV-MONEY-037`; design `docs/design/booking-ledger.md` §6).
 *
 * The census compares each money column with the ledger lines that project it.
 * Where the two differ by design — a column with another derivation, a refund
 * still in flight, a decision a person took — the difference is NAMED here,
 * and each name is a figure computed from EVIDENCE the delta does not contain:
 * a row, a line matched to its row, a frozen snapshot. A residual is classified
 * only when it equals, to the cent, the sum of the components found for it;
 * anything else is a disagreement. That is the rule that keeps a class from
 * swallowing drift: a class explains an exact amount, never a direction or a
 * shape, and removing its evidence removes the class
 * (`booking-ledger-projection-census.test.ts` proves both for every class).
 *
 * Pure: no reads, no writes, no Prisma client. The rows arrive from
 * `booking-ledger-projection-census-store.ts`; the identities live in `booking-ledger-projection-census.ts`.
 */
import type { LedgerLineKind, ManualRefundTaskStatus } from "@prisma/client";
import { CAPTURE_KINDS } from "@/lib/booking-ledger-capture-kinds";

import type { BookingLedgerCensusRow, CensusLedgerLine } from "@/lib/booking-ledger-projection-census-row";
import { groupRefundDividedAfreshCents, inFlightGroupPlanRefundCents } from "@/lib/booking-ledger-projection-census-group";
import { captureKey, creditKey, groupSettlementShareKey, handBackKey, refundKey } from "@/lib/booking-ledger-posting-keys";
import { reviewAdjustmentEvidence } from "@/lib/booking-ledger-projection-census-review-adjustments";
import { settlementChainWalker } from "@/lib/booking-ledger-settlement-posting";
import { liveLines } from "@/lib/booking-ledger-modification-posting";
import { isCapturedPaymentStatus } from "@/lib/booking-payment-state";
import { isPaidLikeBookingStatus } from "@/lib/booking-status";
import { deriveCardAppliedCreditDoublePayFinding } from "@/lib/card-applied-credit-double-pay";
import { cancellationCreditDescription } from "@/lib/cancellation-settled-money";
import { internetBankingSettlementEvidence, type InternetBankingSettlementEvidence } from "@/lib/internet-banking-settlement-evidence";
import { isCancellationCreditRestoreOf, isCancellationCreditRestoreRow, isCreditAppliedToBooking, isCreditIssuedFromBooking } from "@/lib/member-credit-booking-rows";
import { isGroupOrganiserHandBackTask } from "@/lib/group-organiser-hand-back-rules";
import { isLateCaptureHandBackTask } from "@/lib/late-capture-hand-back-task";
import { editReviewRefundedMember } from "@/lib/manual-refund-hand-back-route";
import { isAppealHandBackTask, isCancelCardShortfallTask } from "@/lib/manual-refund-task-settlement-rules";
import { ORGANISER_SHARE_RECEIPT_REASON } from "@/lib/organiser-extra-state";
import { cardRefundOperationUnmadeCents } from "@/lib/open-card-refund-owed";
import { isPaymentRecoveryOperationInFlight } from "@/lib/payment-recovery-constants";
import { isAppealRefundRecoveryKey, isBookingCancelCardRefundRecoveryKey, organiserChildRefundOwedBy } from "@/lib/payment-recovery-keys";
import {
  LEGACY_BACKFILL_REASONS,
  isCapturedTransactionStatus,
  isRecordedRefundStatus,
  latestTransactionOfKind,
} from "@/lib/payment-transaction-status";

// ---------------------------------------------------------------------------
// The owner's decisions on #3583 (3 Oct 2026) and #4075 (15 Oct 2026). Each is ONE line.
// ---------------------------------------------------------------------------

export const BOOKING_LEDGER_CENSUS_GATE_POLICY = {
  /**
   * Owner decision 1, A (#3583, 3 Oct 2026): bookings damaged by #3791,
   * #3792 or #1641's shape are listed under `KNOWN_DEFECT_HISTORY` and HOLD the
   * gate until each is corrected by an officer or written off with the owner's
   * acknowledgement on #3583 — that written-off list is the census's
   * `--acknowledged` file. Option B (a class that does not hold) was declined.
   */
  knownDefectHistoryHoldsGate: true,
  /**
   * Owner decision 2, A (#3583, 3 Oct 2026): a group-booking child settled
   * through `GroupBookingSettlement` is named `GROUP_SETTLEMENT_OFF_LEDGER` and
   * does not hold the gate; its poster is #3854, which lands before #3584 moves
   * a reader that shows one. Option B (the poster here) was declined. The class
   * is exempt BECAUSE that poster posts the child, so it names only a child
   * whose lines the poster's own planner would make the census agree on
   * outright (#3854 F1); any other is `GROUP_SETTLEMENT_UNPOSTABLE`, a coverage gap.
   */
  groupSettlementOffLedgerHoldsGate: false,
  /**
   * Owner decision, #4075 (15 Oct 2026): a paid refund appeal on a cancelled
   * booking is a separate, named give-back (the kept fee stays as charged), and
   * one that matches its recorded outcome to the cent agrees, so it is listed
   * only: `REFUND_APPEAL_PAID` is never acknowledged one by one. A mismatch still disagrees.
   */
  refundAppealPaidHoldsGate: false,
} as const;

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

export const BOOKING_LEDGER_CENSUS_CLASSES = [
  "NOTHING_CAPTURED",
  "CREDIT_MIRROR_XERO_CAP",
  "REFUND_MIRROR_HAND_BACK",
  "REFUND_MIRROR_CREDIT_ALLOCATION",
  "REFUND_MIRROR_FAILED_REFUND",
  "REFUND_MIRROR_LEGACY_SEED",
  "V3_LEGACY_HAND_BACK",
  "CHANGE_FEE_REVERSED_BY_CANCELLATION",
  "RETAINED_REVIEW_SHARE",
  "IN_FLIGHT_HAND_BACK",
  "IN_FLIGHT_REFUND",
  "V5_PLANNED_REFUND_SHORT",
  "D2_DISMISSED_HAND_BACK",
  "REFUND_APPEAL_PAID",
  "AMBIGUOUS_REVIEW_GIVE_BACK",
  "KNOWN_DEFECT_HISTORY",
  "GROUP_SETTLEMENT_OFF_LEDGER",
  "GROUP_REFUND_DIVIDED_AFRESH",
] as const;
export type BookingLedgerCensusClass = (typeof BOOKING_LEDGER_CENSUS_CLASSES)[number];

/**
 * Before the back-post (PR 2 of #3583), the gap itself: every one holds the
 * gate. `UNPOSTED_SETTLEMENT` is a captured transaction or a recorded refund
 * with no live line of its own; `UNPOSTED_LEGACY_REFUND` is money handed back
 * before the posters existed (a legacy seed's refund, a V3 hand-back) that
 * `owed(b)` cannot yet see. `GROUP_SETTLEMENT_UNPOSTABLE` is a group-settled
 * child with no lines whose lines, planned as the back-post would post them,
 * would not make the census agree OUTRIGHT (#3854 F1): either the back-post
 * refuses them (correct the history), or it posts them and the census then
 * names a class to acknowledge (run the back-post, then acknowledge) — the
 * evaluation's `groupSettlementUnpostable` says which. The gap itself is
 * never acknowledgeable, like every gap here.
 */
export const BOOKING_LEDGER_COVERAGE_KINDS = [
  "NO_LINES",
  "NOT_CONFIRMED_ON_LEDGER",
  "UNPOSTED_EDIT",
  "UNPOSTED_CHANGE_FEE",
  "UNPOSTED_CREDIT",
  "UNPOSTED_SETTLEMENT",
  "UNPOSTED_LEGACY_REFUND",
  "GROUP_SETTLEMENT_UNPOSTABLE",
] as const;
export type BookingLedgerCoverageKind = (typeof BOOKING_LEDGER_COVERAGE_KINDS)[number];

/**
 * How a class's instances bear on the gate. Design §6: "no booking in a class
 * that holds the gate, every other class acknowledged by the owner on #3583".
 *
 * - `HOLDS`: `KNOWN_DEFECT_HISTORY` (owner decision 1), until each booking is
 *   corrected or written off in the acknowledgement file.
 * - `ACKNOWLEDGE`: every class the owner has not decided. Each instance holds
 *   the gate until the acknowledgement file lists it to the cent, so an
 *   expected state — an in-flight refund included — is signed off, never
 *   waved through, and one that moves goes stale.
 * - `OPEN`: `GROUP_SETTLEMENT_OFF_LEDGER` (owner decision 2), listed only — a
 *   child the poster will post and the census will then agree on (#3854 F1) —
 *   and `REFUND_APPEAL_PAID` (#4075), an appeal paid back exactly as recorded.
 */
export type BookingLedgerClassGateRule = "HOLDS" | "ACKNOWLEDGE" | "OPEN";

export function classGateRule(name: BookingLedgerCensusClass): BookingLedgerClassGateRule {
  if (name === "KNOWN_DEFECT_HISTORY") return BOOKING_LEDGER_CENSUS_GATE_POLICY.knownDefectHistoryHoldsGate ? "HOLDS" : "ACKNOWLEDGE";
  if (name === "GROUP_SETTLEMENT_OFF_LEDGER") return BOOKING_LEDGER_CENSUS_GATE_POLICY.groupSettlementOffLedgerHoldsGate ? "HOLDS" : "OPEN";
  if (name === "REFUND_APPEAL_PAID") return BOOKING_LEDGER_CENSUS_GATE_POLICY.refundAppealPaidHoldsGate ? "HOLDS" : "OPEN";
  return "ACKNOWLEDGE";
}

/** One named part of a residual, in the identity's own delta terms (column − ledger). */
export type ResidualComponent = {
  name: BookingLedgerCensusClass | BookingLedgerCoverageKind;
  cents: number;
  detail?: string;
};

export function isCoverageName(name: ResidualComponent["name"]): name is BookingLedgerCoverageKind {
  return (BOOKING_LEDGER_COVERAGE_KINDS as readonly string[]).includes(name);
}

/**
 * The first alternative whose non-zero components add up to the residual
 * EXACTLY, or null. An alternative with nothing in it explains nothing, so a
 * residual is never classified by an empty set.
 */
export function explainResidual(
  deltaCents: number,
  alternatives: ReadonlyArray<readonly ResidualComponent[]>,
): ResidualComponent[] | null {
  if (deltaCents === 0) return null;
  for (const alternative of alternatives) {
    const present = alternative.filter((component) => component.cents !== 0);
    if (present.length === 0) continue;
    if (present.reduce((sum, component) => sum + component.cents, 0) === deltaCents) return present;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Ledger figures and evidence every predicate shares
// ---------------------------------------------------------------------------

export { CAPTURE_KINDS }; // #4516 (`INV-SSOT`): the one list lives in its leaf module.

export function sumKinds(lines: readonly CensusLedgerLine[], kinds: readonly LedgerLineKind[]): number {
  let total = 0;
  for (const line of lines) if (kinds.includes(line.kind)) total += line.amountCents;
  return total;
}

type Credit = BookingLedgerCensusRow["credits"][number];

/** Credit applied to the booking by its rows: `deriveBookingAppliedCreditCents`'s sum, unfloored. */
function appliedRowsCents(row: BookingLedgerCensusRow): number {
  return -row.credits.filter((credit) => isCreditAppliedToBooking(credit, row.booking.id)).reduce((sum, credit) => sum + credit.amountCents, 0);
}

function isIssuedFromBooking(row: BookingLedgerCensusRow, credit: Credit): boolean {
  return isCreditIssuedFromBooking(credit, row.booking.id);
}

/**
 * Credit applied to the booking that no Xero note or (#5204) overpayment allocates, floored at zero:
 * #1620's figure on an internet-banking payment, and the applied slice #1641's
 * card fingerprint reads. One sum for both.
 */
export function unallocatedAppliedCreditCents(row: BookingLedgerCensusRow): number {
  return Math.max(
    0,
    -row.credits
      .filter((credit) => isCreditAppliedToBooking(credit, row.booking.id) && credit.xeroCreditNoteId === null && credit.xeroCashCreditId === null)
      .reduce((sum, credit) => sum + credit.amountCents, 0),
  );
}

/**
 * An issued credit row whose writer ran `applyLocalRefundAllocation` beside it,
 * so it raised `refundedAmountCents`: the cancel's credit branch
 * (`createCancellationCredit`, its own description) and a reduction credited to
 * account. A restore and the Xero inbound mints never moved the column.
 */
export function isAllocatingCredit(row: BookingLedgerCensusRow, credit: Credit): boolean {
  return (
    isIssuedFromBooking(row, credit) &&
    !isCancellationCreditRestoreRow(credit) &&
    ((credit.type === "CANCELLATION_REFUND" && credit.description === cancellationCreditDescription(row.booking.id)) ||
      credit.type === "BOOKING_MODIFICATION_REFUND")
  );
}

/** The live credit line posted for one row, keyed `credit:<id>` (`INV-MONEY-035`), or null. */
function creditLineFor(row: BookingLedgerCensusRow, credit: Credit): CensusLedgerLine | null {
  const key = creditKey(credit.id);
  return row.lines.find((line) => line.postingKey === key) ?? null;
}

/** Credit rows that move money and no line records: `UNPOSTED_CREDIT`. */
export function unpostedCredits(row: BookingLedgerCensusRow): Credit[] {
  return row.credits.filter((credit) => credit.amountCents !== 0 && creditLineFor(row, credit) === null);
}

/** Issued credit no `refundedAmountCents` allocation counted, with its line: what owed(b) holds beyond the column's refunds. */
export function nonAllocatingIssuedCents(row: BookingLedgerCensusRow): number {
  return row.credits
    .filter((credit) => isIssuedFromBooking(row, credit) && !isAllocatingCredit(row, credit))
    .reduce((sum, credit) => sum + credit.amountCents, 0);
}

function capturedTransactions(row: BookingLedgerCensusRow) {
  return row.transactions.filter((txn) => isCapturedTransactionStatus(txn.status) && txn.amountCents > 0);
}

/**
 * Settlement sources with no live line of their own (`UNPOSTED_SETTLEMENT`):
 * a captured transaction with no live `capture:<id>` chain, a recorded refund
 * with no live `refund:<id>` chain — the same sources, on the same rule, the settlement sync
 * posts from (`planSettlementLines`). A group joiner's share row is posted by the settlement's share line.
 */
export function unpostedSettlements(row: BookingLedgerCensusRow): { capturedCents: number; refundedCents: number; count: number } {
  const walk = settlementChainWalker(row.lines);
  const shareKey = row.groupSettlement ? groupSettlementShareKey(row.groupSettlement.id, row.booking.id) : null;
  const captures = capturedTransactions(row).filter((txn) => walk(txn.reason === ORGANISER_SHARE_RECEIPT_REASON && shareKey ? shareKey : captureKey(txn.id)).live === null);
  const refunds = row.refunds.filter(
    (refund) => isRecordedRefundStatus(refund.status) && refund.amountCents > 0 && walk(refundKey(refund.id)).live === null,
  );
  return {
    capturedCents: captures.reduce((sum, txn) => sum + txn.amountCents, 0),
    refundedCents: refunds.reduce((sum, refund) => sum + refund.amountCents, 0),
    count: captures.length + refunds.length,
  };
}

/**
 * Whether an internet-banking payment's current invoice is proven paid, from
 * settlement evidence and never the status mirror (#3632,
 * `internet-banking-settlement-evidence.ts`); null on any other payment.
 */
export function ibSettlementEvidence(row: BookingLedgerCensusRow): InternetBankingSettlementEvidence | null {
  if (row.payment?.source !== "INTERNET_BANKING") return null;
  return internetBankingSettlementEvidence({ ...row.payment, transactions: row.transactions });
}

/**
 * `amountCents` with nothing captured is the latest primary's face amount
 * (`reconcilePaymentAggregates`). The evidence: a booking that is not paid, a
 * payment whose own status is not a captured one, no captured transaction, no
 * capture line, and a primary to take the face amount from. A PAID booking
 * whose payment SUCCEEDED beside a still-pending primary is not this shape:
 * its capture is missing, which is a disagreement.
 */
function nothingCapturedFaceCents(row: BookingLedgerCensusRow): number {
  if (isPaidLikeBookingStatus(row.booking.status) || (row.payment !== null && isCapturedPaymentStatus(row.payment.status))) return 0;
  // A bank transfer proven paid (#3632) is never "nothing captured".
  const evidence = ibSettlementEvidence(row);
  if (evidence !== null && evidence !== "unverified") return 0;
  if (sumKinds(row.lines, CAPTURE_KINDS) !== 0 || capturedTransactions(row).length > 0) return 0;
  return latestTransactionOfKind(row.transactions, "PRIMARY")?.amountCents ?? 0;
}

/**
 * The Xero allocation repair caps `creditAppliedCents` at the payment amount.
 * Named only on independent evidence that the money adds up — the price plus
 * fees equals what the ledger captured plus the applied rows, the ledger agrees
 * with the rows — and that the repair ran (an applied row stamped with a Xero
 * note). The column is then the only wrong figure.
 */
function xeroCapEvidence(row: BookingLedgerCensusRow): { appliedCents: number; cappedCents: number } | null {
  const payment = row.payment;
  if (!payment) return null;
  const applied = appliedRowsCents(row);
  const captured = sumKinds(row.lines, CAPTURE_KINDS);
  const repaired = row.credits.some((credit) => credit.type === "BOOKING_APPLIED" && credit.xeroCreditNoteId !== null);
  if (
    !repaired ||
    applied <= payment.amountCents ||
    sumKinds(row.lines, ["CREDIT_APPLIED"]) !== applied ||
    row.booking.finalPriceCents + payment.changeFeeCents !== captured + applied
  ) {
    return null;
  }
  return { appliedCents: applied, cappedCents: payment.amountCents };
}

const DOUBLE_PAY_DETAIL = "#1641 shape (the path may still be live; see the issue linked from #3583)";

/**
 * #1641's shape: a full-price card capture beside applied credit nobody
 * allocated — the member paid the applied slice twice. Its fingerprint is the
 * card audit's own (`card-applied-credit-double-pay.ts`), on its own
 * population: a captured card payment on a booking that is not cancelled.
 * Not only history: the path that makes it may still be live.
 */
function cardDoublePayCents(row: BookingLedgerCensusRow): number {
  const payment = row.payment;
  if (!payment || payment.source === "INTERNET_BANKING" || payment.status !== "SUCCEEDED" || row.booking.status === "CANCELLED") {
    return 0;
  }
  const unallocated = unallocatedAppliedCreditCents(row);
  const finding = deriveCardAppliedCreditDoublePayFinding({
    paymentId: payment.id,
    bookingId: row.booking.id,
    bookingStatus: row.booking.status,
    paymentStatus: payment.status,
    paymentSource: payment.source,
    amountCents: payment.amountCents,
    creditAppliedCents: payment.creditAppliedCents,
    finalPriceCents: row.booking.finalPriceCents,
    ledgerAppliedCents: unallocated,
  });
  return finding?.strandExposureCents ?? 0;
}

/** Hand-backs the ledger records against a completed task: −Σ matched live BANK_REFUND lines (one reversed after its
 * note's void, #4162, records none) - the share, or a review's netted hand-back its stand-in bears out (#3835). */
function handBackCents(row: BookingLedgerCensusRow): number {
  const netted = reviewAdjustmentEvidence(row).nettedHandBackLineIds;
  return -liveLines(row.lines)
    .filter(
      (line) =>
        line.kind === "BANK_REFUND" &&
        line.anchorKind === "REVIEW_TASK" &&
        row.tasks.some((task) => task.id === line.anchorId && task.status === "COMPLETED" && (task.amountCents === -line.amountCents || netted.has(line.id))),
    )
    .reduce((sum, line) => sum + line.amountCents, 0);
}

/** V3: a completed late-capture hand-back (`isLateCaptureHandBackTask`) on a deleted booking's card payment, which posts no `BANK_REFUND`. */
function v3Cents(row: BookingLedgerCensusRow): number {
  const payment = row.payment;
  if (!payment || payment.source !== "STRIPE" || row.booking.deletedAt === null) return 0;
  return row.tasks
    .filter(
      (task) =>
        isLateCaptureHandBackTask(task) &&
        task.status === "COMPLETED" &&
        task.lateCaptureApprovalIntentId === null &&
        task.paymentId === payment.id,
    )
    .reduce((sum, task) => sum + (task.amountCents ?? 0), 0);
}

/** Allocations the ledger records: −Σ the live lines matched, by key, to allocating rows. */
function creditAllocationCents(row: BookingLedgerCensusRow): number {
  return row.credits
    .filter((credit) => isAllocatingCredit(row, credit))
    .reduce((sum, credit) => sum - (creditLineFor(row, credit)?.amountCents ?? 0), 0);
}

/**
 * What a transaction's refunded total holds beyond its own recorded refunds:
 * the local allocations (`applyLocalRefundAllocation`) that wrote no refund row.
 */
export function unrecordedRefundedCents(row: BookingLedgerCensusRow, txn: BookingLedgerCensusRow["transactions"][number]): number {
  const recorded = row.refunds
    .filter((refund) => refund.paymentTransactionId === txn.id && isRecordedRefundStatus(refund.status))
    .reduce((sum, refund) => sum + refund.amountCents, 0);
  return txn.refundedAmountCents - recorded;
}

/**
 * A refund the legacy backfill seeded onto a transaction with no refund row.
 * Each cent of the column is explained once: a credit allocation or hand-back
 * raises the same per-transaction totals, and its own row explains it first
 * (`REFUND_MIRROR_CREDIT_ALLOCATION`, `REFUND_MIRROR_HAND_BACK`,
 * `V3_LEGACY_HAND_BACK`, an unposted allocating row), so the seed is only what
 * no row explains, and never more than the legacy transactions hold.
 */
export function legacySeedCents(row: BookingLedgerCensusRow): number {
  const isLegacy = (txn: BookingLedgerCensusRow["transactions"][number]) => LEGACY_BACKFILL_REASONS.includes(txn.reason ?? "");
  const onLegacy = row.transactions.filter(isLegacy).reduce((sum, txn) => sum + unrecordedRefundedCents(row, txn), 0);
  if (onLegacy <= 0) return onLegacy;
  const unrecorded = row.transactions.reduce((sum, txn) => sum + unrecordedRefundedCents(row, txn), 0);
  const explainedByRows = creditAllocationCents(row) + unpostedAllocationCents(row) + handBackCents(row) + v3Cents(row);
  return Math.min(onLegacy, Math.max(0, unrecorded - explainedByRows));
}

/** Allocating credit rows no line records yet (`UNPOSTED_CREDIT` on the refunded column). */
function unpostedAllocationCents(row: BookingLedgerCensusRow): number {
  return unpostedCredits(row)
    .filter((credit) => isAllocatingCredit(row, credit))
    .reduce((sum, credit) => sum + credit.amountCents, 0);
}

/**
 * A refund that failed after it was counted, on its OWN evidence: the ledger
 * posted its `refund:<id>` line and then reversed it, so the refund was once
 * recorded. A failed refund the ledger never saw proves nothing about the
 * column, and must not explain a same-sized gap elsewhere.
 */
function failedRefundCents(row: BookingLedgerCensusRow): number {
  const walk = settlementChainWalker(row.lines);
  return row.refunds
    .filter((refund) => {
      if (isRecordedRefundStatus(refund.status)) return false;
      const key = refundKey(refund.id);
      return row.lines.some((line) => line.postingKey === key) && walk(key).live === null;
    })
    .reduce((sum, refund) => sum + refund.amountCents, 0);
}

/** Money handed back before the posters existed, which no line can yet record: `UNPOSTED_LEGACY_REFUND` on owed(b). */
function legacyRefundCents(row: BookingLedgerCensusRow): number {
  return v3Cents(row) + legacySeedCents(row);
}

/**
 * A completed CHARGE share the booking's price does not carry: no stand-in
 * `AGREED_ADJUSTMENT` records it, AND no closure re-price moved the price by
 * it (a `PRICE_REBASE` history row whose lines net to the share; one re-price
 * carries one share). Only those can explain an ask the ledger does not.
 */
export function retainedChargeShareCents(row: BookingLedgerCensusRow): number {
  const rebaseMovements = row.modifications
    .filter((modification) => modification.modificationType === "PRICE_REBASE")
    .map((modification) =>
      row.lines.filter((line) => line.anchorKind === "MODIFICATION" && line.anchorId === modification.id).reduce((sum, line) => sum + line.amountCents, 0),
    );
  let retained = 0;
  for (const task of row.tasks) {
    const share = task.amountCents ?? 0;
    if (task.kind !== "EDIT_FINANCIAL_REVIEW" || task.status !== "COMPLETED" || task.settlementDirection !== "CHARGE_TO_MEMBER" || share <= 0) continue;
    const standIn = row.lines.some(
      (line) => line.kind === "AGREED_ADJUSTMENT" && line.anchorKind === "REVIEW_TASK" && line.anchorId === task.id && line.reversesLineId === null,
    );
    if (standIn) continue;
    const carried = rebaseMovements.indexOf(share);
    if (carried >= 0) {
      rebaseMovements.splice(carried, 1);
      continue;
    }
    retained += share;
  }
  return retained;
}

// ---------------------------------------------------------------------------
// Components, one function per identity, in that identity's delta terms
// ---------------------------------------------------------------------------

export function capturedComponents(row: BookingLedgerCensusRow): ResidualComponent[][] {
  return [
    [
      { name: "NOTHING_CAPTURED", cents: nothingCapturedFaceCents(row) },
      { name: "UNPOSTED_SETTLEMENT", cents: unpostedSettlements(row).capturedCents },
    ],
  ];
}

export function creditAppliedComponents(row: BookingLedgerCensusRow): ResidualComponent[][] {
  const cap = xeroCapEvidence(row);
  const unpostedApplied = unpostedCredits(row)
    .filter((credit) => credit.type === "BOOKING_APPLIED")
    .reduce((sum, credit) => sum - credit.amountCents, 0);
  return [
    [{ name: "CREDIT_MIRROR_XERO_CAP", cents: cap ? cap.cappedCents - cap.appliedCents : 0 }],
    [{ name: "KNOWN_DEFECT_HISTORY", cents: -cardDoublePayCents(row), detail: DOUBLE_PAY_DETAIL }],
    [{ name: "UNPOSTED_CREDIT", cents: unpostedApplied }],
  ];
}

/** What raised `refundedAmountCents` that is not a `CARD_REFUND` line (design §5.2, `INV-MONEY-034`). */
export function refundedComponents(row: BookingLedgerCensusRow): ResidualComponent[][] {
  const unpostedAllocations = unpostedAllocationCents(row);
  const base: ResidualComponent[] = [
    { name: "REFUND_MIRROR_HAND_BACK", cents: handBackCents(row) },
    { name: "V3_LEGACY_HAND_BACK", cents: v3Cents(row) },
    { name: "REFUND_MIRROR_CREDIT_ALLOCATION", cents: creditAllocationCents(row) },
    { name: "REFUND_MIRROR_LEGACY_SEED", cents: legacySeedCents(row) },
    { name: "UNPOSTED_CREDIT", cents: unpostedAllocations },
    { name: "UNPOSTED_SETTLEMENT", cents: unpostedSettlements(row).refundedCents },
  ];
  // A refund that failed after it was counted: subtracted again since #3640
  // (so absent from the residual), still counted before it (so all of it).
  return [base, [...base, { name: "REFUND_MIRROR_FAILED_REFUND", cents: failedRefundCents(row) }]];
}

/** Fees an edit charged that no `CHANGE_FEE` line records, and fees a cancellation took back. */
export function changeFeeComponents(row: BookingLedgerCensusRow, unpostedChangeFeeCents: number): ResidualComponent[][] {
  const reversedByCancellation =
    row.booking.status === "CANCELLED"
      ? -row.lines
          .filter((line) => line.kind === "CHANGE_FEE" && line.anchorKind === "CANCELLATION" && line.reversesLineId !== null)
          .reduce((sum, line) => sum + line.amountCents, 0)
      : 0;
  return [
    [
      { name: "CHANGE_FEE_REVERSED_BY_CANCELLATION", cents: reversedByCancellation },
      { name: "UNPOSTED_CHANGE_FEE", cents: unpostedChangeFeeCents },
    ],
  ];
}

/** The ask a CHARGE share raised that the booking's price does not carry (LANE-SYNC on #3583, 30 Sep). */
export function additionalComponents(row: BookingLedgerCensusRow, owedCents: number, liveAsk: boolean): ResidualComponent[][] {
  const retained = liveAsk && owedCents <= 0 ? retainedChargeShareCents(row) : 0;
  return [[{ name: "RETAINED_REVIEW_SHARE", cents: retained }]];
}

/**
 * A live booking's owed(b) against what its columns say is owed
 * (`INV-PAY-047`'s residual plus the ask). Each component is the SAME evidence
 * a column identity uses, in owed terms: a column-only figure moves the
 * column side, a missing line the ledger side.
 */
export function liveOwedComponents(
  row: BookingLedgerCensusRow,
  unposted: { priceCents: number; withCarriedCents: number; changeFeeCents: number },
): ResidualComponent[][] {
  const cap = xeroCapEvidence(row);
  const settlements = unpostedSettlements(row);
  const base: ResidualComponent[] = [
    { name: "NOTHING_CAPTURED", cents: -nothingCapturedFaceCents(row) },
    { name: "CREDIT_MIRROR_XERO_CAP", cents: cap ? cap.appliedCents - cap.cappedCents : 0 },
    { name: "KNOWN_DEFECT_HISTORY", cents: cardDoublePayCents(row), detail: DOUBLE_PAY_DETAIL },
    // On owed(b) a legacy refund is not the column being odd: it is money the
    // member got back that no line records, so post cut-over owed(b) would
    // be wrong by it. Coverage for the back-post, never a class.
    { name: "UNPOSTED_LEGACY_REFUND", cents: legacyRefundCents(row) },
    { name: "UNPOSTED_SETTLEMENT", cents: settlements.refundedCents - settlements.capturedCents },
    { name: "UNPOSTED_EDIT", cents: unposted.priceCents },
    { name: "UNPOSTED_CHANGE_FEE", cents: unposted.changeFeeCents },
    { name: "UNPOSTED_CREDIT", cents: unpostedCredits(row).reduce((sum, credit) => sum + credit.amountCents, 0) },
  ];
  const failed: ResidualComponent = { name: "REFUND_MIRROR_FAILED_REFUND", cents: failedRefundCents(row) };
  // Then with the carried edits too: a refused edit a later live edit passed
  // is still missing from the ledger (see `unpostedEdits`).
  const carried = base.map((component) => (component.name === "UNPOSTED_EDIT" ? { ...component, cents: unposted.withCarriedCents } : component));
  return [base, [...base, failed], carried, [...carried, failed]];
}

/**
 * A cancelled booking's `owed(b)` once its refunds have posted is zero; these
 * are the named reasons it is not yet, each in delta terms (`0 − owed`).
 */
export function cancelledOwedComponents(row: BookingLedgerCensusRow): ResidualComponent[][] {
  const nonCardPayment = row.payment !== null && row.payment.source !== "STRIPE";
  const handBacks = (status: ManualRefundTaskStatus, counted: (task: BookingLedgerCensusRow["tasks"][number]) => boolean = () => true) =>
    nonCardPayment
      ? row.tasks
          // #4042: a group organiser's hand-back repays the joiners' refunds, not this booking's.
          // #4120: nor is a refund appeal's the cancel's: raised after it, never netted by it (a refund the app held is: ALP-1230), so
          // open or dismissed it moves nothing; paid back, it is `REFUND_APPEAL_PAID`.
          .filter((task) => task.kind === "CANCELLED_BOOKING_HAND_BACK" && task.status === status && !isGroupOrganiserHandBackTask(task) && !isAppealHandBackTask(task) && counted(task))
          // ALP-1136: less a receipt set to 0 because its money never arrived, which leaves nothing to explain.
          .reduce((sum, task) => sum + Math.max(0, (task.amountCents ?? 0) - (task.neverArrivedReceiptCents ?? 0)), 0)
      : 0;
  // #5355: a hand-back dismissed as raised in error (a duplicate, or a refund recorded elsewhere) may be money another
  // task or line already accounts for, so the residual is tried with it counted and then, where that differs, without.
  const dismissedCents = [...new Set([handBacks("DISMISSED"), handBacks("DISMISSED", (task) => task.dismissalOutcome !== "RAISED_IN_ERROR")])];
  const appealKeys = new Set(row.appeals.flatMap((appeal) => appeal.recoveryKeys ?? []));
  const inFlightRefund = row.recoveryOperations
    .filter(
      (operation) =>
        (operation.type === "REFUND_BOOKING_MODIFICATION" || operation.type === "REFUND_SUPERSEDED_PAYMENT") &&
        isPaymentRecoveryOperationInFlight(operation) &&
        // #4120: an appeal's card refund (its own, or the organiser card's) is not the cancel's.
        !isAppealRefundRecoveryKey(operation.idempotencyKey) && !appealKeys.has(operation.idempotencyKey),
    )
    // #4117: less the slices its plan marks made - those are on the ledger already.
    .reduce((sum, operation) => sum + cardRefundOperationUnmadeCents(operation), 0);
  // V5: the card refund plan - a member cancel's row, a group joiner's (#4521), or a capacity race's per intent (#4147) - paid less than the
  // refund due: the snapshot's, or all a capacity race did not retain that the ledger captured (its settled is the plan's, #4125).
  const plannedCents = row.recoveryOperations
    .filter(({ idempotencyKey }) => isBookingCancelCardRefundRecoveryKey(row.booking.id, idempotencyKey) || organiserChildRefundOwedBy(idempotencyKey)?.door === "cancellation")
    .reduce((sum, operation) => sum + operation.amountCents, 0);
  const card = row.cancellation?.refundMethod === "card" ? row.cancellation : null;
  const race = card?.capacityRace;
  const policyRefundCents = race ? Math.min(race.paidAmountCents - race.retainedAmountCents, sumKinds(row.lines, CAPTURE_KINDS)) : (card?.settledAmountCents ?? 0);
  // #4097 (`INV-PAY-129`): less a shortfall part already paid back by bank, which posted its own `BANK_REFUND`.
  const shortfallPaidCents = row.tasks
    .filter((task) => isCancelCardShortfallTask(task) && task.status === "COMPLETED" && row.lines.some((line) => line.postingKey === handBackKey(task.id)))
    .reduce((sum, task) => sum + (task.amountCents ?? 0), 0);
  const v5 = Math.max(0, policyRefundCents - plannedCents - shortfallPaidCents);
  // #4120: an approved refund appeal gives back more than the cancel kept, and no charge line says so: what each
  // has refunded, by card or its own completed hand-back (`approvedAppealRefundedCents`) - never the approved amount, nor the lines.
  const appealPaidCents = row.appeals.reduce((sum, appeal) => sum + appeal.refundedCents, 0);
  return [...new Set([0, groupRefundDividedAfreshCents(row)])].flatMap((divided) => dismissedCents.map((dismissed) => [
    { name: "IN_FLIGHT_HAND_BACK", cents: handBacks("OPEN") + (row.heldRefundCents ?? 0) },
    { name: "D2_DISMISSED_HAND_BACK", cents: dismissed },
    { name: "IN_FLIGHT_REFUND", cents: inFlightRefund + inFlightGroupPlanRefundCents(row) },
    { name: "V5_PLANNED_REFUND_SHORT", cents: v5, ...(race ? { detail: "capacity race" } : {}) },
    { name: "REFUND_APPEAL_PAID", cents: -appealPaidCents },
    { name: "GROUP_REFUND_DIVIDED_AFRESH", cents: divided },
    { name: "UNPOSTED_CREDIT", cents: unpostedCredits(row).reduce((sum, credit) => sum + credit.amountCents, 0) },
    ...knownDefectHistory(row),
  ] satisfies ResidualComponent[]));
}

/**
 * #3791 and #3792, by shape (the plan comment's owner decision 1). On these
 * bookings the ledger is RIGHT: it records a real over-return or a real loss.
 */
function knownDefectHistory(row: BookingLedgerCensusRow): ResidualComponent[] {
  const bookingId = row.booking.id;
  const applied = sumKinds(row.lines, ["CREDIT_APPLIED"]);
  const found: ResidualComponent[] = [];

  // #3791, pre-fix evidence: on a credit-only booking a review share refunded
  // as credit was MINTED (a BOOKING_MODIFICATION_REFUND row, which the fix no
  // longer writes for money given back), beside the full applied figure, so
  // the cancellation's restore — at any tier — paid it again. owed = +the share.
  const mints = row.credits.filter((credit) => credit.type === "BOOKING_MODIFICATION_REFUND" && credit.sourceBookingId === bookingId);
  const refundShares = row.tasks
    .filter(editReviewRefundedMember)
    .map((task) => task.amountCents ?? 0);
  const everyMintIsAShare =
    mints.length > 0 &&
    mints.every((mint) => {
      const at = refundShares.indexOf(mint.amountCents);
      if (at < 0) return false;
      refundShares.splice(at, 1);
      return true;
    });
  if (sumKinds(row.lines, CAPTURE_KINDS) === 0 && applied > 0 && everyMintIsAShare) {
    found.push({ name: "KNOWN_DEFECT_HISTORY", cents: -mints.reduce((sum, mint) => sum + mint.amountCents, 0), detail: "#3791" });
  }

  // #3792: internet banking, the cash minted as credit, applied credit never
  // restored. owed = −Σ CREDIT_APPLIED.
  const receipts = sumKinds(row.lines, ["BANK_RECEIPT"]);
  if (
    row.payment?.source === "INTERNET_BANKING" &&
    receipts > 0 &&
    applied > 0 &&
    !row.credits.some((credit) => isCancellationCreditRestoreOf(credit, bookingId)) &&
    row.credits.some(
      (credit) =>
        credit.type === "CANCELLATION_REFUND" &&
        credit.sourceBookingId === bookingId &&
        !isCancellationCreditRestoreRow(credit) &&
        credit.amountCents === receipts,
    )
  ) {
    found.push({ name: "KNOWN_DEFECT_HISTORY", cents: applied, detail: "#3792" });
  }
  return found;
}

/**
 * The SHAPE of `GROUP_SETTLEMENT_OFF_LEDGER`: money that moved ONLY through the
 * organiser's settlement (owner decision 2 on #3583; its poster is #3854). Any
 * money of the child's own — a transaction, a refund, a credit row, or a
 * credit, refund or change-fee column — is money a poster here should have
 * recorded, so the child is coverage instead. The shape is necessary, not
 * sufficient: the census names the class only where the group child planner's
 * lines would agree (`booking-ledger-projection-census.ts`, #3854 F1).
 */
export function isGroupSettlementOffLedger(row: BookingLedgerCensusRow): boolean {
  const payment = row.payment;
  return (
    row.booking.organiserSettled &&
    row.lines.length === 0 &&
    row.transactions.length === 0 &&
    row.refunds.length === 0 &&
    row.credits.length === 0 &&
    (payment === null || (payment.creditAppliedCents === 0 && payment.refundedAmountCents === 0 && payment.changeFeeCents === 0))
  );
}
