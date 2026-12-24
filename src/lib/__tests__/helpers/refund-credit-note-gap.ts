import type { RefundCreditNoteGap } from "@/lib/xero-refund-credit-note-gap";

/**
 * A `readRefundCreditNoteGap` answer for a mocked reader: every figure zero but
 * those given, and what a card note may be raised for worked out as the real
 * reader works it out - the gap less the closes' share and what a voided note
 * holds back (#6010).
 */
export function refundCreditNoteGap(given: Partial<RefundCreditNoteGap>): RefundCreditNoteGap {
  const cardHold = given.cardHold ?? { awaitingOfficerCents: 0, noneNeededCents: 0 };
  const uncoveredCents = given.uncoveredCents ?? 0;
  const paidAnotherWayUncoveredCents = given.paidAnotherWayUncoveredCents ?? 0;
  return {
    cashRefundCents: 0,
    coveredCents: 0,
    resolvedInXeroCents: 0,
    awaitingOfficerCents: cardHold.awaitingOfficerCents,
    noneNeededCents: cardHold.noneNeededCents,
    cardNoteRaisableCents: uncoveredCents - paidAnotherWayUncoveredCents - cardHold.awaitingOfficerCents - cardHold.noneNeededCents,
    unreadableResolvedOperationIds: [],
    lateCaptureExcludedCents: 0,
    neverReceivedExcludedCents: 0,
    ...given,
    uncoveredCents,
    paidAnotherWayUncoveredCents,
    cardGapCents: uncoveredCents - paidAnotherWayUncoveredCents,
    cardHold,
  };
}
