/**
 * What the app says about a card refund Stripe accepted and failed later (`card-refund-failed-later.ts`, `INV-PAY-128`):
 * on the row that owes it again, and in the officers' alert. Pure.
 */
import { DEAD_CARD_REFUNDS_TITLE } from "@/lib/bank-refund-void-follow-up-copy";
import { APP_REFUND_HOLD_REASON, HELD_ROW_NO_BANK_CLOSE_ADVICE, handMadeRefundsToCheckIn, heldOnAppRefund, heldOnRefundsBeyondDebts, heldOnUnexplainedRefund, lastErrorSuggestsStripeMayHaveRefunded, madeOutsideAppSentence, OFFICER_MAY_HAVE_PAID, PAID_ANOTHER_WAY_AFTER_ASKING, REFUNDS_BEYOND_DEBTS_HOLD_REASON, REFUSED_UNTIL_FAILED_REFUND_IS_BACK, refundsToCheckIn, refundsToCheckSentence, STILL_SENT_AFTER_ASKING, STRIPE_MAY_HAVE_REFUNDED_BEFORE, TOLD_TO_PAY_BY_BANK, UNEXPLAINED_REFUND_HOLD_REASON } from "@/lib/card-refund-hold-refunds";
import { HELD_ROW_ALREADY_PAID_ADVICE, HELD_ROW_NOTHING_LEFT_OWED_ADVICE } from "@/lib/card-refund-repair-copy";


/** A decision about one failed-later refund, for the alert after commit. */
export type FailedLaterCardRefundDebt = {
  /**
   * `raised-dead`: a retry that failed too; `raised-backlog`: made before the
   * cutoff; `raised-after-paid-another-way` (#4210): the row that made it was
   * closed "Paid another way"; `raised-debt-may-have-moved` (#5535): one of the
   * debts it could have been sent for has moved to another row; `raised-may-be-paid`
   * (#5535): another refund may have paid the same debt, or the booking's money was
   * worked out while both counted; `raised-officer-answered` (ALP-1203): made by hand, and an
   * officer had recorded which card refund it repaid; `raised-counted-at-close` (ALP-1286, ALP-1347): made by hand, and a
   * card refund was closed without its amount because it counted; `re-planned-dead`: moved on a row whose retries
   * are already spent; `re-planned-may-be-paid` (#5535): that, where another refund
   * now pays the debt; `not-resent`: not the club's refund for this booking -
   * nothing is owed here; `not-resent-answered` (#5535): one an officer said
   * paid no debt here, so a debt it was once matched to is owed on its own;
   * `owed-elsewhere` (#5535): another refund had paid its debt, but had counted
   * on another card refund (`operationId`), which is the one owed now;
   * `owed-where-counted` (#5535): by its amount it had counted on an open row
   * (`operationId`) that did not send it, which owes that again;
   * `owed-on-held-row` (#5535): what it was for still reads as owed on a row the
   * app had stopped for a person (`operationId`), told to wait while it counted;
   * `not-resent-may-be-held` (#5535): `not-resent`, with an open row
   * (`operationId`) held on it, or of that charge and amount, which may be the
   * same money.
   */
  outcome: "raised" | "raised-dead" | "raised-backlog" | "raised-after-paid-another-way" | "raised-debt-may-have-moved" | "raised-may-be-paid" | "raised-officer-answered" | "raised-counted-at-close" | "re-planned" | "re-planned-dead" | "re-planned-may-be-paid" | "not-resent" | "not-resent-answered" | "owed-elsewhere" | "owed-where-counted" | "owed-on-held-row" | "not-resent-may-be-held";
  operationId: string | null;
  bookingId: string;
  paymentIntentId: string | null;
  amountCents: number;
  stripeRefundId: string;
  /** `owed-on-held-row`: the row's other refunds that the same delivery reported failed. */
  otherRefundIds?: string[];
  /** `owed-on-held-row`: the app had stopped that row only to ask (`stoppedOnlyToAsk`), and still sends it, or its payment holds too little to. */
  onlyAsked?: OnlyAsked;
  /** `not-resent-may-be-held`: all that row still owes, which need not be the refund's amount. */
  rowOwesCents?: number;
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
 * #5535: what an officer does with a held row once the money has been paid, by a transfer nobody recorded or otherwise. While the app shows an amount owed on it, no
 * repair closes it: procedure B is only for a row that reads as owing nothing.
 */
const IF_ALREADY_PAID = `${HELD_ROW_ALREADY_PAID_ADVICE} while the app shows an amount owed on it. What follows is only for one the app shows as owing nothing. ${HELD_ROW_NOTHING_LEFT_OWED_ADVICE}`;

/** #5535: the check before paying a card refund that something else may have paid. */
const ADD_UP_BEFORE_PAYING = "Add up what the member has had back, by card and by bank transfer, and what this booking's other card refunds are still to send, and compare it with what they were due back before paying.";

/** ALP-1242: on a row the app stopped only to ask about and no longer sends. A transfer already made can fall short of what the refund that failed leaves owed. */
const PAY_WHAT_IS_SHORT_BY_BANK = `${TOLD_TO_PAY_BY_BANK} ${ADD_UP_BEFORE_PAYING} Pay only what they are still short, then use Paid another way in Stuck States for all of this card refund that was paid by bank. If the row says anything else, do what it says.`;

/** What a row the app stopped only to ask about can still do once a refund has failed. */
export type OnlyAsked = "still-sent" | "payment-short" | "pay-by-bank" | "see-row";
const DO_WHAT_THE_ROW_SAYS =
  "The app stopped it only to ask about the Stripe refunds it names, and its payment now holds less than it. In Stuck States, use Record the Stripe refund if there is one left to record. Then do what this card refund says there before you pay anything.";
const ONLY_ASKED_ADVICE: Record<OnlyAsked, string> = { "still-sent": STILL_SENT_AFTER_ASKING, "payment-short": PAID_ANOTHER_WAY_AFTER_ASKING, "pay-by-bank": PAY_WHAT_IS_SHORT_BY_BANK, "see-row": DO_WHAT_THE_ROW_SAYS };

const AFTER_A_PART_CLOSE = "after a part close the figure can include what that close recorded as no longer owed, so check its record before paying.";

/**
 * #4210 (`INV-PAY-142`; #4361 decision 7): what an officer does with a refund
 * held because a "Paid another way" close came first.
 */
const PAID_ANOTHER_WAY_CHECK = `The bank transfer that close recorded may already have paid this money back, so it is not asked for again automatically. Check whether the member is still owed anything: ${AFTER_A_PART_CLOSE} If they are owed, pay them another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD}. ${IF_ALREADY_PAID}`;

/** #5535: what an officer does with a refund that two card refunds could have sent, one of them now owed on another row. */
const DEBT_MAY_HAVE_MOVED_CHECK = `More than one card refund on this booking could have made it, and what one of them owed was moved to a card refund of its own, so it may be owed there already and is not asked for again automatically. Check this booking's other card refunds and the bank before paying. If the member is still owed it, pay them another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD}. ${IF_ALREADY_PAID}`;

/**
 * #5535: what an officer does with a refund whose debt another refund may have paid already: only the amounts say so, or the
 * booking's money was worked out while both counted.
 */
const DEBT_MAY_BE_PAID_CHECK = `Another refund on this booking may already have paid the member what it was for, or the booking may have been cancelled, changed or refunded while both of them counted, so the app cannot tell what is still owed and it is not asked for again automatically. ${ADD_UP_BEFORE_PAYING} If they are still short, pay them another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD}. ${IF_ALREADY_PAID}`;

/** `INV-PAY-190`: what an officer does with the cents a hand-made refund had paid, once it has failed. */
const REPAID_BY_HAND_CHECK = `An officer had recorded it as repaying a card refund on this booking, so the app left that amount out of what it sends for that one. It is owed again, and the app does not send it. ${ADD_UP_BEFORE_PAYING} If they are still short, pay them another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD}. ${IF_ALREADY_PAID}`;

/**
 * ALP-1286, ALP-1347: what an officer does with the cents a closed card refund was left short of by a hand-made refund that has failed,
 * whether a bank payment closed it or not. They may have paid it since, but no card refund records it, so it is listed until one does.
 */
const COUNTED_AT_CLOSE_STEPS = `A card refund on this booking was closed without that amount, because the app had counted this refund as paying it. The app does not send it. 1. Check whether the member has already had it. 2. If not, pay it by bank transfer. 3. Record it as Paid another way in Stuck States. If a bank transfer already paid it, go to step 3. If a card refund did, do not use Paid another way: tell whoever looks after the site. Never make a new refund in Stripe.`;
/** `amount`: in words where it is stored on the row. Stuck States shows that row's figure and buttons, never these words: officers read them in the email. */
const countedAtCloseMessage = (refundId: string, amount: string) => `Stripe refund ${refundId} failed, so ${amount} did not go back. ${COUNTED_AT_CLOSE_STEPS}`;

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
  if (outcome === "raised-officer-answered") {
    return `Stripe reported refund ${refundId} failed. ${REPAID_BY_HAND_CHECK} (ALP-1203).`;
  }
  if (outcome === "raised-counted-at-close") {
    return `${countedAtCloseMessage(refundId, "the amount owed here")} (ALP-1286).`;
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

const SIZED_ROW_NOT_OFFERED_ADVICE = `If Stuck States does not offer Paid another way on this row, do not pay it yet: ${REFUSED_UNTIL_FAILED_REFUND_IS_BACK}. If that refund cannot go back to the card, tell whoever looks after the site.`;

/**
 * #5535: what a held row says once a refund it was held for has failed too. It starts as every hold does, so Stuck States goes
 * on naming the refunds to check, and keeps the reason of a hold on the app's own refund, which `heldOnAppRefund` reads back.
 * `onlyAsked` (`stoppedOnlyToAsk`): the app still sends it, so nobody is sent to pay it another way, unless its payment holds too little; `pay-by-bank`, and nothing is left to ask, or an officer was told to already; `see-row`, a replaced payment's, which closes by bank only whole. `sizedOnLedger`: a plan-less superseded refund, whose bank close comes back once the failed refund does (`paidAnotherWayRefusal`).
 */
export function heldRowRefundFailedLastError({ toCheck, failed, before, sizedOnLedger, onlyAsked }: { toCheck: readonly string[]; failed: readonly string[]; before: string | null; sizedOnLedger: boolean; onlyAsked?: OnlyAsked }): string {
  const rest = failed.length < toCheck.length ? " Check each of the others in Stripe: one that shows failed there paid nothing either." : "";
  const partClose = before?.includes(AFTER_A_PART_CLOSE) ? ` One of this debt's card refunds was closed "Paid another way": ${AFTER_A_PART_CLOSE}` : "";
  const failure = `${refundsToCheckSentence(toCheck)} Stripe has since reported ${failed.join(" and ")} failed, so no money went back by ${failed.length === 1 ? "it" : "them"}.`;
  if (onlyAsked) return `${failure} ${ONLY_ASKED_ADVICE[onlyAsked]} (#5535).${whyHeldBefore(onlyAsked === "pay-by-bank" ? before!.replaceAll(TOLD_TO_PAY_BY_BANK, "") : before)}`;
  const notOffered = sizedOnLedger ? SIZED_ROW_NOT_OFFERED_ADVICE : HELD_ROW_NO_BANK_CLOSE_ADVICE;
  return `${failure}${rest} This card refund still reads as owed. ${OFFICER_MAY_HAVE_PAID} ${ADD_UP_BEFORE_PAYING}${partClose} If they are still short, pay them another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD}. ${notOffered} ${IF_ALREADY_PAID} (#5535).${whyHeldBefore(before)}`;
}

/** ALP-1242: it still waits for an officer's answer, about the refunds its words said were made by hand: the row can now name refunds of the app's own beside them. */
const whyUnexplained = (before: string | null) =>
  ` Why it was held before: ${UNEXPLAINED_REFUND_HOLD_REASON}${madeOutsideAppSentence(handMadeRefundsToCheckIn(before))}`;

/**
 * What a rewrite keeps of the words before it: the hold on the app's own refund, or on the payment's debts taken together, by which `paidAnotherWayRefusal` tells an
 * officer that nothing sends the row; and that Stripe may have made the refund after all, by which `tryCardAgainRefusal` keeps
 * the card from being tried again. Each is a constant its own reader recognises, so a second rewrite keeps one of each.
 */
const whyHeldBefore = (before: string | null) =>
  `${heldOnAppRefund(before) ? ` Why it was held before: ${APP_REFUND_HOLD_REASON}` : ""}${heldOnRefundsBeyondDebts(before) ? ` Why it was held before: ${REFUNDS_BEYOND_DEBTS_HOLD_REASON}` : ""}${heldOnUnexplainedRefund(before) ? whyUnexplained(before) : ""}${before?.includes(TOLD_TO_PAY_BY_BANK) ? ` ${TOLD_TO_PAY_BY_BANK}` : ""}${lastErrorSuggestsStripeMayHaveRefunded(before) ? ` ${STRIPE_MAY_HAVE_REFUNDED_BEFORE}` : ""}`;

/** #5535: `text` on a row held on refunds whose slice moved and which other refunds (`paidBy`) may now pay: all are named first, as every hold does. Its words send an officer to pay it, so they say one may have. */
export function stillHeldLastError(text: string, before: string | null, paidBy: readonly string[]): string {
  return `${refundsToCheckSentence([...new Set([...refundsToCheckIn(before), ...paidBy])])} ${text} ${OFFICER_MAY_HAVE_PAID}${whyHeldBefore(before)}`;
}

/** What a failed refund the app does not ask for again means in Xero. */
const NO_SECOND_XERO_NOTE =
  "Raise no refund note for it in Xero: the card refund credit note raised while Stripe counted it, if there is one, already records it, and a second note would credit the member twice. If they are no longer owed, the Xero reconciliation report lists that note as refund coverage above the refunded total, for you to correct in Xero.";

/** Where the Xero reconciliation report lists a payment whose refund credit notes come to more than went back (`xero-hardening-report.ts`). */
export const STRIPE_REFUND_OVER_COVERAGE_TITLE = "Stripe refund coverage above the refunded total";

/** #5535: added to the audit line of a failure nothing is sent again for. Two refunds of one debt can each have a note, and only one of them now counts. */
export const FAILED_REFUND_XERO_NOTE_MAY_STAY = `If the credit notes raised in Xero for this booking's card refunds now come to more than was refunded, the Xero reconciliation report lists it under "${STRIPE_REFUND_OVER_COVERAGE_TITLE}", to correct in Xero`;

/** #5535: how to settle a card refund that owes again and may still be one the app is trying. */
const PAY_IF_LISTED = `If that one is listed under "${DEAD_CARD_REFUNDS_TITLE}" in Stuck States, do not pay it while the app is still trying another card refund on this booking, which may send the same money: wait until each of those has finished or is listed there too. Then open its row before you pay. If it offers Paid another way, pay the member another way and close it with that, never with a new refund in the Stripe dashboard. If it does not, do what the row says first. If it is not listed, the app is still trying it: do not pay it as well`;

/** What the officers' alert says of one decision; `rowOwes`: what the row it names still owes, where that is not `amount`. */
export function failedLaterAlertMessage(debt: FailedLaterCardRefundDebt, amount: string, rowOwes = amount): string {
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
    case "raised-officer-answered":
      return `Stripe reported card refund ${debt.stripeRefundId} failed, so ${amount} of what this booking was refunded did not go back. ${REPAID_BY_HAND_CHECK}.`;
    case "raised-counted-at-close":
      return countedAtCloseMessage(debt.stripeRefundId, amount);
    case "not-resent":
      // #4104 review (D2): which refund, and how to settle it - nothing here owes it.
      return `Stripe reported card refund ${debt.stripeRefundId} of ${amount} on this booking failed after accepting it. The app did not make it for this booking (a refund made in the Stripe dashboard, or a group refund), so it is not asked for again and is not listed under Refunds owed. Find it in the Stripe dashboard: if the member is still owed, pay them another way and record it; never make a new refund in the Stripe dashboard. ${NO_SECOND_XERO_NOTE}`;
    case "not-resent-may-be-held":
      return `Stripe reported card refund ${debt.stripeRefundId} of ${amount} on this booking failed after accepting it. The app did not make it for this booking (a refund made in the Stripe dashboard, or a group refund), so it is not asked for again. It may be the same money as another card refund on this booking, which still owes ${rowOwes}, so do not pay for both. ${PAY_IF_LISTED}. Only if ${debt.stripeRefundId} was made for something else the member is still owed, pay them that another way too and record it; never make a new refund in the Stripe dashboard. ${NO_SECOND_XERO_NOTE}`;
    case "not-resent-answered":
      return `Stripe reported card refund ${debt.stripeRefundId} of ${amount} on this booking failed after accepting it. An officer had recorded that it paid none of this booking's card refunds, or had undone its match to one, or it was matched to one that is paid without it, so it is not asked for again. A card refund it was once matched to is owed, or already settled, on its own: settle that one under "${DEAD_CARD_REFUNDS_TITLE}" in Stuck States if it is listed there (if not, the app is still trying it, or it is settled), and do not pay it a second time because of this message. The one exception: if a card refund here was closed as paid back in part, with the club keeping the rest because this refund had paid it, the member is owed that rest now. If so, or if this refund was made for something else the member is still owed, pay them another way and record it; never make a new refund in the Stripe dashboard. ${NO_SECOND_XERO_NOTE}`;
    case "owed-where-counted":
      return `Stripe accepted card refund ${debt.stripeRefundId} and later reported it failed, so no money went back. The app had counted it on a card refund on this booking, which owes ${amount} again. ${PAY_IF_LISTED}.`;
    case "owed-on-held-row": {
      const failed = [debt.stripeRefundId, ...(debt.otherRefundIds ?? [])].join(" and ");
      if (debt.onlyAsked) return `Stripe accepted card refund ${failed} and later reported ${debt.otherRefundIds?.length ? "them" : "it"} failed, so no money went back. Another card refund on this booking, which the app is holding, still owes ${amount}. ${ONLY_ASKED_ADVICE[debt.onlyAsked]}`;
      return `Stripe accepted card refund ${failed} and later reported ${["it", "both"][debt.otherRefundIds?.length ?? 0] ?? "all of them"} failed, so no money went back. Another card refund on this booking, which the app has stopped trying, still reads as owing ${amount}: in Stuck States it says to check ${failed}. If you were told to leave it there while ${failed} counted, that no longer holds. ${ADD_UP_BEFORE_PAYING} If they are still short, this is how to settle it. ${PAY_IF_LISTED}. ${IF_ALREADY_PAID}.`;
    }
    case "owed-elsewhere":
      return `Stripe accepted card refund ${debt.stripeRefundId} and later reported it failed. Another Stripe refund had already paid the card refund it was recorded against, so nothing is owed on that one. The app had counted that other refund on a different card refund on this booking, which is still owed ${amount}. ${PAY_IF_LISTED}.`;
  }
}
