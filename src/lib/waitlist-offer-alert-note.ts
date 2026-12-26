/**
 * #5433 (round 2, item 7): what the officers' routine waitlist offer alert
 * (`admin-waitlist-offer`) says about the offer email: sent; unconfirmed (it may
 * already have arrived, so only the member can say: ALP-1141); withheld by
 * the booking's "No emails" (officers read it only on the live site, where a
 * copy's withhold never reaches them); or not delivered (it bounced, failed for
 * good, or could not be sent at all). It used to say "has been sent" in every case. A leaf module, so the
 * email registry can preview the `{{offerNote}}` token without loading a
 * template.
 */

import { checkBeforeSendingAgain, mayOrMayNotHaveBeenDelivered } from "@/lib/email/interrupted-email-wording";

/** What became of the offer email, as the alert reports it. */
export type WaitlistOfferEmailOutcome = "sent" | "unconfirmed" | "withheld" | "not-delivered";

export function waitlistOfferAlertNote(memberName: string, outcome: WaitlistOfferEmailOutcome): string {
  switch (outcome) {
    case "sent":
      return `A waitlist offer has been sent to ${memberName}.`;
    case "unconfirmed":
      return `A waitlist offer has been made to ${memberName}. ${mayOrMayNotHaveBeenDelivered("the offer email")} ${checkBeforeSendingAgain("the member", "anyone sends it again")} If they do not have it, tell them about the offer yourself.`;
    case "withheld":
      return `A waitlist offer has been made to ${memberName}, but its email was withheld because "No emails" was on for this booking, so they may not know about it. Turning emails back on does not send it: contact the member directly, or retract the offer.`;
    case "not-delivered":
      return `A waitlist offer has been made to ${memberName}, but its email did not reach them, so they may not know about it. A separate "Waitlist email not sent" alert says what to do.`;
  }
}
