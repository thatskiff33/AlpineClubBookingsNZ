import {
  waitlistConfirmationTemplate,
  waitlistOfferBlockedTemplate,
  waitlistOfferExpiredTemplate,
  waitlistOfferTemplate,
  waitlistPlaceRestoredTemplate,
} from "@/lib/email-templates/waitlist";
import { composeOptionalEmailLine } from "@/lib/email-message-notes";
import { EMAIL_DEFAULT_LODGE_NAME } from "@/lib/email-message-settings";
import { formatCents as formatMoneyCents } from "@/lib/utils";
import { sendEmail, type EmailSendOutcome } from "./core";
import {
  bookingOwnerEmailContext,
  type BookingOwnerEmailSource,
  type KeyedBookingEmailSource,
} from "@/lib/booking-email-contract";
import { renderEmailHtml } from "@/lib/email-theme";
import { emailCalendarDay, emailClubDateTime } from "@/lib/email-templates-club-time";
import type { ClubFormat } from "@/lib/club-format";
import { departedGuestsNote, waitlistNightsPassedNote, waitlistMembersAskedAgainNote, waitlistReviewNote } from "@/lib/waitlist-nights-passed-wording";
import type { CalendarDate } from "@/lib/club-time";
import { WAITLIST_OFFER_BLOCKED_TEMPLATE } from "./owed-notice-templates";
import { WAITLIST_OFFER_TEMPLATE_NAME } from "./waitlist-offer-template";

// ---- Waitlist emails ----


export async function sendWaitlistConfirmationEmail(
  // Waitlist entry's booking (#2258): a waitlist entry IS a booking row, so the
  // per-booking "No emails" switch must be able to withhold these too.
  bookingContext: BookingOwnerEmailSource,
  email: string,
  firstName: string,
  checkIn: Date,
  checkOut: Date,
  guestCount: number,
  position: number,
  // Booking's lodge (multi-lodge phase 8): see sendBookingConfirmedEmail.
  lodgeId?: string | null,
) {
  await sendEmail({
    to: email,
    subject: `Waitlist Confirmation - ${EMAIL_DEFAULT_LODGE_NAME}`,
    html: await renderEmailHtml(() => waitlistConfirmationTemplate(
      firstName,
      checkIn,
      checkOut,
      guestCount,
      position,
    )),
    bookingContext: bookingOwnerEmailContext(
      bookingContext.bookingId,
      bookingContext.recipientMemberId,
    ),
    templateName: "waitlist-confirmation",
    templateData: {
      firstName,
      checkIn: emailCalendarDay(checkIn),
      checkOut: emailCalendarDay(checkOut),
      guestCount,
      position,
    },
    lodgeId,
  });
}

export async function sendWaitlistOfferEmail(
  // Waitlist entry's booking (#2258): a waitlist entry IS a booking row, so the
  // per-booking "No emails" switch must be able to withhold these too. #5433:
  // and the offer's event key (`<bookingId>:<offeredAtMs>`), so the member is
  // never sent the same offer twice, however often the owed notice is sent.
  bookingContext: KeyedBookingEmailSource,
  email: string,
  firstName: string,
  checkIn: Date,
  checkOut: Date,
  guestCount: number,
  expiresAt: Date,
  bookingId: string,
  // Price the member pays on confirmation (upstream #1035): the offer-time
  // reprice for same-lodge offers, or the offered lodge's quote for a
  // cross-lodge offer.
  priceCents: number,
  format: ClubFormat,
  // Booking's lodge (multi-lodge phase 8): see sendBookingConfirmedEmail.
  // A cross-lodge offer passes the OFFERED lodge here so the message
  // carries that lodge's identity.
  lodgeId?: string | null,
  // Cross-lodge offer (ADR-004): names the alternate lodge the member is
  // being offered. Null for same-lodge offers, which render as before.
  crossLodgeOffer?: { lodgeName: string | null } | null,
  // #2543: the "why is this the price" sentence, when the club runs
  // NON_MEMBER_PRICING and somebody on this booking is priced as a non-member
  // because their season subscription is unpaid. The offer-time reprice can raise
  // the stored figure by the whole member/non-member spread, and this email states
  // that figure, so the explanation belongs with it. Null on every other offer,
  // which renders exactly as before.
  subscriptionMemberRateNotice?: string | null,
  // `INV-CAP-044`: the check-in the member asked for, when nights of their stay
  // have passed and this offer is for the ones left. Null on every other offer,
  // which renders exactly as before.
  requestedCheckIn?: Date | null,
  details?: { today: CalendarDate; reviewBeforePayment?: boolean; membersAskedAgain?: boolean; removedGuestCount: number },
): Promise<EmailSendOutcome> {
  const nightsPassedNote = [
    waitlistNightsPassedNote({ requestedCheckIn, checkIn, checkOut, today: details?.today }, format),
    departedGuestsNote(details?.removedGuestCount ?? 0),
    waitlistMembersAskedAgainNote({
      membersAskedAgain: details?.membersAskedAgain,
    }),
    waitlistReviewNote({
      membersAskedAgain: details?.membersAskedAgain,
      reviewBeforePayment: details?.reviewBeforePayment,
      priceCents,
    }),
  ].filter(Boolean).join(" ") || null;
  // #5433: the core's result, so the owed notice can tell a skipped send.
  return sendEmail({
    to: email,
    subject: `Spot Available! - ${EMAIL_DEFAULT_LODGE_NAME}`,
    html: await renderEmailHtml(() => waitlistOfferTemplate(
      firstName,
      checkIn,
      checkOut,
      guestCount,
      expiresAt,
      bookingId,
      priceCents,
      format,
      crossLodgeOffer,
      subscriptionMemberRateNotice,
      nightsPassedNote,
    )),
    bookingContext: bookingOwnerEmailContext(
      bookingContext.bookingId,
      bookingContext.recipientMemberId,
    ),
    templateName: WAITLIST_OFFER_TEMPLATE_NAME,
    templateData: {
      firstName,
      checkIn: emailCalendarDay(checkIn),
      checkOut: emailCalendarDay(checkOut),
      guestCount,
      // The price the member pays on confirmation (repriced at offer time, #1035).
      price: formatMoneyCents(priceCents, format),
      expiresAt: emailClubDateTime(expiresAt),
      bookingId,
      ...(crossLodgeOffer
        ? { offeredLodgeName: crossLodgeOffer.lodgeName }
        : {}),
      ...(subscriptionMemberRateNotice
        ? { subscriptionMemberRateNotice }
        : {}),
      nightsPassedNote: composeOptionalEmailLine(null, nightsPassedNote),
    },
    lodgeId,
    idempotencyKey: bookingContext.idempotencyKey,
  });
}

export async function sendWaitlistOfferExpiredEmail(
  // Waitlist entry's booking (#2258): a waitlist entry IS a booking row, so the
  // per-booking "No emails" switch must be able to withhold these too. #5433:
  // and the lapse's event key (`<bookingId>:<expiredAtMs>`), one email per lapse.
  bookingContext: KeyedBookingEmailSource,
  email: string,
  firstName: string,
  checkIn: Date,
  checkOut: Date,
  position: number,
  // Booking's lodge (multi-lodge phase 8): see sendBookingConfirmedEmail.
  lodgeId?: string | null,
) {
  await sendEmail({
    to: email,
    subject: `Waitlist Offer Expired - ${EMAIL_DEFAULT_LODGE_NAME}`,
    html: await renderEmailHtml(() => waitlistOfferExpiredTemplate(firstName, checkIn, checkOut, position)),
    bookingContext: bookingOwnerEmailContext(
      bookingContext.bookingId,
      bookingContext.recipientMemberId,
    ),
    templateName: "waitlist-offer-expired",
    templateData: {
      firstName,
      checkIn: emailCalendarDay(checkIn),
      checkOut: emailCalendarDay(checkOut),
      position,
    },
    lodgeId,
    idempotencyKey: bookingContext.idempotencyKey,
  });
}

/**
 * ALP-1447 (`INV-CAP-047`): tell a waiting member which lodge cannot offer them a
 * place, and why. Sent for the owed notice (`waitlist-refusal-notices.ts`), whose
 * key makes it one email per booking, lodge and reason. It carries the booking's
 * own lodge's identity and names the lodge it is about.
 */
export async function sendWaitlistOfferBlockedEmail(
  bookingContext: KeyedBookingEmailSource,
  data: {
    email: string;
    firstName: string;
    /** The lodge that cannot offer a place, and `waitlistRefusalNote`'s sentence about it. */
    lodgeName: string;
    lodgeRefusalNote: string;
    checkIn: Date;
    checkOut: Date;
    /** The booking's own lodge. */
    lodgeId: string;
  },
): Promise<EmailSendOutcome> {
  return sendEmail({
    to: data.email,
    subject: `Your waitlist place at ${data.lodgeName} - ${EMAIL_DEFAULT_LODGE_NAME}`,
    html: await renderEmailHtml(() => waitlistOfferBlockedTemplate(data)),
    bookingContext: bookingOwnerEmailContext(bookingContext.bookingId, bookingContext.recipientMemberId),
    templateName: WAITLIST_OFFER_BLOCKED_TEMPLATE,
    templateData: {
      firstName: data.firstName,
      lodgeName: data.lodgeName,
      lodgeRefusalNote: data.lodgeRefusalNote,
      checkIn: emailCalendarDay(data.checkIn),
      checkOut: emailCalendarDay(data.checkOut),
    },
    lodgeId: data.lodgeId,
    idempotencyKey: bookingContext.idempotencyKey,
  });
}

/**
 * The RESTORED sibling of {@link sendWaitlistOfferExpiredEmail} (#2649).
 *
 * Identical plumbing — same arguments, same tokens, same booking-owner context,
 * same optional lodge branding — because the two messages describe the same
 * state change (the member is back on the waitlist at a known position). Only
 * the reason differs, and only this one is true when an admin repairs a
 * confirmation the club's own code stranded: the offer did not expire, so the
 * expiry notice must not be reused for it.
 */
export async function sendWaitlistPlaceRestoredEmail(
  // Waitlist entry's booking (#2258): a waitlist entry IS a booking row, so the
  // per-booking "No emails" switch must be able to withhold these too.
  bookingContext: BookingOwnerEmailSource,
  email: string,
  firstName: string,
  checkIn: Date,
  checkOut: Date,
  position: number,
  // Booking's lodge (multi-lodge phase 8): see sendBookingConfirmedEmail.
  lodgeId?: string | null,
) {
  await sendEmail({
    to: email,
    subject: `Your Waitlist Place Is Back - ${EMAIL_DEFAULT_LODGE_NAME}`,
    html: await renderEmailHtml(() => waitlistPlaceRestoredTemplate(firstName, checkIn, checkOut, position)),
    bookingContext: bookingOwnerEmailContext(
      bookingContext.bookingId,
      bookingContext.recipientMemberId,
    ),
    templateName: "waitlist-place-restored",
    templateData: {
      firstName,
      checkIn: emailCalendarDay(checkIn),
      checkOut: emailCalendarDay(checkOut),
      position,
    },
    lodgeId,
  });
}
