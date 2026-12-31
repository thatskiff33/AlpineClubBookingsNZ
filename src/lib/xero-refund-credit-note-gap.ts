import type { Prisma } from "@prisma/client";

import { readPaidAnotherWayUncoveredCents } from "@/lib/card-refund-paid-another-way-cash";
import { cardRefundGapCents, heldShareCents, readCardRefundVoidHold, type CardRefundVoidShares } from "@/lib/card-refund-void-hold";
import { prisma } from "@/lib/prisma";
import { refundNoteUncoveredCents, resolveRefundNoteEligibleCash, type RefundNoteEligibleCash } from "@/lib/refund-note-eligible-cash";
import { readResolvedRefundCreditNoteCoverage, sumRefundCreditNoteCoverageCents } from "@/lib/xero-resolved-in-xero-fences";

export interface RefundCreditNoteGap {
  cashRefundCents: number;
  coveredCents: number;
  resolvedInXeroCents: number;
  uncoveredCents: number;
  /** The part of `uncoveredCents` only a "Paid another way" close's own note may answer. */
  paidAnotherWayUncoveredCents: number;
  /** The rest of `uncoveredCents`: card refund money no note covers, held or not. */
  cardGapCents: number;
  /** #6010: the part of `uncoveredCents` waiting on an officer's answer about a voided note, a close's included. */
  awaitingOfficerCents: number;
  /** #6010: the part of `uncoveredCents` an officer said needs no note, a close's included. */
  noneNeededCents: number;
  /** What a card note may be raised for: the card gap less what a voided note holds back. */
  cardNoteRaisableCents: number;
  /** #6010: what is held out of the card gap alone, the closes' shares left out. */
  cardHold: CardRefundVoidShares;
  /**
   * #4328 review: hand-resolved refund-note rows whose amount cannot be read,
   * so `coveredCents` leaves them out. A caller that judges coverage must
   * refuse on any (`sumRefundCreditNoteCoverageCents`' contract).
   */
  unreadableResolvedOperationIds: string[];
  /** #4328: the refunded cents of late captures Xero never received, which no note may answer (`INV-PAY-110`). */
  lateCaptureExcludedCents: number;
  /** #4322: the refunded cents of captures the booking's invoice never received, which no note may answer either (`INV-PAY-110`). */
  neverReceivedExcludedCents: number;
}

/**
 * How much of a Stripe payment's CASH refund no refund credit note covers
 * (#2902 cash evidence, #3635 round 4). Covered is the active refund-note links
 * PLUS the recorded amounts of notes an officer raised by hand in Xero and
 * resolved (`INV-INT-025`), so a hand-made note is not asked for twice and a
 * later refund beyond it still shows. One home for the self-heal list and the
 * booking page. A resolved note whose amount cannot be read covers nothing
 * here, so the gap stays visible and the enqueue refuses it loudly.
 * `refundNoteGapStanding` is the only standing reading of this gap, for the
 * booking page and the list: all zeros (an account-credit-only cancellation)
 * owes none. The self-heal and the repair tool size their card ask from
 * `cardNoteRaisableCents` alone.
 *
 * A payment with no note-eligible cash measures no cash, no coverage and no
 * gap, so the list and the self-heal leave it out (#2902). It still reports
 * the amount an officer resolved by hand that can be read
 * (`resolvedInXeroCents`), which the booking page says as done with no note
 * owed (`INV-INT-025`: done is not absent). A resolved row whose amount cannot
 * be read is named in `unreadableResolvedOperationIds` and adds nothing to
 * that amount, so the page shows nothing for it; the hardening report
 * (`xero-hardening-report.ts`) is where it shows.
 *
 * #3924 round 8 (`INV-PAY-122`): it also says how much of that gap is the bank
 * cash of "Paid another way" closes their own notes do not yet cover
 * (`paidAnotherWayUncoveredCents`, by the same coverage). A caller that sizes a
 * CARD note takes it off; only each close's own note answers it.
 *
 * #6010 (`INV-ADDPAY-069`): and how much of it a voided note holds back
 * (`readCardRefundVoidHold`, read after coverage): waiting on an officer's
 * answer, or answered "none needed". `cardNoteRaisableCents` is the card gap
 * less both, so nobody sizes a card note from the gap by hand.
 */
export async function readRefundCreditNoteGap(
  payment: { id: string; bookingId: string; refundedAmountCents: number },
  db: Prisma.TransactionClient = prisma,
): Promise<RefundCreditNoteGap> {
  return (await readRefundCreditNoteGapWithEvidence(payment, db)).gap;
}

export async function readRefundCreditNoteGapWithEvidence(
  payment: { id: string; bookingId: string; refundedAmountCents: number },
  db: Prisma.TransactionClient = prisma,
) {
  const eligible = await resolveRefundNoteEligibleCash(payment, db);
  return { eligible, gap: await gapForEligibleCash(payment, eligible, db) };
}

async function gapForEligibleCash(payment: { id: string }, eligible: RefundNoteEligibleCash, db: Prisma.TransactionClient): Promise<RefundCreditNoteGap> {
  // #2902: cash evidence first — an account-credit-only cancellation resolves
  // to zero cash and is excluded before any coverage is summed, so no gap is
  // ever measured for it. #3635 round-3 R1: the cash a note may answer, so a
  // refund of a late capture Xero never received is not a gap - the self-heal
  // must not raise it a day later.
  const { eligibleCashCents, lateCaptureExcludedCents, neverReceivedExcludedCents } = eligible;
  // Read either way: what an officer resolved by hand is reported even where
  // no note is owed (`INV-INT-025`).
  const resolved = await readResolvedRefundCreditNoteCoverage(payment.id, db);
  if (eligibleCashCents <= 0) {
    return {
      cashRefundCents: 0,
      coveredCents: 0,
      resolvedInXeroCents: resolved.coveredCents,
      uncoveredCents: 0,
      paidAnotherWayUncoveredCents: 0,
      cardGapCents: 0,
      awaitingOfficerCents: 0,
      noneNeededCents: 0,
      cardNoteRaisableCents: 0,
      cardHold: { awaitingOfficerCents: 0, noneNeededCents: 0 },
      unreadableResolvedOperationIds: resolved.unreadableOperationIds,
      lateCaptureExcludedCents,
      neverReceivedExcludedCents,
    };
  }
  const coveredCents = await sumRefundCreditNoteCoverageCents(payment.id, resolved, db);
  const uncoveredCents = refundNoteUncoveredCents(eligibleCashCents, coveredCents);
  const paidAnotherWayUncoveredCents =
    uncoveredCents > 0 ? Math.min(uncoveredCents, await readPaidAnotherWayUncoveredCents(db, payment.id)) : 0;
  const cardGapCents = cardRefundGapCents(uncoveredCents, paidAnotherWayUncoveredCents);
  const hold = uncoveredCents > 0 ? await readCardRefundVoidHold(db, payment.id, cardGapCents) : null;
  const cardHold = hold?.card ?? { awaitingOfficerCents: 0, noneNeededCents: 0 };
  // The closes' shares stay within the closes' part of the gap, as that part does.
  const closesAwaitingCents = Math.min(paidAnotherWayUncoveredCents, hold?.closes.awaitingOfficerCents ?? 0);
  const closesNoneNeededCents = Math.min(paidAnotherWayUncoveredCents - closesAwaitingCents, hold?.closes.noneNeededCents ?? 0);
  return {
    cashRefundCents: eligibleCashCents,
    coveredCents,
    resolvedInXeroCents: resolved.coveredCents,
    uncoveredCents,
    paidAnotherWayUncoveredCents,
    cardGapCents,
    awaitingOfficerCents: cardHold.awaitingOfficerCents + closesAwaitingCents,
    noneNeededCents: cardHold.noneNeededCents + closesNoneNeededCents,
    cardNoteRaisableCents: cardGapCents - (hold ? heldShareCents(hold.card) : 0),
    cardHold,
    unreadableResolvedOperationIds: resolved.unreadableOperationIds,
    lateCaptureExcludedCents,
    neverReceivedExcludedCents,
  };
}
