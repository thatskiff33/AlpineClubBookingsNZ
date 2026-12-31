/**
 * The email-registry entries of the emails that tell a member what an officer
 * answered about a refund: an appeal approved or declined, and a bank transfer
 * refund the app had put on hold (ALP-1230, `INV-PAY-194`). Defined here so the
 * audit defaults and `email-message-registry.ts` spread each kind once (the
 * `email-message-bank-transfer-alerts.ts` pattern).
 */
import { heldRefundAnsweredSentence, refundRequestApprovedRefundSentence } from "@/lib/booking-modified-email-copy";

/** Default subjects and bodies, for the audit defaults' base map. */
export const REFUND_ANSWER_DEFAULTS = {
  "refund-request-approved": {
    "defaultSubject": "Refund Appeal Approved — {{CLUB_BOOKINGS_NAME}}",
    "defaultBody": "Refund Appeal Approved\n\nHi {{firstName}},\n\nYour refund appeal for your booking ({{checkIn}} - {{checkOut}}) has been approved. {{refundSentence}}\n\n{{adminNotesLine}}If you have questions, contact the club at {{SUPPORT_EMAIL}}."
  },
  "refund-request-declined": {
    "defaultSubject": "Refund Appeal Update — {{CLUB_BOOKINGS_NAME}}",
    "defaultBody": "Refund Appeal Update\n\nHi {{firstName}},\n\nYour refund appeal for your booking ({{checkIn}} - {{checkOut}}) was not approved at this time.\n\n{{adminNotesLine}}If you have questions, contact the club at {{SUPPORT_EMAIL}}."
  },
  "held-refund-answered": {
    "defaultSubject": "Your refund on hold — {{CLUB_BOOKINGS_NAME}}",
    "defaultBody": "Your Refund on Hold\n\nHi {{firstName}},\n\nPart of the refund for your booking ({{checkIn}} - {{checkOut}}) was on hold. {{heldRefundAnswer}}\n\n{{adminNotesLine}}If you have questions, contact the club at {{SUPPORT_EMAIL}}."
  },
} as const;

/** The tokens an override of each body must keep. */
export const REFUND_ANSWER_REQUIRED_TOKENS = {
  // #3827 (D-3813-7): an approved appeal is refunded to the card OR promised
  // by bank transfer, and only {{refundSentence}} says which. An override
  // saved from the old default ("processed to your original payment method"
  // around {{amount}}) would tell an internet-banking member the wrong thing,
  // so the editor flags it as stale and a re-save must put the token back.
  "refund-request-approved": ["refundSentence"],
  // ALP-1230: only {{heldRefundAnswer}} says whether the money is still coming or had already gone.
  "held-refund-answered": ["heldRefundAnswer"],
};

/** When each email goes and how often, for the registry's `TEMPLATE_TRIGGER_METADATA`. */
export const REFUND_ANSWER_TRIGGERS = {
  // #2321: split from the combined refund-request-resolved template so a
  // declined member can never receive approval wording.
  "refund-request-approved": {
    triggerSummary:
      "An admin approved a member's refund appeal (and chose to notify them)",
    frequency: "Per approved refund appeal",
  },
  "refund-request-declined": {
    triggerSummary:
      "An admin declined a member's refund appeal (and chose to notify them)",
    frequency: "Per declined refund appeal",
  },
  "held-refund-answered": {
    triggerSummary:
      "An officer answered a bank transfer refund the app had put on hold (and chose to notify the member): it is still owed and will be paid, or it had already been refunded",
    frequency: "Once per refund put on hold",
  },
};

/** The editor's sample for the sentence only these emails carry, or undefined for any other token. */
export function refundAnswerSampleValue(token: string): string | undefined {
  // #3827 (D-3813-7): previewed as the card arm, which is what the shipped
  // default always said; the bank-transfer arms are the sender's other branches.
  if (token === "refundSentence") {
    return refundRequestApprovedRefundSentence(12345, 0, () => "$123.45");
  }
  // ALP-1230: previewed as the refund still owed; the other answer is the sender's.
  if (token === "heldRefundAnswer") return heldRefundAnsweredSentence("$200.00", "still_owed");
  return undefined;
}
