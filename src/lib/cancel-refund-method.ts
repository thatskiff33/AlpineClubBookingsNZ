/**
 * The refund method a cancellation is forced to, whatever the member chose —
 * the ONE home for that decision (#3643 follow-up, from #1491's review).
 *
 * A captured internet banking payment has no card charge to reverse, so a
 * member's cancellation refund of one is always held as account credit, and an
 * organisation's is paid back by hand (ALP-1161). The cancel path
 * applies this before it tiers the refund; the cancel preview returns it so
 * the dialog offers only what will happen. Pure, so both can import it. Both
 * read it through `cancelRefundDisposition` below (#3949 review rounds 3-4).
 */
import { PaymentSource } from "@prisma/client";

/** ALP-1161: the `organisation_*` methods are for a booking an organisation owns, which has no member credit to hold. */
export type ForcedCancelRefundMethod = "credit" | "organiser_card" | "organiser_by_hand" | "organisation_card" | "organisation_by_hand" | null;

/**
 * A cancellation's refund methods: to the card, or held as account credit. The ONE list (#5964, `INV-SSOT`): the
 * type below and the cancel request schema (`booking-cancel-schema.ts`) both come from it, so they cannot disagree.
 */
export const CANCEL_REFUND_METHODS = ["card", "credit"] as const;

/** A cancellation's refund method: to the card, or held as account credit. */
export type CancelRefundMethod = (typeof CANCEL_REFUND_METHODS)[number];

/**
 * #3653: `paidByOrganiserCard` is the joiner's booking the group organiser paid
 * for by card (`group-organiser-paid.ts`). Its refund goes back to the
 * ORGANISER's card, so there is no account-credit choice to offer the joiner.
 */
export function forcedCancelRefundMethod(
  paymentSource: string | null | undefined,
  paidByOrganiserCard = false,
  /**
   * #3949 (owner decision, 22 Oct 2026; `INV-PAY-137`): `paidByOrganiserInternetBanking`. Its refund goes back to
   * the ORGANISER by bank transfer, as a hand-back task, never as the joiner's account credit.
   */
  paidByOrganiserInternetBanking = false,
): ForcedCancelRefundMethod {
  if (paidByOrganiserCard) return "organiser_card";
  if (paidByOrganiserInternetBanking) return "organiser_by_hand";
  return paymentSource === PaymentSource.INTERNET_BANKING ? "credit" : null;
}

/**
 * #3949 (review round 3): the method a paid cancel tiers its refund at and whether it is paid back by hand - the
 * ONE home for the cancel (`cancelBooking`) and its preview's card-shortfall question
 * (`cancelPreviewCardShortfall`), so the two cannot size a different branch.
 *
 * A refund to the organiser is tiered on the card tiers, whichever way they paid; one the organiser paid by
 * Internet Banking is paid back by hand (owner decision, 22 Oct 2026). A hand-settled payment of the member's own
 * is paid back by hand on the method they chose; an Internet Banking one of their own is held as account credit.
 *
 * #4911 (`INV-PAY-154`): a capture the cardholder is disputing, or has won back, is handed to the treasurer too
 * (`disputed`, from `disputedCaptureCents` under the cancel's locks): no card refund and no account credit, since
 * either could pay back money the bank already returned. It is tiered on the credit tier, as a hand-settled payment's
 * hand-back is, so no card refund is planned for it. A joiner's refund to the organiser's card is the exception:
 * it is a recovery row, which the refund chokepoint stops for the treasurer (`unretryableRecoveryCause`).
 *
 * ALP-1161 (`INV-PAY-044`): an organisation owns no member account, so nothing is ever held as its credit (#3369),
 * whatever was asked for. Its bank transfer - and a payment marked paid by hand, which is always recorded as one -
 * goes back to it by hand, on the credit tier the preview shows for a hand-back. Its card payment goes back to that
 * card on the card tier; a disputed one goes to the treasurer as a member's does.
 */
export function cancelRefundDisposition(params: {
  /** The member who owns the booking (`bookingOwner(booking).memberId`), or null when an organisation does. */
  ownerMemberId: string | null;
  paymentSource: string | null | undefined;
  /** The joiner's booking the organiser paid for by card, with a cancel basis (`organiserChildCancelBasis`). */
  organiserCard: boolean;
  /** The joiner's booking the organiser paid for by Internet Banking (`paidByOrganiserInternetBanking`), not by card. */
  organiserByBank: boolean;
  manuallyMarkedPaid: boolean;
  /** #4911: an OPEN or LOST dispute holds this payment's captures (`disputedCaptureCents` above zero). */
  disputed: boolean;
  /** The method the member chose, where nothing forces one. */
  requested: CancelRefundMethod;
}): { forced: ForcedCancelRefundMethod; refundMethod: CancelRefundMethod; manualDisposition: boolean } {
  const organiserByBank = !params.organiserCard && params.organiserByBank;
  if (!params.ownerMemberId && !params.organiserCard && !organiserByBank) {
    if (params.manuallyMarkedPaid || params.paymentSource === PaymentSource.INTERNET_BANKING) {
      return { forced: "organisation_by_hand", refundMethod: "credit", manualDisposition: true };
    }
    return { forced: "organisation_card", refundMethod: params.disputed ? "credit" : "card", manualDisposition: params.disputed };
  }
  const forced = forcedCancelRefundMethod(params.paymentSource, params.organiserCard, organiserByBank);
  // #4911: a disputed refund is tiered as every hand-back of the member's own money is, on the credit tier.
  const refundMethod = forced === "credit" ? "credit" : forced === null ? (params.disputed ? "credit" : params.requested) : "card";
  return {
    forced,
    refundMethod,
    manualDisposition: !params.organiserCard && (params.manuallyMarkedPaid || organiserByBank || params.disputed),
  };
}
