/**
 * The email registry's per-template preview samples. Moved out of
 * `email-message-registry.ts`, which is past its size ceiling (#5501); the
 * registry reads this map before its global `sampleValue` fallthrough.
 */
import type { EmailAuditTemplateName } from "@/lib/email-message-audit-defaults";
import { bookingBumpReason } from "@/lib/booking-bump-reason";
import { reviewApprovedCopy } from "@/lib/review-approved-copy";
import { EMAIL_INTERRUPTED_ALERT_SAMPLES } from "@/lib/email-message-interrupted-alert";
import { EMAIL_WITHHELD_ALERT_SAMPLES } from "@/lib/email-message-withheld-alert";
import { lodgeFullCreditRestoredMessage } from "@/lib/lodge-full-cancellation-figures";
import { INVOICE_NOTICE_SAMPLES } from "@/lib/email-message-invoice-notices";
import { LODGE_FULL_NOTICE_SAMPLES } from "@/lib/email-message-lodge-full-notices";
import { REVIEW_WAITING_SAMPLES } from "@/lib/email-message-review-waiting";
import { WAITLIST_BLOCKED_SAMPLES } from "@/lib/email-message-waitlist-blocked";
import { organiserJoinerAppealRefundSentence } from "@/lib/booking-modified-email-copy";
import {
  adminSplitSettlementCancelledLeadParagraph,
  issueReportPageTitleLine,
} from "@/lib/email-message-notes";

/** ALP-1431: a hold cancelled for a full lodge, with $20 of account credit given back. Text, because loading the registry formats nothing. */
const HOLD_CREDIT_RESTORED = { creditRestoredMessage: lodgeFullCreditRestoredMessage({ creditRestoredCents: 2_000 }, () => "$20.00") };

// #2320 review (LOW-4): per-template overrides of the global sampleValue()
// fallthrough, for the few tokens whose sample must differ by template because
// their SENDERS compose different text for the same token name. The editor
// preview is the admin's only picture of what a member reads, so a preview
// that contradicts its own template (the UNPAID lead paragraph under a
// cancelled heading) or shows a label the sender never writes ("Notes:" where
// the send composes "Note from admin:") teaches an admin to distrust it.
export const TEMPLATE_SAMPLE_VALUE_OVERRIDES: Partial<
  Record<EmailAuditTemplateName, Record<string, string>>
> = {
  // The terminal cancellation alert previews the CANCELLED lead paragraph —
  // the recurring unpaid alert keeps the global sample (the unpaid paragraph).
  "admin-split-settlement-cancelled": {
    settlementActionNote: adminSplitSettlementCancelledLeadParagraph(false),
  },
  // These two senders compose their own labels around the shared
  // {{adminNotesLine}} token (src/lib/email/booking.ts), so the preview mirrors
  // each real send instead of the refund-appeal templates' "Notes:" label.
  "booking-review-approved": {
    approvalNote: reviewApprovedCopy.save.approvalNote,
    adminNotesLine: "Note from admin: Reviewed by the committee.\n\n",
  },
  "booking-review-approved-payment-link": {
    approvalNote: reviewApprovedCopy.link(true),
    adminNotesLine: "Note from admin: Reviewed by the committee.\n\n",
  },
  "booking-review-rejected": {
    adminNotesLine: "Reason from admin: No adult guest is listed.\n\n",
  },
  // #2269 second review. {{guestLastName}} is now an allowed token again (the
  // sender still supplies the pre-#2307 pair so an old saved override keeps
  // naming its guests), and an allowed token gets a preview sample. Left to
  // sampleValue that sample would be a plausible surname — so an admin who
  // NEWLY typed {{guestLastName}} would see a name in Preview and get an empty
  // string on every real send, because sendCheckinReminderEmail supplies it
  // DELIBERATELY EMPTY (a bare list of surnames cannot be shown truthfully; see
  // src/lib/email/booking.ts). The preview shows what the send does.
  "checkin-reminder": {
    guestLastName: "",
  },
  // #3956: the organiser's sentence, not the joiner's card arm the global
  // {{refundSentence}} sample previews.
  "group-organiser-joiner-refund": {
    refundSentence: organiserJoinerAppealRefundSentence("$123.45", "Sam Joiner"),
  },
  // #4911 / #5403: each sender's own reason wording, not the bare token name.
  "admin-stripe-dispute": { reason: "fraudulent" },
  "admin-booking-bumped": { reason: bookingBumpReason(false) },
  "booking-bumped": HOLD_CREDIT_RESTORED,
  "booking-guests-cancelled": HOLD_CREDIT_RESTORED,
  "booking-free-hold-lodge-full": HOLD_CREDIT_RESTORED,
  // #5501: the composed title line, as sendAdminIssueReportAlert writes it.
  "admin-issue-report": { pageTitleLine: issueReportPageTitleLine("Book a Stay") },
  ...EMAIL_WITHHELD_ALERT_SAMPLES,
  ...EMAIL_INTERRUPTED_ALERT_SAMPLES,
  ...INVOICE_NOTICE_SAMPLES,
  ...LODGE_FULL_NOTICE_SAMPLES,
  ...REVIEW_WAITING_SAMPLES,
  ...WAITLIST_BLOCKED_SAMPLES,
};
