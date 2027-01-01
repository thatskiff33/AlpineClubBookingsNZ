/**
 * ALP-1376: what goes back when a booking is cancelled because the lodge was
 * full when its payment arrived, and the words both notices say it in: the
 * member's `booking-lodge-full-cancelled` and the officers'
 * `admin-lodge-full-booking-cancelled`. A leaf, so the email registry's preview
 * can use the senders' own wording without loading a template (`INV-SSOT-001`).
 *
 * The rule: a card refund is never called made. It is "on its way" while
 * Stripe has it or the retry job still owes it
 * (`lodge-full-cancellation-notices.ts` reads which as each notice is sent);
 * whatever the club has to look at first is a figure "to check"; and what an
 * officer has since paid back another way, or checked and closed, says so.
 *
 * Every function takes the caller's `money`, so loading the email registry
 * formats nothing.
 */
import { cardRefundClause, withClubFollowUp } from "@/lib/booking-card-refund-copy";
import { bookingCancelledRefundSentence, capitalise } from "@/lib/booking-modified-email-copy";
import { checkedAndClosed } from "@/lib/booking-narrative-cancelled-post-payment";
import { creditRestoredSentenceTail } from "@/lib/email-message-notes";

/**
 * Where the money goes: back to the card, onto the member's account, back by
 * hand (an organisation's bank transfer), or nowhere yet, because nobody has
 * read or settled the bank transfer (`club_to_check`, which names no figure).
 */
export const LODGE_FULL_REFUND_METHODS = ["card_pending", "credit", "manual", "club_to_check"] as const;
export type LodgeFullRefundMethod = (typeof LODGE_FULL_REFUND_METHODS)[number];

export interface LodgeFullCancellationFigures {
  method: LodgeFullRefundMethod;
  /** All of the payment that is to go back, the part to check included. */
  refundCents: number;
  /** The part of a card charge its card refund does not carry, for the club to check first. */
  checkCents: number;
  /** Account credit the booking had applied, back on the member's account in full. */
  creditRestoredCents: number;
  /** Read as a notice is sent, never recorded: the part of a card refund an officer has since paid back another way. */
  paidBackCents?: number;
  /** As above: the part an officer checked and closed without paying it. */
  closedCents?: number;
}

type Money = (cents: number) => string;

/** What of a card charge is on its way: all of it that is not to check, paid back another way or closed. */
const onItsWayCents = ({ refundCents, checkCents, paidBackCents = 0, closedCents = 0 }: LodgeFullCancellationFigures): number =>
  Math.max(0, refundCents - checkCents - paidBackCents - closedCents);

/** The member's refund line. */
export function lodgeFullRefundMessage(figures: LodgeFullCancellationFigures, money: Money): string {
  const { method, refundCents, checkCents, paidBackCents = 0, closedCents = 0 } = figures;
  // The shared sentence reads zero as "no refund applies under the policy", which this cancellation never means.
  if (method === "club_to_check") return bookingCancelledRefundSentence(1, "", method);
  if (paidBackCents === 0 && closedCents === 0) {
    return bookingCancelledRefundSentence(refundCents, money(refundCents), method, { bankCents: 0, checkCents, formatAmount: money });
  }
  const clauses: string[] = [];
  const cardCents = onItsWayCents(figures);
  if (cardCents > 0) clauses.push(cardRefundClause(money(cardCents), "on-its-way", null));
  if (paidBackCents > 0) clauses.push(cardRefundClause(money(paidBackCents), "paid-another-way", null));
  if (closedCents > 0) clauses.push(checkedAndClosed(`${clauses.length > 0 ? "remaining " : ""}${money(closedCents)}`));
  return `${capitalise(withClubFollowUp(clauses.join("; "), checkCents > 0 ? [`the remaining ${money(checkCents)}`] : []))}.`;
}

/** The member's account credit line, empty when none was applied. A hold cancelled for a full lodge says it too (`booking-bump-notice-common.ts`). */
export function lodgeFullCreditRestoredMessage({ creditRestoredCents }: Pick<LodgeFullCancellationFigures, "creditRestoredCents">, money: Money): string {
  return creditRestoredCents > 0 ? `${money(creditRestoredCents)}${creditRestoredSentenceTail("in-full")}` : "";
}

/** The same money in one line, for the officers. */
export function lodgeFullGoingBack(figures: LodgeFullCancellationFigures, money: Money): string {
  const { method, refundCents, checkCents, creditRestoredCents, paidBackCents = 0, closedCents = 0 } = figures;
  const parts: string[] = [];
  if (method === "card_pending") {
    const cardCents = onItsWayCents(figures);
    if (cardCents > 0) parts.push(`${money(cardCents)} to the card`);
    if (paidBackCents > 0) parts.push(`${money(paidBackCents)} already paid back another way`);
    if (closedCents > 0) parts.push(`${money(closedCents)} checked and closed`);
    if (checkCents > 0) parts.push(`${money(checkCents)} for the club to check`);
  } else if (method === "credit") {
    parts.push(`${money(refundCents)} as account credit`);
  } else if (method === "manual") {
    parts.push(`${money(refundCents)} for the club to refund by hand`);
  } else {
    parts.push("the bank transfer is for the club to check");
  }
  if (creditRestoredCents > 0) parts.push(`${money(creditRestoredCents)} of applied account credit restored`);
  return capitalise(parts.join(", "));
}
