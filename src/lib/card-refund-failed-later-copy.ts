/**
 * What the app says about a card refund Stripe accepted and failed later (`card-refund-failed-later.ts`, `INV-PAY-128`):
 * on the row that owes it again, and in the officers' alert. Pure.
 */
import { DEAD_CARD_REFUNDS_TITLE } from "@/lib/bank-refund-void-follow-up-copy";
import { HELD_ROW_NOTHING_LEFT_OWED_ADVICE } from "@/lib/card-refund-repair-copy";

/** A decision about one failed-later refund, for the alert after commit. */
export type FailedLaterCardRefundDebt = {
  /**
   * `raised-dead`: a retry that failed too; `raised-backlog`: made before the
   * cutoff; `raised-after-paid-another-way` (#4210): the row that made it was
   * closed "Paid another way"; `raised-debt-may-have-moved` (#5535): one of the
   * debts it could have been sent for has moved to another row; `raised-may-be-paid`
   * (#5535): another refund may have paid the same debt, or the booking's money was
   * worked out while both counted; `re-planned-dead`: moved on a row whose retries
   * are already spent; `re-planned-may-be-paid` (#5535): that, where another refund
   * now pays the debt; `not-resent`: not the club's refund for this booking -
   * nothing is owed here; `not-resent-answered` (#5535): one an officer said
   * paid no debt here, so a debt it was once matched to is owed on its own;
   * `owed-elsewhere` (#5535): another refund had paid its debt, but had counted
   * on another card refund (`operationId`), which is the one owed now;
   * `owed-where-counted` (#5535): by its amount it had counted on an open row
   * (`operationId`) that did not send it, which owes that again.
   */
  outcome: "raised" | "raised-dead" | "raised-backlog" | "raised-after-paid-another-way" | "raised-debt-may-have-moved" | "raised-may-be-paid" | "re-planned" | "re-planned-dead" | "re-planned-may-be-paid" | "not-resent" | "not-resent-answered" | "owed-elsewhere" | "owed-where-counted";
  operationId: string | null;
  bookingId: string;
  paymentIntentId: string | null;
  amountCents: number;
  stripeRefundId: string;
};

/** Where the treasurer closes a row the app will not ask Stripe for again (#4104 review, D1). */
const CLOSE_IT_WHERE = `close it under "${DEAD_CARD_REFUNDS_TITLE}" in Stuck States`;

/**
 * #4368 (#4361 decision 7): how a refund the app will not ask Stripe for again
 * is settled - never a new Stripe dashboard refund, which on a booking paid by
 * bank transfer is credited in Xero twice (#4327).
 */
export const SETTLE_NOT_IN_DASHBOARD = 'settle it with "Paid another way", never with a new refund in the Stripe dashboard';

/**
 * #4210 (`INV-PAY-142`; #4361 decision 7): what an officer does with a refund
 * held because a "Paid another way" close came first.
 */
const PAID_ANOTHER_WAY_CHECK = `The bank transfer that close recorded may already have paid this money back, so it is not asked for again automatically. Check whether the member is still owed anything: after a part close the figure can include what that close recorded as no longer owed, so check its record before paying. If they are owed, pay them another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD}. ${HELD_ROW_NOTHING_LEFT_OWED_ADVICE}`;

/** #5535: what an officer does with a refund that two card refunds could have sent, one of them now owed on another row. */
const DEBT_MAY_HAVE_MOVED_CHECK = `More than one card refund on this booking could have made it, and what one of them owed was moved to a card refund of its own, so it may be owed there already and is not asked for again automatically. Check this booking's other card refunds and the bank before paying. If the member is still owed it, pay them another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD}. ${HELD_ROW_NOTHING_LEFT_OWED_ADVICE}`;

/**
 * #5535: what an officer does with a refund whose debt another refund may have paid already: only the amounts say so, or the
 * booking's money was worked out while both counted.
 */
const DEBT_MAY_BE_PAID_CHECK = `Another refund on this booking may already have paid the member what it was for, or the booking may have been cancelled, changed or refunded while both of them counted, so the app cannot tell what is still owed and it is not asked for again automatically. Add up what the member has had back, by card and by bank transfer, and what this booking's other card refunds are still to send, and compare it with what they were due back before paying. If they are still short, pay them another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD}. ${HELD_ROW_NOTHING_LEFT_OWED_ADVICE}`;

/** What the row says, for a person reading it; nothing parses it. */
export function failedLaterLastError(refundId: string, outcome: FailedLaterCardRefundDebt["outcome"]): string {
  if (outcome === "raised-dead") {
    return `Stripe accepted retried refund ${refundId} and later reported it failed too. Not asked for again automatically: pay the member another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD} (#4104).`;
  }
  if (outcome === "raised-backlog") {
    return `Stripe reported refund ${refundId} failed; it was made before this release could notice that, so it is not asked for again automatically. Check whether the member was paid back, then ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD} (#4104).`;
  }
  if (outcome === "raised-after-paid-another-way") {
    return `Stripe reported refund ${refundId} failed after the card refund that made it, or one raised for the same debt, was closed "Paid another way". ${PAID_ANOTHER_WAY_CHECK} (#4210).`;
  }
  if (outcome === "raised-debt-may-have-moved") {
    return `Stripe reported refund ${refundId} failed. ${DEBT_MAY_HAVE_MOVED_CHECK} (#5535).`;
  }
  if (outcome === "raised-may-be-paid" || outcome === "re-planned-may-be-paid") {
    return `Stripe reported refund ${refundId} failed. ${DEBT_MAY_BE_PAID_CHECK} (#5535).`;
  }
  // #4104 review (D7): a row whose retries are already spent is never claimed again.
  if (outcome === "re-planned-dead") {
    return `Stripe accepted refund ${refundId} and later reported it failed, so no money went back. It is still owed, and this refund's retries are already spent, so it is not asked for again automatically: pay the member another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD} (#4104).`;
  }
  return `Stripe accepted refund ${refundId} and later reported it failed, so no money went back. It is owed again and is asked for again as a new request (#4104).`;
}

/** #5535: what the row says when another refund had already paid the debt the failed one was recorded against. */
export function failedLaterPaidByAnother(refundId: string, paidBy: string): string {
  return `Stripe reported refund ${refundId} failed after accepting it. Refund ${paidBy} had already paid this card refund, so nothing is owed here: close it with Nothing left owed (#5535).`;
}

/** #5535: what the row says when another refund still pays its debt and the app, with tries left, looks for that one before it sends. */
export function failedLaterCheckedBeforeSending(refundId: string, paidBy: string): string {
  return `Stripe reported refund ${refundId} failed after accepting it. Refund ${paidBy} on this booking appears to have paid this card refund, and the app checks for that before it asks Stripe for any money (#5535).`;
}

/** What a failed refund the app does not ask for again means in Xero. */
const NO_SECOND_XERO_NOTE =
  "Raise no refund note for it in Xero: the card refund credit note raised while Stripe counted it, if there is one, already records it, and a second note would credit the member twice. If they are no longer owed, the Xero reconciliation report lists that note as refund coverage above the refunded total, for you to correct in Xero.";

/** #5535: how to settle a card refund that owes again and may still be one the app is trying. */
const PAY_IF_LISTED = `If that one is listed under "${DEAD_CARD_REFUNDS_TITLE}" in Stuck States, do not pay it while the app is still trying another card refund on this booking, which may send the same money: wait until each of those has finished or is listed there too. Then open its row before you pay. If it offers Paid another way, pay the member another way and close it with that, never with a new refund in the Stripe dashboard. If it does not, do what the row says first. If it is not listed, the app is still trying it: do not pay it as well`;

/** What the officers' alert says of one decision. */
export function failedLaterAlertMessage(debt: FailedLaterCardRefundDebt, amount: string): string {
  switch (debt.outcome) {
    case "raised":
    case "re-planned":
      return `Stripe accepted a card refund of ${amount} and later reported it failed, so no money went back. It is owed again and will be asked for again automatically.`;
    case "re-planned-dead":
      return `Stripe accepted a card refund of ${amount} and later reported it failed, so no money went back. It is still owed, and its retries are already spent: pay the member another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD}.`;
    case "raised-dead":
      return `Stripe accepted a retried card refund of ${amount} and later reported it failed too, so no money went back. It is still owed and will not be asked for again automatically: pay the member another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD}.`;
    case "raised-backlog":
      return `Stripe reported a card refund of ${amount} failed. It was made before this release could notice such failures, so it is not asked for again automatically: check whether the member has already been paid back, and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD}.`;
    case "raised-after-paid-another-way":
      return `Stripe reported a card refund of ${amount} failed after the card refund that made it, or one raised for the same debt, was closed "Paid another way". ${PAID_ANOTHER_WAY_CHECK}.`;
    case "raised-debt-may-have-moved":
      return `Stripe reported a card refund of ${amount} failed. ${DEBT_MAY_HAVE_MOVED_CHECK}.`;
    case "raised-may-be-paid":
    case "re-planned-may-be-paid":
      return `Stripe reported a card refund of ${amount} failed. ${DEBT_MAY_BE_PAID_CHECK}.`;
    case "not-resent":
      // #4104 review (D2): which refund, and how to settle it - nothing here owes it.
      return `Stripe reported card refund ${debt.stripeRefundId} of ${amount} on this booking failed after accepting it. The app did not make it for this booking (a refund made in the Stripe dashboard, or a group refund), so it is not asked for again and is not listed under Refunds owed. Find it in the Stripe dashboard: if the member is still owed, pay them another way and record it; never make a new refund in the Stripe dashboard. ${NO_SECOND_XERO_NOTE}`;
    case "not-resent-answered":
      return `Stripe reported card refund ${debt.stripeRefundId} of ${amount} on this booking failed after accepting it. An officer had recorded that it paid none of this booking's card refunds, or undone its match to one, so it is not asked for again. A card refund it was once matched to is owed, or already settled, on its own: settle that one under "${DEAD_CARD_REFUNDS_TITLE}" in Stuck States if it is listed there (if not, the app is still trying it, or it is settled), and do not pay it a second time because of this message. If this refund was made for something else the member is still owed, pay them another way and record it; never make a new refund in the Stripe dashboard. ${NO_SECOND_XERO_NOTE}`;
    case "owed-where-counted":
      return `Stripe accepted card refund ${debt.stripeRefundId} and later reported it failed, so no money went back. The app had counted it on a card refund on this booking, which owes ${amount} again. ${PAY_IF_LISTED}.`;
    case "owed-elsewhere":
      return `Stripe accepted card refund ${debt.stripeRefundId} and later reported it failed. Another Stripe refund had already paid the card refund it was recorded against, so nothing is owed on that one. The app had counted that other refund on a different card refund on this booking, which is still owed ${amount}. ${PAY_IF_LISTED}.`;
  }
}
