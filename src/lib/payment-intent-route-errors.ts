// The typed refusals `POST /api/payments/create-payment-intent` throws inside
// its pay transaction, and its "switched to Internet Banking" answer (ALP-1276),
// moved verbatim from that route to keep it under its size ceiling (#5145).
import { NextResponse } from "next/server";

import { judgeAtConfirm, memberConfirmQuestion } from "@/lib/adult-supervision-confirm";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import type { ClubDateFormat } from "@/lib/club-time";
import { OPEN_REVIEW_BLOCKS_PAYMENT_BODY, openReviewPaymentRefusal } from "@/lib/open-review-payment-refusal";
import { EARLIER_PAYMENT_GOING_BACK, PAYMENT_NO_BEDS_BODY, PAYMENT_NO_BEDS_EARLIER_GOING_BACK_BODY, SWITCHED_TO_INTERNET_BANKING_BODY } from "@/lib/payment-recovery-contract";

export class PaymentIntentCapacityError extends Error {
  readonly body: typeof PAYMENT_NO_BEDS_BODY | typeof PAYMENT_NO_BEDS_EARLIER_GOING_BACK_BODY;
  constructor(earlierPaymentGoingBack = false) {
    const body = earlierPaymentGoingBack ? PAYMENT_NO_BEDS_EARLIER_GOING_BACK_BODY : PAYMENT_NO_BEDS_BODY;
    super(body.error);
    this.name = "PaymentIntentCapacityError";
    this.body = body;
  }
}

const NO_LONGER_PAYABLE_MESSAGE = "This booking is no longer payable. Reload the booking and try again.";

/**
 * The booking moved out of the status this request read before the pay
 * transaction could claim it — a concurrent cancel, admin action or a second
 * pay attempt. Nothing was written (the transaction rolls back), so this is a
 * plain conflict, not a failure.
 */
export class PaymentIntentConflictError extends Error {
  constructor() {
    super(NO_LONGER_PAYABLE_MESSAGE);
    this.name = "PaymentIntentConflictError";
  }
}

/** #3864: another tab attached an intent beside the one retired; nothing spent. */
export class CreditElectionIntentConflictError extends Error {}

/**
 * Defence in depth (#2266, ALP-1276): an unpaid booking carrying an unresolved
 * admin review must not become payable here. Booking-create and the edit path
 * park a flagged booking to AWAITING_REVIEW, but an accepted waitlist offer or
 * an edit from before ALP-1276 can leave one unpaid, and the no-adult review
 * rule is a child-safety gate, so the pay door checks it too.
 */
export class PaymentIntentReviewPendingError extends Error {
  /** `body` is what the 409 answers: an open review, or the nights that need one. */
  constructor(readonly body: { error: string; code?: string; previousPaymentRefunding?: true } = OPEN_REVIEW_BLOCKS_PAYMENT_BODY) {
    super(body.error);
    this.name = "PaymentIntentReviewPendingError";
  }
}

/**
 * The review question for a booking this step would confirm (a DRAFT, or one still
 * PENDING), before any credit is spent or card payment made:
 * a review still open (#2266, fail closed on any non-APPROVED state: a DRAFT left by
 * a guest leaving a full lodge can carry one, ALP-1276), or a child's night with no
 * agreed adult that no officer has decided (`INV-HOST-058`). Both say it when an
 * earlier, superseded payment is on its way back to the card (#4300).
 */
export async function refuseUndecidedBooking(
  tx: Parameters<typeof judgeAtConfirm>[0],
  booking: Parameters<typeof judgeAtConfirm>[1],
  format: ClubDateFormat,
  earlierPaymentGoingBack = false,
): Promise<void> {
  if (openReviewBlocksNewPayment(booking)) throw new PaymentIntentReviewPendingError(openReviewPaymentRefusal(null, earlierPaymentGoingBack));
  const gap = await judgeAtConfirm(tx, booking);
  if (!gap) return;
  const question = memberConfirmQuestion(gap, format);
  throw new PaymentIntentReviewPendingError(
    earlierPaymentGoingBack
      ? { ...question, error: `${question.error} ${EARLIER_PAYMENT_GOING_BACK}`, previousPaymentRefunding: true }
      : question,
  );
}

/**
 * #3638: the one refusal for a card payment on a booking being paid by
 * Internet Banking — whether it was already switched when this request began,
 * or switched while its intent was being minted. One body, so the pay page
 * needs one arm for it.
 */
export function switchedToInternetBankingResponse() {
  return NextResponse.json(SWITCHED_TO_INTERNET_BANKING_BODY, { status: 409 });
}

/** The same answer as `PaymentIntentConflictError`, for a refusal found after the pay transaction. */
export function noLongerPayableResponse() {
  return NextResponse.json({ error: NO_LONGER_PAYABLE_MESSAGE }, { status: 409 });
}
