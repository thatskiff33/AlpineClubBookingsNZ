/**
 * What a paid cancel that raised a hand-back task says it did: the audit line,
 * the officers' alert and the officer's own answer, one arm for whom the money
 * goes back to. Moved out of `booking-cancel.ts` (`settleManual`) with
 * ALP-1161's organisation, since that file may only stay its length or shrink
 * (#4926). The other arms' words are what they were, but for one: an officer
 * cancelling for a member whose card payment is disputed now reads "The
 * member's card payment", not "Your". Pure.
 */
import { disputedRefundSentence, type OwnCardWhose } from "@/lib/booking-modified-email-copy";
import type { ClubFormat } from "@/lib/club-format";
import type { ManualRefundTaskAlertSituation } from "@/lib/email-message-notes";
import { formatCents } from "@/lib/utils";

/**
 * Whom the hand-back is for: the member who paid; the group `organiser` who
 * paid a joiner's place by Internet Banking (#3949); the `organisation` that
 * owns the booking (ALP-1161); or the `treasurer`, who checks a disputed card
 * payment first (#4911, `INV-PAY-154`).
 */
export type CancelHandBackFor = "member" | "organiser" | "organisation" | "treasurer";

/** Whose card payment a cancel's answer names, to whoever cancelled it: their own, the member's or the organisation's. */
export function cancelledCardWhose(ownerMemberId: string | null, sessionUserId: string): OwnCardWhose {
  if (!ownerMemberId) return "the organisation's";
  return ownerMemberId === sessionUserId ? "your" : "the member's";
}

export function cancelHandBackWords(
  { handBackFor, whose, ownerName, disputeIds, days, refundPercentage, refundAmountCents, refundableBaseCents, changeFeeCents }: {
    handBackFor: CancelHandBackFor;
    whose: OwnCardWhose;
    /** The booking's owner (`bookingOwnerName`): the organisation itself, never the person who asked for the booking. */
    ownerName: string;
    disputeIds: readonly string[];
    days: number;
    refundPercentage: number;
    refundAmountCents: number;
    refundableBaseCents: number;
    changeFeeCents: number;
  },
  format: ClubFormat,
): { auditDetails: string; alertReason: string; alertSituation?: ManualRefundTaskAlertSituation; message: string } {
  const refund = formatCents(refundAmountCents, format);
  const worked = changeFeeCents > 0
    ? `Manual refund task for ${refundPercentage}% of ${formatCents(refundableBaseCents, format)} (excluding ${formatCents(changeFeeCents, format)} change fee) = ${refund}`
    : `Manual refund task for ${refundPercentage}% = ${refund}`;
  switch (handBackFor) {
    case "organiser":
      return {
        auditDetails: worked,
        alertReason: `${ownerName} cancelled their own place in the group ${days} day(s) before check-in; ${refundPercentage}% on the card refund tiers goes back to the group organiser by bank transfer.`,
        alertSituation: "joiner-cancel-organiser",
        message: `Booking cancelled. The group organiser paid for this booking, so the club will refund ${refund} to the organiser by bank transfer.`,
      };
    case "organisation":
      return {
        auditDetails: `${worked}, to be paid back to the organisation (${ownerName}) by bank transfer`,
        alertReason: `Booking cancelled ${days} day(s) before check-in; ${refundPercentage}% under the policy in effect at the time goes back to the organisation (${ownerName}) by bank transfer.`,
        alertSituation: "organisation-cancellation",
        message: `Booking cancelled. A manual refund task for ${refund} has been raised for an admin to pay back to the organisation (${ownerName}) by bank transfer.`,
      };
    case "treasurer":
      return {
        auditDetails: `Card payment disputed (${disputeIds.join(", ")}): no card refund or account credit; manual refund task for ${refundPercentage}% = ${refund} handed to the treasurer`,
        alertReason: `Booking cancelled ${days} day(s) before check-in while its card payment is disputed by the cardholder (Stripe dispute ${disputeIds.join(", ")}). No card refund or account credit was issued: check the dispute in Stripe before refunding any of the ${refundPercentage}% due.`,
        alertSituation: "disputed-card-cancellation",
        message: `Booking cancelled. ${disputedRefundSentence(refund, whose)}`,
      };
    case "member":
      return {
        auditDetails: worked,
        alertReason: `Cash/manual settlement cancelled ${days} day(s) before check-in (${refundPercentage}% under the policy in effect at the time).`,
        message: `Booking cancelled. This booking was settled in cash, so a manual refund task for ${refund} has been raised for an admin to pay back by hand.`,
      };
  }
}
