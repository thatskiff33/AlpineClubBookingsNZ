/**
 * The member's answer to a refund appeal.
 *
 * Both outcomes share one layout so an approval and a decline cannot drift
 * apart in shape. They are sent from the admin refund-request review route
 * rather than an `src/lib/email/*` sender; the admin-side alert about the same
 * appeal lives in `admin-finance.ts`.
 *
 * #3340 added the second kind of member-facing refund notice here: a payment the
 * member made against a charge a later booking edit had already replaced,
 * refunded automatically by the recovery queue. It is a refund outcome rather
 * than a booking-lifecycle message, which is what this module is for, and its
 * sender does live in `src/lib/email/booking.ts` — booking-scoped, so the
 * per-booking "No emails" switch withholds it.
 */
import type { BankTransferRefundPayee } from "@/lib/group-organiser-paid";
import {
  refundRequestApprovedRefundSentence,
  type OrganiserCardAppealRefund,
} from "@/lib/booking-modified-email-copy";
import { supersededRefundOwingSentence } from "@/lib/superseded-additional-refund-event";

import { escapeHtml } from "./escape";
import {
  alertBox,
  BASE_URL,
  button,
  formatCents,
  heading,
  layout,
  multilineBlock,
  paragraph,
  supportContactSentence,
} from "./layout";
import { emailCalendarDay } from "@/lib/email-templates-club-time";
import type { ClubFormat } from "@/lib/club-format";

/**
 * #2321 — the refund-appeal outcome emails, ONE FUNCTION PER OUTCOME.
 *
 * These were a single template switching on a `status` boolean, alongside a
 * single registered `refund-request-resolved` body whose default wording said
 * "approved". The HTML path always branched correctly, but the flat editable
 * body could not — so a club that had saved an override sent approval wording,
 * and a sentence with an empty amount, to members whose appeal was declined.
 * Splitting both the registered template and this function means no surface
 * exists on which one outcome's wording can reach the other's recipient.
 */
function refundRequestOutcomeLayout(data: {
  firstName: string;
  headingText: string;
  outcomeSentence: string;
  outcomeTone: "success" | "warning";
  adminNotes: string | null;
}): string {
  return layout(`
    ${heading(data.headingText)}
    ${paragraph("Hi " + escapeHtml(data.firstName) + ",")}
    ${alertBox(data.outcomeSentence, data.outcomeTone)}
    ${data.adminNotes ? multilineBlock("<strong>Notes:</strong>\n" + escapeHtml(data.adminNotes)) : ""}
    ${supportContactSentence("If you have questions, contact the club at ")}
  `);
}

export function refundRequestApprovedTemplate(data: {
  firstName: string;
  amountCents: number | null;
  /**
   * #3827 (D-3813-7): the part of the approved amount the club sends by bank
   * transfer (an officer task), 0 when a card refund carries all of it.
   */
  bankTransferCents: number;
  /** #3956: the refund goes to the group organiser's card - made or on its way; null otherwise. */
  organiserCardRefund?: OrganiserCardAppealRefund | null;
  /** #3949: who the bank-transfer part goes to; the member when absent. */
  bankTransferPayee?: BankTransferRefundPayee;
  adminNotes: string | null;
  checkIn: Date;
  checkOut: Date;
},
  format: ClubFormat,
): string {
  return refundRequestOutcomeLayout({
    firstName: data.firstName,
    headingText: "Refund Appeal Approved",
    outcomeSentence:
      "Your refund appeal for your booking (" + emailCalendarDay(data.checkIn) + " - " + emailCalendarDay(data.checkOut) + ") has been approved. " +
      refundRequestApprovedRefundSentence(
        data.amountCents ?? 0,
        data.bankTransferCents,
        (cents) => formatCents(cents, format),
        data.organiserCardRefund ?? null,
        data.bankTransferPayee ?? "member",
      ),
    outcomeTone: "success",
    adminNotes: data.adminNotes,
  });
}

export function refundRequestDeclinedTemplate(data: {
  firstName: string;
  adminNotes: string | null;
  checkIn: Date;
  checkOut: Date;
}): string {
  // Deliberately takes no amount at all: there is no refund to state, and the
  // parameter's absence is what stops one being printed.
  return refundRequestOutcomeLayout({
    firstName: data.firstName,
    headingText: "Refund Appeal Update",
    outcomeSentence:
      "Your refund appeal for your booking (" + emailCalendarDay(data.checkIn) + " - " + emailCalendarDay(data.checkOut) + ") was not approved at this time.",
    outcomeTone: "warning",
    adminNotes: data.adminNotes,
  });
}

/**
 * ALP-1230 (`INV-PAY-196`): an officer has answered a refund the app put on hold.
 * One template for both answers, unlike the appeal's two: its whole sentence is
 * composed (`heldRefundAnsweredSentence`), so no body can say the other one. It
 * is never called an appeal: the member asked for nothing.
 */
export function heldRefundAnsweredTemplate(data: {
  firstName: string;
  answerSentence: string;
  stillOwed: boolean;
  adminNotes: string | null;
  checkIn: Date;
  checkOut: Date;
}): string {
  return refundRequestOutcomeLayout({
    firstName: data.firstName,
    headingText: "Your Refund on Hold",
    outcomeSentence: "Part of the refund for your booking (" + emailCalendarDay(data.checkIn) + " - " + emailCalendarDay(data.checkOut) + ") was on hold. " + data.answerSentence,
    outcomeTone: data.stillOwed ? "success" : "warning",
    adminNotes: data.adminNotes,
  });
}

/**
 * #3340 — a payment the member made against a charge a later booking edit had
 * already replaced was captured and has been refunded in full.
 *
 * WHY IT EXISTS. Until #3340 the supersede refund sent NOTHING: Stripe's own
 * receipt was the only notice the member got, with no explanation of what had
 * been charged, why it came back, or what was still owing. A member in the live
 * case wrote in asking, and was right to.
 *
 * WHAT IT MUST SAY, and in this order: the money is back, nobody is out of
 * pocket, and here is what is still owing now. `amountOwingCents` is the figure
 * as at the refund — zero is a real and reassuring answer, and it gets its own
 * sentence rather than an empty row.
 */
export function supersededPaymentRefundedTemplate(data: {
  bookingId: string;
  firstName: string;
  checkIn: Date;
  checkOut: Date;
  refundedAmountCents: number;
  amountOwingCents: number;
},
  format: ClubFormat,
): string {
  const dates = `${emailCalendarDay(data.checkIn)} – ${emailCalendarDay(data.checkOut)}`;
  const owingLine = supersededRefundOwingSentence(data.amountOwingCents, format);
  return layout(`
    ${heading("We've Refunded a Payment")}
    ${paragraph("Hi " + escapeHtml(data.firstName) + ",")}
    ${alertBox(
      "We have refunded " +
        formatCents(data.refundedAmountCents, format) +
        " to your card. That payment was made against an earlier charge for your booking (" +
        dates +
        ") that a later change to the booking had already replaced, so it should not have been taken.",
      "info"
    )}
    ${paragraph("You are not out of pocket: the money is on its way back to the card you used, and your booking is unaffected.")}
    ${paragraph(owingLine)}
    ${button("View Booking", BASE_URL + "/bookings/" + data.bookingId)}
    ${supportContactSentence("If anything about this looks wrong, please contact the club at ")}
  `);
}

/**
 * #5005 child D (owner decision O1): a cancelled imported booking's refund that an
 * officer gave as account credit instead of paying it back by bank transfer. It
 * says what was credited and that it is spent on a later booking; the account's
 * balance is the member's own page's to show, so this names only this credit.
 */
export function importedRefundCreditedTemplate(data: {
  bookingId: string;
  firstName: string;
  checkIn: Date;
  checkOut: Date;
  creditCents: number;
},
  format: ClubFormat,
): string {
  const dates = `${emailCalendarDay(data.checkIn)} – ${emailCalendarDay(data.checkOut)}`;
  return layout(`
    ${heading("Your Refund Is Now Account Credit")}
    ${paragraph("Hi " + escapeHtml(data.firstName) + ",")}
    ${alertBox(
      "The refund for your cancelled booking (" + dates + "), " + formatCents(data.creditCents, format) +
        ", has been added to your account as credit.",
      "success"
    )}
    ${paragraph("It is not being paid back to your bank account. The credit is used towards your next booking when you pay for it.")}
    ${button("View Booking", BASE_URL + "/bookings/" + data.bookingId)}
    ${supportContactSentence("If you expected the money back in your bank account instead, please contact the club at ")}
  `);
}
