/**
 * WHAT THE BOOKING-LEDGER CENSUS KNOWS OF A GROUP ORGANISER'S SETTLEMENT
 * (#3854, on #3583's census, `INV-MONEY-037`; design
 * `docs/design/booking-ledger.md` §5.2, §6).
 *
 * A child its organiser settled holds lines anchored `GROUP_SETTLEMENT`: its
 * share (`groupSettlementShareKey`) and, under a frozen mirror plan, its
 * refund (`groupSettlementRefundKey`). These are the predicates the census
 * judges them by, from the child's snapshot row. Pure: it reads nothing.
 */
import { groupSettlementRefundKey, groupSettlementShareKey } from "@/lib/booking-ledger-posting-keys";
import { groupSettlementRefundLineKind } from "@/lib/booking-ledger-group-settlement-posting";
import { isCapturedPaymentStatus } from "@/lib/booking-payment-state";
import { planCancellationChargeLines } from "@/lib/booking-ledger-cancellation-posting";
import type { ReversibleChargeLine } from "@/lib/booking-ledger-charge-line";
import { planConfirmationChargeLines } from "@/lib/booking-ledger-confirmation-posting";
import {
  groupChildHandBacksFromRows,
  needsPerChildCommittedRefund,
  organiserCardAppealRefundsFromRows,
  organiserChildRefundEvidenceFromRows,
  planGroupChildLines,
} from "@/lib/booking-ledger-group-child-plan";
import { ledgerLineAmountCents, type BookingLedgerPosting } from "@/lib/booking-ledger-write";
import { deserializeRefundPlan, mirrorPlanRefundedCents, organiserChildCommittedRefundFrom, refundPlanDividedFrom } from "@/lib/group-settlement-refund-plan";
import { joinerShareCents, paidByEarlierGroupPayment } from "@/lib/group-joiner-payment";
import type { BookingLedgerCensusRow, CensusLedgerLine } from "@/lib/booking-ledger-projection-census-row";

/** The share and refund keys' namespace, for the census's key-to-anchor table. */
export const GROUP_SETTLEMENT_KEY_EXAMPLES = [groupSettlementShareKey("s", "b"), groupSettlementRefundKey("s", "b")] as const;

/** What the settlement's frozen `{childId: cents}` mirror plan hands back on this child. */
function plannedMirrorRefundCents(row: BookingLedgerCensusRow): number {
  const settlement = row.groupSettlement;
  return settlement ? (deserializeRefundPlan(settlement.refundPlan).get(row.booking.id) ?? 0) : 0;
}

/**
 * Does the settlement still say what a `GROUP_SETTLEMENT` line says? The share
 * is the child's payment (the settle writes both from its price), under a
 * settlement that captured — SUCCEEDED, PARTIALLY_REFUNDED or REFUNDED
 * (`isCapturedPaymentStatus`); the refund is the frozen plan's share for the
 * child. Null when it does.
 *
 * A group refunded in full can be paid again, and its settlement row is then the
 * later payment's (#4521). The share of a joiner an EARLIER one paid for, always a
 * card payment, is judged by the joiner's own payment: $45.00 by card stays right
 * while the settlement says bank transfer, and while the later payment is unpaid.
 */
export function groupSettlementSourceDrift(row: BookingLedgerCensusRow, line: CensusLedgerLine): string | null {
  const settlement = row.groupSettlement;
  const bookingId = row.booking.id;
  if (!settlement || settlement.id !== line.anchorId) return `no group settlement ${line.anchorId} paid this booking`;
  const earlier = paidByEarlierGroupPayment(settlement, row.recoveryOperations);
  const paidBy = earlier ? { source: "STRIPE", status: row.payment?.status ?? "PENDING" } : settlement;
  if (line.postingKey === groupSettlementShareKey(settlement.id, bookingId)) {
    if (line.kind !== (paidBy.source === "STRIPE" ? "CARD_CAPTURE" : "BANK_RECEIPT")) return `a ${line.kind} share on a ${paidBy.source} settlement`;
    // The share's evidence is that the settlement CAPTURED, not that it still
    // holds the money: an organiser cancel at 100% leaves it REFUNDED, and the
    // share it paid stands, its refunds posted beside it (#3854 K2).
    if (!isCapturedPaymentStatus(paidBy.status)) return `settlement ${settlement.id} is ${paidBy.status}, never captured`;
    const paid = row.payment ? joinerShareCents({ amountCents: row.payment.amountCents, transactions: row.transactions }) : 0;
    return line.amountCents === paid ? null : `the child's payment holds ${paid} of it, the share line ${line.amountCents}`;
  }
  if (line.postingKey === groupSettlementRefundKey(settlement.id, bookingId)) {
    // A card plan closed on Stuck States as paid by bank posts a bank refund (#4851).
    const expected = groupSettlementRefundLineKind(settlement);
    if (line.kind !== expected) return `a ${line.kind} refund where the settlement's plan was refunded as ${expected}`;
    const planned = plannedMirrorRefundCents(row);
    return line.amountCents === -planned ? null : `the settlement's plan refunds ${planned}, the line ${line.amountCents}`;
  }
  return `a line under group settlement ${settlement.id} keyed ${line.postingKey ?? "(none)"}`;
}

/**
 * The refunds an Internet Banking settlement's mirror plan posted as
 * `BANK_REFUND`, positive: the same transaction raised `refundedAmountCents`
 * by them, so the REFUNDED identity counts them beside `CARD_REFUND`.
 */
export function groupSettlementBankRefundCents(lines: readonly CensusLedgerLine[]): number {
  return -lines
    .filter((line) => line.kind === "BANK_REFUND" && line.anchorKind === "GROUP_SETTLEMENT")
    .reduce((sum, line) => sum + line.amountCents, 0);
}

/**
 * A pre-#3653 card plan's refund still in flight: the group has ONE recovery
 * operation for the whole plan, anchored on the organiser's or the first
 * child's payment, so each child's share of it is sized from the plan — and
 * only while the child's own refund line has not posted (`IN_FLIGHT_REFUND`).
 */
export function inFlightGroupPlanRefundCents(row: BookingLedgerCensusRow): number {
  const settlement = row.groupSettlement;
  if (!settlement?.refundRecoveryInFlight) return 0;
  const key = groupSettlementRefundKey(settlement.id, row.booking.id);
  if (row.lines.some((line) => line.postingKey === key)) return 0;
  return plannedMirrorRefundCents(row);
}

/** What the booking's approved refund appeals have refunded so far, by whatever door. */
export const approvedAppealsPaidCents = (row: Pick<BookingLedgerCensusRow, "appeals">): number => row.appeals.reduce((sum, appeal) => sum + appeal.refundedCents, 0);

/**
 * #5631: what a Stuck States close moved off (positive) or onto (negative) this
 * child when it divided an old whole-group refund afresh. The child's kept
 * figure was posted when the group was cancelled, less the share saved then,
 * and stays as charged (as a paid appeal leaves it, `REFUND_APPEAL_PAID`), so
 * `owed(b)` is out by exactly this. That saved share is capped as the kept
 * figure capped it (`mirrorPlanRefundedCents`), over the refunds standing at the
 * cancel: today's, less this share and every appeal paid since, by whatever door
 * (the figure `REFUND_APPEAL_PAID` explains). A child its own member cancelled
 * keeps what its own snapshot froze, so it has none.
 * STATED LIMIT: an edit's card refund still owed at the cancel and made since is
 * read as made before it. The kept figure never netted one, so the child stays an
 * unexplained disagreement, by that refund or, if less, by what its payment had
 * left after its saved share. Undivided, it already disagrees by the whole refund.
 * The census tries without it first: a child back-posted after the division
 * already keeps the right figure.
 */
export function groupRefundDividedAfreshCents(row: BookingLedgerCensusRow): number {
  const savedPlan = refundPlanDividedFrom(row.groupSettlement?.refundPlan);
  if (!savedPlan || row.cancellation !== null) return 0;
  const shareCents = plannedMirrorRefundCents(row);
  const savedCents = savedPlan.get(row.booking.id) ?? 0;
  if (!row.payment) return savedCents - shareCents;
  const refundedAmountCents = Math.max(0, row.payment.refundedAmountCents - shareCents - approvedAppealsPaidCents(row));
  return mirrorPlanRefundedCents({ amountCents: row.payment.amountCents, refundedAmountCents }, savedCents) - refundedAmountCents - shareCents;
}

/** Planned postings as the census reads lines: ids and a posting instant of the plan's own. */
function plannedLines(postings: readonly BookingLedgerPosting[], postedAt: Date, idPrefix: string): Array<{ line: CensusLedgerLine; posting: BookingLedgerPosting }> {
  return postings.map((posting, index) => ({
    posting,
    line: {
      id: `${idPrefix}${index}`,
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
      postedAt,
    },
  }));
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

/**
 * #3854 F1: the lines the back-post would post on a group-settled child that
 * holds none, planned in memory from the census's one snapshot through the
 * planners the back-post posts by — the confirmation
 * (`planConfirmationChargeLines`), the share and plan refund
 * (`planGroupChildLines`, the back-post's own group planner), and the
 * cancellation with the kept figure the back-post would use
 * (`planCancellationChargeLines`). Null wherever the back-post would refuse or
 * post something these do not plan — an unpriced or unreconciled confirmation,
 * shares that do not add up, a child no settlement paid, a change fee, an
 * unreadable snapshot — or would post nothing: the census then holds the child.
 * Writes nothing.
 */
export function plannedGroupChildLines(row: BookingLedgerCensusRow): CensusLedgerLine[] | null {
  const { booking, payment, groupSettlement: settlement, groupChild: evidence } = row;
  if (!evidence || !settlement || !payment) return null;
  // An edit's change fee would post a line of its own; the history is not one this plans.
  if (row.modifications.some((modification) => modification.changeFeeCents > 0)) return null;
  const confirmation = planConfirmationChargeLines(evidence.pricing);
  if (confirmation.unpricedStrandIds.length > 0 || !confirmation.reconciles) return null;
  const child = { id: booking.id, lodgeId: evidence.pricing.lodgeId, status: booking.status, cancelledWithoutSnapshot: evidence.cancelledWithoutSnapshot };
  const group = planGroupChildLines({
    child,
    payment,
    settlement,
    siblings: evidence.siblings,
    perChildCommittedRefundCents:
      needsPerChildCommittedRefund(child, settlement) && settlement.stripePaymentIntentId
        ? organiserChildCommittedRefundFrom(
            payment.refundedAmountCents,
            organiserChildRefundEvidenceFromRows({
              paymentId: payment.id,
              paymentIntentId: settlement.stripePaymentIntentId,
              refunds: row.refunds,
              operations: row.recoveryOperations,
            }),
          )
        : null,
    handBacks: groupChildHandBacksFromRows(payment.id, row.tasks),
    appealRefunds: organiserCardAppealRefundsFromRows({
      paymentId: payment.id,
      paymentIntentId: settlement.stripePaymentIntentId,
      operations: row.recoveryOperations,
    }),
  });
  if (group === null || group.kind === "refuse") return null;
  // Posted after every edit the booking holds, as the back-post posts now.
  const postedAt = new Date(Math.max(0, ...row.modifications.map((modification) => modification.createdAt.getTime())) + 1);
  const lines = plannedLines([...confirmation.postings, ...group.postings], postedAt, "planned-");
  if (booking.status === "CANCELLED") {
    const kept = group.cancellationKeptCents !== null ? { keptCents: group.cancellationKeptCents } : evidence.snapshotKept;
    if (kept === null) return null;
    const chargeLines: ReversibleChargeLine[] = lines.flatMap(({ line: { id }, posting }) =>
      posting.kind === "GUEST_NIGHT" || posting.kind === "PROMOTION" || posting.kind === "CHANGE_FEE"
        ? [
            {
              id,
              kind: posting.kind,
              sign: posting.sign,
              quantity: posting.quantity,
              unitCents: posting.unitCents,
              bookingGuestId: posting.bookingGuestId ?? null,
              nightStart: posting.nightStart ?? null,
              nightEndExclusive: posting.nightEndExclusive ?? null,
              rateMembershipTypeId: posting.rateMembershipTypeId ?? null,
              ageTier: posting.ageTier ?? null,
              guestNames: [...(posting.guestNames ?? [])],
              narration: posting.narration,
              reversesLineId: posting.reversesLineId ?? null,
            },
          ]
        : [],
    );
    const cancellation = planCancellationChargeLines({ bookingId: booking.id, lodgeId: child.lodgeId, ...kept, chargeLines, adjustmentLines: [] });
    if (cancellation.kind === "none") return null;
    lines.push(...plannedLines(cancellation.postings, postedAt, "planned-cancel-"));
  }
  return lines.length === 0 ? null : lines.map(({ line }) => line);
}
