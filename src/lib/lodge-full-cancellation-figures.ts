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
 * whatever the club has to look at first is a figure "to check".
 */
import { bookingCancelledRefundSentence } from "@/lib/booking-modified-email-copy";
import type { ClubFormat } from "@/lib/club-format";
import { creditRestoredSentenceTail } from "@/lib/email-message-notes";
import { formatCents } from "@/lib/utils";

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
}

/** The member's refund line. */
export function lodgeFullRefundMessage({ method, refundCents, checkCents }: LodgeFullCancellationFigures, format: ClubFormat): string {
  const formatAmount = (cents: number) => formatCents(cents, format);
  // The shared sentence reads zero as "no refund applies under the policy", which this cancellation never means.
  if (method === "club_to_check") return bookingCancelledRefundSentence(1, "", method);
  return bookingCancelledRefundSentence(refundCents, formatAmount(refundCents), method, { bankCents: 0, checkCents, formatAmount });
}

/** The member's account credit line, empty when none was applied. */
export function lodgeFullCreditRestoredMessage({ creditRestoredCents }: LodgeFullCancellationFigures, format: ClubFormat): string {
  return creditRestoredCents > 0 ? `${formatCents(creditRestoredCents, format)}${creditRestoredSentenceTail("in-full")}` : "";
}

/** The same money in one line, for the officers. */
export function lodgeFullGoingBack({ method, refundCents, checkCents, creditRestoredCents }: LodgeFullCancellationFigures, format: ClubFormat): string {
  const money = (cents: number) => formatCents(cents, format);
  const parts: string[] = [];
  if (method === "card_pending") {
    if (refundCents > checkCents) parts.push(`${money(refundCents - checkCents)} to the card`);
    if (checkCents > 0) parts.push(`${money(checkCents)} for the club to check`);
  } else if (method === "credit") {
    parts.push(`${money(refundCents)} as account credit`);
  } else if (method === "manual") {
    parts.push(`${money(refundCents)} for the club to refund by hand`);
  } else {
    parts.push("the bank transfer is for the club to check");
  }
  if (creditRestoredCents > 0) parts.push(`${money(creditRestoredCents)} of applied account credit restored`);
  const line = parts.join(", ");
  return line.charAt(0).toUpperCase() + line.slice(1);
}
