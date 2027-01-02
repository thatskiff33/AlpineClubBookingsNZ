import { describeSupervisionNights } from "@/lib/adult-supervision";
import type { ApprovalEmailAnswer } from "@/lib/booking-review-approved-answer";
import type { ClubFormat } from "@/lib/club-format";
import { formatStayDate, type ClubDateFormat } from "@/lib/club-time";
import type { AdminBookingRequestApprovalAnswer } from "@/lib/connection-shapes/bookings-requests";
import {
  memberManualInvoiceSentence,
  schoolManualInvoiceSentence,
} from "@/lib/manual-invoice-reason";
import { overlappingBookingsSentence } from "@/lib/overlapping-bookings-sentence";
import { formatCents } from "@/lib/utils";
import { departedGuestsNote } from "@/lib/waitlist-nights-passed-wording";

type ApprovalAnswer<Type extends AdminBookingRequestApprovalAnswer["type"]> = Extract<
  AdminBookingRequestApprovalAnswer,
  { type: Type }
>;

/**
 * For a manual answer without a reason, which only a server from before the
 * field sends: the words that server's own page used.
 */
const REASON_NOT_GIVEN = "xero_off";

/**
 * What the officer is told once a decision is saved. A warning only when there
 * is something left to sort out, or it could not be checked.
 */
export interface ApprovalResultNotice {
  tone: "success" | "warning";
  message: string;
}

/**
 * Toast options for a warning. It names something to sort out, too much to read
 * before an ordinary toast closes, so it stays until the officer closes it
 * (ALP-1143).
 */
export const STAYS_UNTIL_CLOSED = { duration: Infinity, closeButton: true };

/** Ends the sentence "it is …" when the server answered before the email was done. */
const EMAIL_NOT_KNOWN_YET =
  "not known yet whether the approval email was sent. The audit log shows the answer once there is one. Check with the member that they got it.";

/** What the officer is told once a booking's review is approved or rejected. */
export function bookingReviewNotice(review: {
  decision: "APPROVED" | "REJECTED";
  /** False when the officer chose not to email the member. */
  emailed: boolean;
  /** The booking's own "No emails" switch, which withholds everything. */
  noEmails: boolean;
  /** Approved, but the lodge no longer has enough beds for it (ALP-1255). */
  bedsNotGivenBack: boolean;
  /** What became of the approval email; absent when the officer sent none. */
  approvalEmail?: ApprovalEmailAnswer;
}): ApprovalResultNotice {
  // "No emails" may have changed since the officer's page loaded, so the server's answer wins.
  const noEmails = review.approvalEmail ? review.approvalEmail === "withheld" : review.noEmails;
  const suppressed = suppressedEmailSentence({ ...review, noEmails });
  if (review.decision === "APPROVED" && review.bedsNotGivenBack) {
    let email = suppressed;
    if (!email && review.approvalEmail === "not_sent") email = " The approval email could not be sent. Contact the member.";
    if (!email && review.approvalEmail === "not_known_yet") email = ` It is ${EMAIL_NOT_KNOWN_YET}`;
    return {
      tone: "warning",
      message: `Booking approved, but the lodge no longer has enough beds for it, so it holds none. Payment will be refused until it has beds. Open the booking to cancel it, or hold capacity once beds are free. Overbook only if every other party on those nights has paid and the lodge can sleep everyone.${email}`,
    };
  }
  if (!suppressed && review.approvalEmail === "not_sent") {
    return { tone: "warning", message: "Booking approved, but the approval email could not be sent. Contact the member. If they still have to pay, tell them how." };
  }
  if (!suppressed && review.approvalEmail === "not_known_yet") {
    return { tone: "warning", message: `Booking approved, but it is ${EMAIL_NOT_KNOWN_YET}` };
  }
  if (review.approvalEmail === "contact_club") {
    return { tone: "warning", message: "Booking approved, but no payment link could be made. Contact the member to arrange payment." };
  }
  return {
    tone: "success",
    message: (review.decision === "APPROVED" ? "Booking approved." : "Booking rejected and cancelled.") + suppressed,
  };
}

/**
 * The nights and price an approval released a waitlist stay for (`INV-CAP-044`):
 * nights can pass while it waits for review. Then whether that booked it, with
 * nothing left to pay, and what credit went back. Also said of any other parked
 * booking the approval booked (`INV-MOD-065`). Empty for every other decision.
 */
export function releasedStaySentence(
  answer: {
    checkIn?: string; checkOut?: string; priceCents?: number; removedGuestCount?: number;
    booked?: boolean; creditReturnedCents?: number;
  } | null,
  format: ClubFormat,
): string {
  if (!answer?.checkIn || !answer.checkOut || answer.priceCents === undefined) return "";
  return [
    ` The booking is for ${formatStayDate(answer.checkIn, format)} to ${formatStayDate(answer.checkOut, format)}, at ${formatCents(answer.priceCents, format)}.`,
    departedGuestsNote(answer.removedGuestCount ?? 0),
    answer.booked && "Nothing was left to pay, so it is booked now.",
    answer.creditReturnedCents && `${formatCents(answer.creditReturnedCents, format)} of account credit went back to the member.`,
  ].filter(Boolean).join(" ");
}

/**
 * #1790 honesty: approve sends the review-approved email and, for a parked stay
 * with nothing left to pay, the booking-confirmed one (ALP-1269). Suppressing
 * withholds both, so it means no email at all. Reject also triggers the shared cancellation flow,
 * whose cancellation notice is deliberately always-notify (#1730,
 * DOMAIN_INVARIANTS), so a suppressed reject only withholds the review-declined
 * explainer: the member is still emailed.
 *
 * #2259: with the switch on, that cancellation notice is withheld too, so "the
 * member is still emailed" is false. Say nothing was sent at all.
 */
function suppressedEmailSentence({
  decision,
  emailed,
  noEmails,
}: Pick<Parameters<typeof bookingReviewNotice>[0], "decision" | "emailed" | "noEmails">): string {
  if (noEmails) {
    return " Emails are off for this booking, so nothing was sent — the withheld messages are listed on the booking.";
  }
  if (emailed) return "";
  return decision === "APPROVED" ? " The member was not emailed." : " The review-declined email was not sent.";
}

export function approvalResultNotice(
  answer: AdminBookingRequestApprovalAnswer,
  format: ClubDateFormat,
): ApprovalResultNotice {
  switch (answer.type) {
    case "MEMBER_WHOLE_LODGE":
      return memberWholeLodgeNotice(answer, format);
    case "SCHOOL":
      return schoolNotice(answer, format);
    default:
      return {
        tone: "success",
        message: "Request approved. A payment link has been emailed to the requester.",
      };
  }
}

function memberWholeLodgeNotice(
  answer: ApprovalAnswer<"MEMBER_WHOLE_LODGE">,
  format: ClubDateFormat,
): ApprovalResultNotice {
  // #2263: the overlap list is ADMIN-ONLY and never reaches the member. It is
  // surfaced here, after the fact, because ADR-001 decision 1 grants the hold
  // regardless: the officer is told what now overlaps so they can sort it out,
  // not asked to approve again.
  const overlap = overlappingBookingsSentence(answer.exclusiveHoldConflicts, format);
  const money = wholeLodgePaymentSentence(answer);
  return overlap
    ? {
        tone: "warning",
        message: `Whole-lodge booking confirmed and the lodge is now held for this group. ${overlap} ${money}`,
      }
    : {
        tone: "success",
        message: `Whole-lodge booking confirmed. The lodge is now held for this group. ${money}`,
      };
}

/**
 * What actually happened to the money, stated plainly (school parity). The
 * booking is CONFIRMED but (usually) unpaid, so the officer needs to know where
 * the money stands: left to the member on their booking page, settled by their
 * credit, invoiced through Xero, or theirs to invoice by hand.
 */
function wholeLodgePaymentSentence(answer: ApprovalAnswer<"MEMBER_WHOLE_LODGE">): string {
  switch (answer.invoiceMode) {
    case "member":
      return "The member has been emailed the amount owing and pays from their booking page — by card, with any account credit they asked for already applied, or by switching to internet banking, which raises the Xero invoice then.";
    case "paid":
      return "The booking is paid and nothing is owing.";
    case "xero":
      return "The Xero invoice has been raised and the member has been emailed the amount owing and their payment reference.";
    case "manual":
      return memberManualInvoiceSentence(answer.manualInvoiceReason ?? REASON_NOT_GIVEN);
    default:
      return "This approval was an idempotent replay, so no new invoice or email was raised.";
  }
}

function schoolNotice(answer: ApprovalAnswer<"SCHOOL">, format: ClubDateFormat): ApprovalResultNotice {
  if (answer.alreadyConverted === true) {
    return {
      tone: "success",
      message: "School booking was already confirmed. No new invoice or teacher PIN email was sent.",
    };
  }
  const teachers =
    answer.teacherHutLeaderAssignmentsCreated === true
      ? "Teacher hut-leader assignments were created."
      : "Teacher hut-leader assignments were not created.";
  const money =
    answer.invoiceMode === "xero"
      ? "Check invoice progress and email delivery."
      : schoolManualInvoiceSentence(answer.manualInvoiceReason ?? REASON_NOT_GIVEN);
  const overlap = overlappingBookingsSentence(answer.exclusiveHoldConflicts, format);
  // Absent from a server that predates the field (`INV-HOST-061`).
  const nights = answer.adultSupervisionReviewNights ?? [];
  const review = nights.length > 0
    ? `A child has no adult on ${describeSupervisionNights(nights, format)}. An officer must decide this in Approvals before check-in.`
    : "";
  const confirmed = overlap
    ? "School booking confirmed and the lodge is now held for this group."
    : "School booking confirmed.";
  return {
    tone: overlap || review ? "warning" : "success",
    message: [confirmed, review, overlap, teachers, money].filter(Boolean).join(" "),
  };
}
