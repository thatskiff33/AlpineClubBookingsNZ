import {
  adminSchoolManualInvoiceTemplate,
  adminWholeLodgeManualInvoiceTemplate,
} from "@/lib/email-templates/admin-booking";
import { wholeLodgeManualInvoiceAmountCents } from "@/lib/booking-money-lines";
import { formatCents as formatMoneyCents } from "@/lib/utils";
import { buildBookingRequestsHref } from "@/lib/admin-booking-requests-path";
import { sendToAdmins } from "./admin-alerts-shared";
import { manualInvoiceEmailNote, type ManualInvoiceReason } from "@/lib/manual-invoice-reason";
import { renderEmailHtml } from "@/lib/email-theme";
import { emailCalendarDay } from "@/lib/email-templates-club-time";
import type { ClubFormat } from "@/lib/club-format";
import { getAppBaseUrl } from "@/lib/app-url";

/**
 * An approved SCHOOL booking confirmed with no Xero invoice raised, so the
 * admins are asked to invoice it by hand.
 */
export async function sendAdminSchoolManualInvoiceEmail(data: {
  schoolName: string;
  contactEmail: string;
  checkIn: Date;
  checkOut: Date;
  guestCount: number;
  totalCents: number;
  /** Why the invoice is by hand; the email says so (ALP-1143). */
  reason: ManualInvoiceReason;
},
  format: ClubFormat,
) {
  const baseUrl = getAppBaseUrl();
  const reviewUrl = `${baseUrl}${buildBookingRequestsHref("public", {})}`;
  const manualInvoiceNote = manualInvoiceEmailNote(data.reason);

  await sendToAdmins({
    subject: `School booking needs a manual invoice: ${data.schoolName}`,
    html: await renderEmailHtml(() => adminSchoolManualInvoiceTemplate({
      schoolName: data.schoolName,
      contactEmail: data.contactEmail,
      checkIn: data.checkIn,
      checkOut: data.checkOut,
      guestCount: data.guestCount,
      totalCents: data.totalCents,
      manualInvoiceNote,
      reviewUrl,
    }, format)),
    templateName: "admin-school-manual-invoice",
    templateData: {
      manualInvoiceNote,
      schoolName: data.schoolName,
      contactEmail: data.contactEmail,
      checkIn: emailCalendarDay(data.checkIn),
      checkOut: emailCalendarDay(data.checkOut),
      guestCount: data.guestCount,
      totalCents: data.totalCents,
      amount: formatMoneyCents(data.totalCents, format),
      reviewUrl,
    },
    preferenceKey: "adminBookingRequest",
  });
}

/**
 * #2263 — approved MEMBER whole-lodge request confirmed with an unpaid Internet
 * Banking receivable while the Xero module is off, or its setting could not be
 * read (ALP-1143). Sibling of sendAdminSchoolManualInvoiceEmail with
 * member-appropriate wording (the owner is a real signed-in member, not a
 * non-login school contact) and carrying the payment reference the member was
 * told to quote, so the hand-written invoice matches what they will pay
 * against.
 *
 * #2483 extends "matches what they will pay against" to the FIGURE: the amount
 * is netted against the club's own applied-credit ledger by the same resolver
 * the member's confirmation uses, so this branch — which has no Xero invoice
 * and no allocation op to reconcile the two afterwards — cannot ask the admin
 * for one number and the member for another. See
 * `adminWholeLodgeManualInvoiceTemplate`.
 */
export async function sendAdminWholeLodgeManualInvoiceEmail(data: {
  memberName: string;
  contactEmail: string;
  checkIn: Date;
  checkOut: Date;
  guestCount: number;
  totalCents: number;
  /**
   * #2483 — account credit the club's ledger has applied to this booking.
   * Zero (or omitted) is every send on today's live path and renders the
   * pre-#2483 email byte-for-byte.
   */
  appliedCreditCents?: number;
  paymentReference: string;
  /** Why the invoice is by hand; the email says so (ALP-1143). */
  reason: ManualInvoiceReason;
},
  format: ClubFormat,
) {
  const baseUrl = getAppBaseUrl();
  const reviewUrl = `${baseUrl}${buildBookingRequestsHref("public", {})}`;
  const manualInvoiceNote = manualInvoiceEmailNote(data.reason);

  await sendToAdmins({
    subject: `Whole-lodge booking needs a manual invoice: ${data.memberName}`,
    html: await renderEmailHtml(() => adminWholeLodgeManualInvoiceTemplate({
      memberName: data.memberName,
      contactEmail: data.contactEmail,
      checkIn: data.checkIn,
      checkOut: data.checkOut,
      guestCount: data.guestCount,
      totalCents: data.totalCents,
      appliedCreditCents: data.appliedCreditCents ?? 0,
      paymentReference: data.paymentReference,
      manualInvoiceNote,
      reviewUrl,
    }, format)),
    templateName: "admin-whole-lodge-manual-invoice",
    templateData: {
      manualInvoiceNote,
      memberName: data.memberName,
      contactEmail: data.contactEmail,
      checkIn: emailCalendarDay(data.checkIn),
      checkOut: emailCalendarDay(data.checkOut),
      guestCount: data.guestCount,
      // #2483: the amount to INVOICE, from the shared resolver the hand-built
      // HTML above and the member's own confirmation both use — so an admin
      // override of this body cannot ask for a different figure either.
      amount: formatMoneyCents(
        wholeLodgeManualInvoiceAmountCents(
          data.totalCents,
          data.appliedCreditCents ?? 0,
        ),
        format,
      ),
      paymentReference: data.paymentReference,
      reviewUrl,
    },
    preferenceKey: "adminBookingRequest",
  });
}
