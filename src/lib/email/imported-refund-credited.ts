import { bookingOwnerEmailContext } from "@/lib/booking-email-contract";
import type { ClubFormat } from "@/lib/club-format";
import { EMAIL_DEFAULT_LODGE_NAME } from "@/lib/email-message-settings";
import { importedRefundCreditedTemplate } from "@/lib/email-templates/refunds";
import { emailCalendarDay } from "@/lib/email-templates-club-time";
import { renderEmailHtml } from "@/lib/email-theme";
import { formatCents } from "@/lib/utils";

import { sendEmail } from "./core";

/**
 * #5005 child D — an officer gave a cancelled imported booking's refund as account
 * credit (owner decision O1). Booking-scoped like the booking senders in
 * `./booking`, so the per-booking "No emails" switch applies. Sent once per refund
 * task (`idempotencyKey`).
 */
export async function sendImportedRefundCreditedEmail(params: {
  bookingId: string;
  /** The booking OWNER; an organisation has no credit account, so this is always a member. */
  recipientMemberId: string | null;
  email: string;
  firstName: string;
  checkIn: Date;
  checkOut: Date;
  creditCents: number;
  lodgeId?: string | null;
  idempotencyKey: string;
},
  format: ClubFormat,
) {
  return sendEmail({
    to: params.email,
    subject: `Your Refund Is Now Account Credit - ${EMAIL_DEFAULT_LODGE_NAME}`,
    idempotencyKey: params.idempotencyKey,
    html: await renderEmailHtml(() => importedRefundCreditedTemplate(params, format)),
    bookingContext: bookingOwnerEmailContext(params.bookingId, params.recipientMemberId),
    templateName: "imported-refund-credited",
    templateData: {
      firstName: params.firstName,
      checkIn: emailCalendarDay(params.checkIn),
      checkOut: emailCalendarDay(params.checkOut),
      amount: formatCents(params.creditCents, format),
    },
    lodgeId: params.lodgeId,
  });
}
