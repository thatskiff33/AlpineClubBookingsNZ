import "server-only";

import { SchoolHasNoCreditAccountError } from "@/lib/member-credit";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { RefundAllocationRacedError } from "@/lib/payment-transactions";
import { CARD_SHORTFALL_NOTHING_TO_ALLOCATE_MESSAGE, CARD_SHORTFALL_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE } from "@/lib/cancel-card-refund-shortfall-settle";
import { readCardPlanHeldBack } from "@/lib/card-plan-held-back";
import {
  needsOperatorXeroRetry,
  XeroAppliedCreditOperationBusyError,
} from "@/lib/xero-applied-credit-operation-serialization";

/** #4872: a hand-back refused only because a replaced card payment's own refund still owns part of the payment.
 * #5171 review: the edit review's card refund names the same cause with this sentence (`INV-SSOT`). */
export const SUPERSEDED_HOLD_BACK_REFUSAL_MESSAGE =
  "Part of this payment is still being refunded on a card payment that was replaced. Try again once that refund has completed.";

/**
 * ALP-1056: an edit review's account credit refused because an open card refund row owes the cash it would take.
 * Never a wait: when that refund sends, its cents move from held back to refunded, so the room left is the same
 * (as `reserveBookingModificationCardRefund` says), and settling it another way on Stuck States counts the same.
 */
export const REVIEW_CREDIT_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE =
  "That is more account credit than this payment has left once its other open card refund is paid back to the card. Lower the credit to what is left and complete this task again.";

/** ALP-1061: what each hand-back refused for an open card refund row's cash is told first. */
const HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND =
  "That is more than this payment has left once its other open card refund is paid back to the card, so recording it would count the same money as refunded twice. Waiting will not change that.";

/** The way out for a task whose amount is fixed: one sentence, shared (`INV-SSOT`). */
const TAKE_IT_TO_THE_TREASURER =
  "Take this task and that card refund to the treasurer: the booking's figures need correcting before this task can be closed.";

/**
 * ALP-1061 (`INV-PAY-150`): a hand-back marked paid back, refused because an open card refund row owes the cash it
 * would record. As with the credit above, the refund sending leaves the room the same, so it is never a wait; each
 * names the way out its task has (review F2, F3). An edit review lowers its amount, as the credit above does. A
 * hand-back whose Dismiss offers "raised in error" is dismissed so if that card refund already pays the money back.
 * A late capture's hand-back (#2700), whose Dismiss asks no reason, is dismissed if that card refund already pays it
 * (#5997 review F1). Any other (an edit's refund once its booking is cancelled, a group organiser's) goes to the
 * treasurer: its amount is fixed and its Dismiss refused or offers no such reason.
 */
export const HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGES = {
  "lower-the-amount":
    "That is more than this payment has left once its other open card refund is paid back to the card. Lower the amount to what is left and complete this task again.",
  "dismiss-as-raised-in-error":
    `${HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND} If that card refund already pays the member this money, dismiss this task as raised in error; if not, check both with the treasurer.`,
  dismiss:
    `${HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND} If that card refund already pays the member this money, dismiss this task; if not, check both with the treasurer.`,
  treasurer:
    `${HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND} ${TAKE_IT_TO_THE_TREASURER}`,
  /** ALP-1063: a cancelled imported booking's refund given as account credit (`giveImportedRefundAsCredit`), its amount fixed. */
  "imported-credit":
    "That is more than this payment has left once its other open card refund is paid back to the card, so giving it as account credit would count the same money as refunded twice. Waiting will not change that. " + TAKE_IT_TO_THE_TREASURER,
} as const;

/** ALP-1061 review (F2, F3): which way out a hand-back's refusal for owed card cash names. */
type HandBackOwedCardCashWayOut = keyof typeof HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGES;

/** The allocation's refusal for want of headroom (`RefundAllocationExceedsCapturedError`), matched by its words so a caller's mocked module needs no new export (#3924 round 4). */
const isAllocationShortOfHeadroom = (error: unknown) => error instanceof Error && error.message === "Refund amount exceeds captured payments";

/**
 * A settlement write's refusal, as the operator should read it - or the error
 * itself where it is not one. Shared by the writes before the re-price and the
 * account-credit write after it, so the two cannot answer the same refusal
 * differently.
 */
export function settlementWriteRefusal(
  error: unknown,
  route?: { kind: string; cardShortfall?: { nothingToAllocateMessage?: string } } | null,
  /** #4872: the live superseded-capture hold-back the allocation left alone; 0 when none. */
  supersededHeldBackCents = 0,
  /** ALP-1033, ALP-1061: what the allocation left alone for open card refund rows; 0 when none. */
  owedCardCashHeldCents = 0,
  /** ALP-1061 review (F2, F3): the way out a hand-back's refusal for that cash names. */
  handBackWayOut: HandBackOwedCardCashWayOut = "treasurer",
): unknown {
  // #3030: the settlement cap is now OPERATOR-REACHABLE. Before this the amount
  // always came from cancellation or capture policy and could not exceed what
  // was captured; now an admin types it. The cap itself is not weakened by a
  // byte here - the allocation still refuses and the transaction still rolls
  // back - but a correct refusal must not be reported as a server fault: an
  // untyped Error falls past the route's `instanceof ManualBookingPaymentError`
  // check, so the operator was told "Could not close the refund task" and
  // monitoring recorded a 500 for working code. This says what is wrong and
  // what to do about it.
  if (isAllocationShortOfHeadroom(error)) {
    // #4097 (`INV-PAY-129`): a card refund shortfall the ledger holds nothing for is dismissed, not repriced.
    // #4154 (`INV-PAY-135`): a capacity race's names its own way out.
    // ALP-1033: short while another open card refund still owes the cash, it waits on that refund; dismissing comes after.
    if (route?.cardShortfall && owedCardCashHeldCents > 0) return new ManualBookingPaymentError(CARD_SHORTFALL_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE, 409);
    if (route?.cardShortfall) return new ManualBookingPaymentError(route.cardShortfall.nothingToAllocateMessage ?? CARD_SHORTFALL_NOTHING_TO_ALLOCATE_MESSAGE, 400);
    // #4872 (`INV-PAY-150`): the money was captured, but a replaced card payment's own refund still owns part of it.
    if (supersededHeldBackCents > 0) {
      return new ManualBookingPaymentError(SUPERSEDED_HOLD_BACK_REFUSAL_MESSAGE, 409);
    }
    // ALP-1056 (`INV-PAY-150`): an edit review's account credit is allocated past what open card refund rows owe.
    if (route?.kind === "account-credit" && owedCardCashHeldCents > 0) return new ManualBookingPaymentError(REVIEW_CREDIT_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE, 409);
    if (route?.kind === "local-allocation" && owedCardCashHeldCents > 0) return new ManualBookingPaymentError(HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGES[handBackWayOut], 409); // ALP-1061: past what open card refund rows owe
    return new ManualBookingPaymentError("That is more than was ever captured on this payment — check the amount against the booking's payment history.", 400);
  }
  // #3032: a lock-free writer on the same payment (the charge.refunded sync; a
  // legacy kind's completion takes no key at all) can still move the ledger
  // under this completion - an edit review's `lock(1)` (#3582) excludes only
  // edits and settles. The compare-and-set inside `applyLocalRefundAllocation`
  // retries against the fresh total (#3640) and refuses loudly only when that
  // writer used the headroom this completion needed; the transaction rolls
  // back, so the task is still OPEN and its money is still owed when the
  // operator retries.
  if (error instanceof RefundAllocationRacedError) {
    return new ManualBookingPaymentError("This booking's payment changed while you were closing the task — refresh and try again.", 409);
  }
  // #3369: the same masking again. A school's reduction settled as account
  // credit is a CORRECT refusal that reported a 500, on the screen that had just
  // offered the choice; its message has to arrive.
  if (error instanceof SchoolHasNoCreditAccountError) {
    return new ManualBookingPaymentError(error.message, error.status);
  }
  // #3791: a give-back of applied credit waits for a Xero deallocation on the
  // payment, as the clamp does; the task stays OPEN. One that FAILED waits for a
  // person, so the officer is told who has to act rather than to wait.
  if (error instanceof XeroAppliedCreditOperationBusyError) {
    return new ManualBookingPaymentError(
      needsOperatorXeroRetry(error)
        ? "This booking's account credit is held by a Xero update that failed. An operator has to retry that Xero operation (Xero sync failures) before this review can be completed."
        : "This booking's account credit is still being updated in Xero — try again in a few minutes.",
      409,
    );
  }
  return error;
}

/**
 * ALP-1056: an edit review's account-credit write's refusal (`writeEditReviewAccountCredit`), naming the cash its
 * allocation left alone. Short of headroom against a payment, it reads the card plan's hold-back here, in the caller's
 * transaction: the allocation threw in JavaScript, so the transaction is still live and still holds `lock(1)`, the
 * booking row, the owner's credit key and the Payment row the writer took, and this reads what the allocation read.
 * Read here rather than carried out of `createBookingModificationCredit`, which every edit door shares and whose own
 * sizing never reaches this refusal. Any other error is `settlementWriteRefusal`'s, with no read.
 */
export async function accountCreditWriteRefusal(
  tx: Parameters<typeof readCardPlanHeldBack>[0],
  error: unknown,
  paymentId: string | null,
): Promise<unknown> {
  if (!paymentId || !isAllocationShortOfHeadroom(error)) return settlementWriteRefusal(error);
  const heldBack = await readCardPlanHeldBack(tx, paymentId);
  return settlementWriteRefusal(error, { kind: "account-credit" }, heldBack.superseded.totalCents, heldBack.owedHeldCents);
}
