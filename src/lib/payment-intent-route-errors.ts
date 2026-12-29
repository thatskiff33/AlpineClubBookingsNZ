// The typed refusals `POST /api/payments/create-payment-intent` throws inside
// its pay transaction, and its "switched to Internet Banking" answer (ALP-1276),
// moved verbatim from that route to keep it under its size ceiling (#5145).
import { NextResponse } from "next/server";

import { OPEN_REVIEW_BLOCKS_PAYMENT_MESSAGE } from "@/lib/open-review-payment-refusal";
import { SWITCHED_TO_INTERNET_BANKING_BODY } from "@/lib/payment-recovery-contract";

export class PaymentIntentCapacityError extends Error {
  constructor() {
    super("Not enough beds available for your dates. Please choose different dates.");
    this.name = "PaymentIntentCapacityError";
  }
}

/**
 * The booking moved out of the status this request read before the pay
 * transaction could claim it — a concurrent cancel, admin action or a second
 * pay attempt. Nothing was written (the transaction rolls back), so this is a
 * plain conflict, not a failure.
 */
export class PaymentIntentConflictError extends Error {
  constructor() {
    super("This booking is no longer payable. Reload the booking and try again.");
    this.name = "PaymentIntentConflictError";
  }
}

/** #3864: another tab attached an intent beside the one retired; nothing spent. */
export class CreditElectionIntentConflictError extends Error {}

/**
 * Defence in depth (#2266, ALP-1276): an unpaid booking carrying an unresolved
 * admin review must not become payable here. The writers park a flagged booking
 * to AWAITING_REVIEW (booking-create and the modify path alike), so this state
 * should not exist — but the no-adult review rule is a child-safety gate, so
 * the pay door checks it too rather than trusting every writer forever.
 */
export class PaymentIntentReviewPendingError extends Error {
  constructor() {
    super(OPEN_REVIEW_BLOCKS_PAYMENT_MESSAGE);
    this.name = "PaymentIntentReviewPendingError";
  }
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
