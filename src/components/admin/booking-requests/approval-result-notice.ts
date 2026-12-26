import type { ClubDateFormat } from "@/lib/club-time";
import type { AdminBookingRequestApprovalAnswer } from "@/lib/connection-shapes/bookings-requests";
import {
  memberManualInvoiceSentence,
  schoolManualInvoiceSentence,
} from "@/lib/manual-invoice-reason";
import { overlappingBookingsSentence } from "@/lib/overlapping-bookings-sentence";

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
 * What the officer is told once an approval is saved. A warning only when there
 * are bookings to sort out, or they could not be checked.
 */
export interface ApprovalResultNotice {
  tone: "success" | "warning";
  message: string;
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
  return overlap
    ? {
        tone: "warning",
        message: `School booking confirmed and the lodge is now held for this group. ${overlap} ${teachers} ${money}`,
      }
    : { tone: "success", message: `School booking confirmed. ${teachers} ${money}` };
}
