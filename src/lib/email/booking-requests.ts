import {
  bookingRequestApprovedTemplate,
  bookingReviewApprovedPaymentLinkTemplate,
  bookingRequestDeclinedTemplate,
  bookingRequestPaymentExpiredTemplate,
  bookingRequestQuoteAcceptedTemplate,
  bookingRequestQuoteTemplate,
  bookingRequestVerificationTemplate,
  schoolAttendeeConfirmationTemplate,
  splitGuestPaymentLinkTemplate,
} from "@/lib/email-templates/booking-requests";
import { BOOKING_REQUEST_PAYMENT_EXPIRED_TEMPLATE, SPLIT_GUEST_PAYMENT_LINK_TEMPLATE } from "./owed-notice-templates";
import {
  composeOptionalEmailLine,
} from "../email-message-notes";
import { CLUB_NAME } from "@/config/club-identity";
import { EMAIL_DEFAULT_LODGE_NAME } from "@/lib/email-message-settings";
import { formatBookingReference } from "@/lib/booking-reference";
import { formatCents as formatMoneyCents } from "@/lib/utils";
import { sendEmail, type EmailSendOutcome } from "./core";
import { buildTokenLink } from "@/lib/email-token-links";
import {
  classifyBookingOwnerContext,
  bookingOwnerEmailContext,
  type BookingEmailSourceContext,
} from "@/lib/booking-email-contract";
import { renderEmailHtml } from "@/lib/email-theme";
import { emailCalendarDay, emailClubDateTime } from "@/lib/email-templates-club-time";
import type { ClubFormat } from "@/lib/club-format";

// ---- Public booking request flow (issue #707) ----

export async function sendBookingRequestVerificationEmail(params: {
  // Booking this message belongs to (#2258). Explicit union: pass the real
  // booking id so the per-booking "No emails" switch can withhold this message,
  // or `"none"` when the flow genuinely has no booking yet.
  bookingContext: BookingEmailSourceContext;
  email: string;
  firstName: string;
  token: string;
  checkIn: Date;
  checkOut: Date;
  guestCount: number;
  expiresAt: Date;
  // Lodge the request is for (multi-lodge): overlays that lodge's
  // identity via prepareEmailMessage; null keeps club-wide identity.
  lodgeId?: string | null;
}) {
  const verifyUrl = buildTokenLink("booking-request-verify", params.token);

  await sendEmail({
    to: params.email,
    lodgeId: params.lodgeId,
    subject: `Confirm your booking request — ${CLUB_NAME}`,
    html: await renderEmailHtml(() => bookingRequestVerificationTemplate({
      firstName: params.firstName,
      verifyUrl,
      checkIn: params.checkIn,
      checkOut: params.checkOut,
      guestCount: params.guestCount,
      expiresAt: params.expiresAt,
    })),
    bookingContext: classifyBookingOwnerContext(params.bookingContext),
    templateName: "booking-request-verification",
    templateData: {
      firstName: params.firstName,
      verifyUrl,
      checkIn: emailCalendarDay(params.checkIn),
      checkOut: emailCalendarDay(params.checkOut),
      guestCount: params.guestCount,
      expiresAt: emailClubDateTime(params.expiresAt),
    },
  });
}

export async function sendBookingReviewApprovedPaymentLinkEmail(params: {
  bookingId: string;
  lodgeId: string;
  email: string;
  token: string;
  firstName: string;
  approvalNote: string;
  adminNotes: string;
  checkIn: Date;
  checkOut: Date;
  guestCount: number;
  amountDueCents: number;
  expiresAt: Date;
}, format: ClubFormat): Promise<EmailSendOutcome> {
  const payUrl = buildTokenLink("pay", params.token);
  return sendEmail({
    to: params.email,
    lodgeId: params.lodgeId,
    subject: `Your booking has been approved - ${EMAIL_DEFAULT_LODGE_NAME}`,
    html: await renderEmailHtml(() => bookingReviewApprovedPaymentLinkTemplate({ ...params, payUrl }, format)),
    bookingContext: bookingOwnerEmailContext(params.bookingId, null),
    templateName: "booking-review-approved-payment-link",
    templateData: {
      firstName: params.firstName,
      approvalNote: params.approvalNote,
      adminNotesLine: composeOptionalEmailLine("Note from admin", params.adminNotes),
      payUrl,
      checkIn: emailCalendarDay(params.checkIn),
      checkOut: emailCalendarDay(params.checkOut),
      guestCount: params.guestCount,
      amountDue: formatMoneyCents(params.amountDueCents, format),
      expiresAt: emailClubDateTime(params.expiresAt),
    },
  });
}

export async function sendBookingRequestApprovedEmail(params: {
  // Booking this message belongs to (#2258). Explicit union: pass the real
  // booking id so the per-booking "No emails" switch can withhold this message,
  // or `"none"` when the flow genuinely has no booking yet.
  bookingContext: BookingEmailSourceContext;
  email: string;
  firstName: string;
  token: string;
  checkIn: Date;
  checkOut: Date;
  guestCount: number;
  /** The booking's price: the `{{price}}` token, never what is owed. */
  priceCents: number;
  /**
   * What the pay link asks for (#4058, `INV-PAY-119`): the `{{amountDue}}`
   * token and the "Amount due" row. Read through `readBookingAmountOwed`.
   */
  amountDueCents: number;
  /**
   * The booking the email is about. The email shows its short reference
   * (`formatBookingReference`), as every member email does, never the raw id (#5407).
   */
  bookingId: string;
  expiresAt: Date;
  // Lodge the request is for (multi-lodge): overlays that lodge's
  // identity via prepareEmailMessage; null keeps club-wide identity.
  lodgeId?: string | null;
},
  format: ClubFormat,
): Promise<EmailSendOutcome> {
  const payUrl = buildTokenLink("pay", params.token);

  // Return the send outcome so callers can tell a delivered email from a
  // suppressed one (F25, #1885) instead of assuming the mail went out.
  return sendEmail({
    to: params.email,
    lodgeId: params.lodgeId,
    subject: `Your booking request has been approved — ${CLUB_NAME}`,
    html: await renderEmailHtml(() => bookingRequestApprovedTemplate({
      firstName: params.firstName,
      payUrl,
      checkIn: params.checkIn,
      checkOut: params.checkOut,
      guestCount: params.guestCount,
      amountDueCents: params.amountDueCents,
      expiresAt: params.expiresAt,
    }, format)),
    bookingContext: classifyBookingOwnerContext(params.bookingContext),
    templateName: "booking-request-approved",
    templateData: {
      firstName: params.firstName,
      payUrl,
      checkIn: emailCalendarDay(params.checkIn),
      checkOut: emailCalendarDay(params.checkOut),
      guestCount: params.guestCount,
      priceCents: params.priceCents,
      price: formatMoneyCents(params.priceCents, format),
      amountDueCents: params.amountDueCents,
      amountDue: formatMoneyCents(params.amountDueCents, format),
      bookingReference: formatBookingReference(params.bookingId),
      // PERSISTED zone, matching the HTML body two blocks up (#2870, CT-4).
      // A saved body override re-renders the WHOLE email from this object
      // (`email-message-renderer.ts` -> `prepareEmailMessage`), and the shipped
      // default body for this template already contains `{{expiresAt}}` — so
      // `formatNZDateTime` here spelled the payment deadline in the CONTAINER's
      // zone for any club that has edited the wording, while the default body
      // spelled the same instant in the club's. On a divergent deployment those
      // two readings named different times, and in the club-behind direction a
      // different DAY. `emailClubDateTime` is the same accessor the default body
      // uses, so the override and the default can no longer disagree.
      expiresAt: emailClubDateTime(params.expiresAt),
    },
  });
}

export async function sendBookingRequestQuoteAcceptedEmail(params: {
  bookingContext: BookingEmailSourceContext;
  email: string;
  firstName: string;
  checkIn: Date;
  checkOut: Date;
  guestCount: number;
  priceCents: number;
  lodgeId?: string | null;
}, format: ClubFormat): Promise<EmailSendOutcome> {
  return sendEmail({
    to: params.email,
    lodgeId: params.lodgeId,
    subject: `Quote accepted — awaiting booking team review — ${CLUB_NAME}`,
    html: await renderEmailHtml(() => bookingRequestQuoteAcceptedTemplate(params, format)),
    bookingContext: classifyBookingOwnerContext(params.bookingContext),
    templateName: "booking-request-quote-accepted",
    templateData: {
      firstName: params.firstName,
      checkIn: emailCalendarDay(params.checkIn),
      checkOut: emailCalendarDay(params.checkOut),
      guestCount: params.guestCount,
      priceCents: params.priceCents,
      price: formatMoneyCents(params.priceCents, format),
    },
  });
}

/**
 * Split-booking guest-portion payment link (#1967). Emails the member a secure
 * `/pay/<token>` link so they can settle their non-member guests' portion when
 * the split child reached its hold deadline with no card on file. Returns the
 * send outcome so callers can distinguish a delivered email from a suppressed
 * one (F25, #1885).
 */
export async function sendSplitGuestPaymentLinkEmail(params: {
  // Booking this message belongs to (#2258). Explicit union: pass the real
  // booking id so the per-booking "No emails" switch can withhold this message,
  // or `"none"` when the flow genuinely has no booking yet.
  bookingContext: BookingEmailSourceContext;
  email: string;
  firstName: string;
  token: string;
  checkIn: Date;
  checkOut: Date;
  guestCount: number;
  /** The booking's price: the `{{price}}` token, never what is owed. */
  priceCents: number;
  /**
   * What the pay link asks for (#4058, `INV-PAY-119`): the `{{amountDue}}`
   * token and the "Amount due" row. Read through `readBookingAmountOwed`.
   */
  amountDueCents: number;
  /**
   * The booking the email is about. The email shows its short reference
   * (`formatBookingReference`), as every member email does, never the raw id (#5407).
   */
  bookingId: string;
  expiresAt: Date;
  lodgeId?: string | null;
  /** #5433: an owed notice's event key; the email's `EmailLog` row is then durable, so a later run cannot send it twice. */
  idempotencyKey?: string;
},
  format: ClubFormat,
): Promise<EmailSendOutcome> {
  const payUrl = buildTokenLink("pay", params.token);

  return sendEmail({
    to: params.email,
    lodgeId: params.lodgeId,
    subject: `Pay for your guests to confirm their place — ${CLUB_NAME}`,
    html: await renderEmailHtml(() => splitGuestPaymentLinkTemplate({
      firstName: params.firstName,
      payUrl,
      checkIn: params.checkIn,
      checkOut: params.checkOut,
      guestCount: params.guestCount,
      amountDueCents: params.amountDueCents,
      expiresAt: params.expiresAt,
    }, format)),
    bookingContext: classifyBookingOwnerContext(params.bookingContext),
    templateName: SPLIT_GUEST_PAYMENT_LINK_TEMPLATE,
    templateData: {
      firstName: params.firstName,
      payUrl,
      checkIn: emailCalendarDay(params.checkIn),
      checkOut: emailCalendarDay(params.checkOut),
      guestCount: params.guestCount,
      priceCents: params.priceCents,
      price: formatMoneyCents(params.priceCents, format),
      amountDueCents: params.amountDueCents,
      amountDue: formatMoneyCents(params.amountDueCents, format),
      bookingReference: formatBookingReference(params.bookingId),
      // PERSISTED zone — see the identical note on `booking-request-approved`
      // above. Same value, same override branch, same defect.
      expiresAt: emailClubDateTime(params.expiresAt),
    },
    idempotencyKey: params.idempotencyKey,
  });
}

export async function sendBookingRequestQuoteEmail(params: {
  // Booking this message belongs to (#2258). Explicit union: pass the real
  // booking id so the per-booking "No emails" switch can withhold this message,
  // or `"none"` when the flow genuinely has no booking yet.
  bookingContext: BookingEmailSourceContext;
  email: string;
  firstName: string;
  token: string;
  checkIn: Date;
  checkOut: Date;
  guestCount: number;
  requestType: string;
  schoolName?: string | null;
  options: Array<{ label: string; totalCents: number }>;
  message?: string | null;
  expiresAt: Date;
  isReminder?: boolean;
  // Lodge the request is for (multi-lodge): overlays that lodge's
  // identity via prepareEmailMessage; null keeps club-wide identity.
  lodgeId?: string | null;
},
  format: ClubFormat,
) {
  const respondUrl = buildTokenLink("booking-request-respond", params.token);

  // RETURNS the mailer's outcome (#3035). It used to swallow it, so both callers
  // recorded a `success` audit row and told an officer the quote had gone out
  // when the environment-safety boundary had held it back. Both now inspect it.
  return sendEmail({
    to: params.email,
    lodgeId: params.lodgeId,
    subject: params.isReminder
      ? `Reminder: your booking quote expires soon — ${CLUB_NAME}`
      : `Your booking quote is ready — ${CLUB_NAME}`,
    html: await renderEmailHtml(() => bookingRequestQuoteTemplate({
      firstName: params.firstName,
      respondUrl,
      checkIn: params.checkIn,
      checkOut: params.checkOut,
      guestCount: params.guestCount,
      options: params.options,
      message: params.message,
      expiresAt: params.expiresAt,
      schoolName: params.schoolName,
      isReminder: params.isReminder,
    }, format)),
    bookingContext: classifyBookingOwnerContext(params.bookingContext),
    templateName: "booking-request-quote",
    templateData: {
      firstName: params.firstName,
      respondUrl,
      checkIn: emailCalendarDay(params.checkIn),
      checkOut: emailCalendarDay(params.checkOut),
      guestCount: params.guestCount,
      requestType: params.requestType,
      schoolName: params.schoolName ?? "",
      quoteOptions: params.options
        .map((option) => `${option.label}: ${formatMoneyCents(option.totalCents, format)}`)
        .join("\n"),
      expiresAt: emailClubDateTime(params.expiresAt),
    },
  });
}

export async function sendBookingRequestDeclinedEmail(params: {
  // Booking this message belongs to (#2258). Explicit union: pass the real
  // booking id so the per-booking "No emails" switch can withhold this message,
  // or `"none"` when the flow genuinely has no booking yet.
  bookingContext: BookingEmailSourceContext;
  email: string;
  firstName: string;
  checkIn: Date;
  checkOut: Date;
  reason?: string | null;
  // Lodge the request is for (multi-lodge): overlays that lodge's
  // identity via prepareEmailMessage; null keeps club-wide identity.
  lodgeId?: string | null;
}) {
  await sendEmail({
    to: params.email,
    lodgeId: params.lodgeId,
    subject: `Update on your booking request — ${CLUB_NAME}`,
    html: await renderEmailHtml(() => bookingRequestDeclinedTemplate({
      firstName: params.firstName,
      checkIn: params.checkIn,
      checkOut: params.checkOut,
      reason: params.reason,
    })),
    bookingContext: classifyBookingOwnerContext(params.bookingContext),
    templateName: "booking-request-declined",
    templateData: {
      firstName: params.firstName,
      checkIn: emailCalendarDay(params.checkIn),
      checkOut: emailCalendarDay(params.checkOut),
      reason: params.reason ?? "",
      // #2268: pre-composed optional line — a decline with no note must not
      // print a dangling "Note:".
      reasonNote: composeOptionalEmailLine("Note", params.reason),
    },
  });
}

/**
 * #2012 — member-facing terminal notice that the booking created from their
 * approved public booking request (#707) was released because it stayed unpaid
 * up to the check-in day. Distinct from sendBookingRequestDeclinedEmail (which
 * says the club could not accommodate the request): the request WAS approved
 * and priced, so this only reports the lapsed payment window and reassures
 * nothing was charged.
 */
export async function sendBookingRequestPaymentExpiredEmail(params: {
  // Booking this message belongs to (#2258). Explicit union: pass the real
  // booking id so the per-booking "No emails" switch can withhold this message,
  // or `"none"` when the flow genuinely has no booking yet.
  bookingContext: BookingEmailSourceContext;
  email: string;
  firstName: string;
  checkIn: Date;
  checkOut: Date;
  // Lodge the request is for (multi-lodge): overlays that lodge's
  // identity via prepareEmailMessage; null keeps club-wide identity.
  lodgeId?: string | null;
  /** #5433: an owed notice's event key; the email's `EmailLog` row is then durable, so a later run cannot send it twice. */
  idempotencyKey?: string;
}) {
  await sendEmail({
    to: params.email,
    lodgeId: params.lodgeId,
    subject: `Your booking was released — payment not received — ${CLUB_NAME}`,
    html: await renderEmailHtml(() => bookingRequestPaymentExpiredTemplate({
      firstName: params.firstName,
      checkIn: params.checkIn,
      checkOut: params.checkOut,
    })),
    bookingContext: classifyBookingOwnerContext(params.bookingContext),
    templateName: BOOKING_REQUEST_PAYMENT_EXPIRED_TEMPLATE,
    templateData: {
      firstName: params.firstName,
      checkIn: emailCalendarDay(params.checkIn),
      checkOut: emailCalendarDay(params.checkOut),
    },
    idempotencyKey: params.idempotencyKey,
  });
}

/**
 * School attendee confirmation prompt (#1101): tokenized link, rotated on
 * every send, where the school contact renames placeholder attendees and
 * confirms the list before check-in.
 */
export async function sendSchoolAttendeeConfirmationEmail(params: {
  // Booking this message belongs to (#2258). Explicit union: pass the real
  // booking id so the per-booking "No emails" switch can withhold this message,
  // or `"none"` when the flow genuinely has no booking yet.
  bookingContext: BookingEmailSourceContext;
  email: string;
  firstName: string;
  schoolName: string | null;
  token: string;
  checkIn: Date;
  checkOut: Date;
  guestCount: number;
  isReminder: boolean;
}) {
  const confirmUrl = buildTokenLink("school-attendee-confirm", params.token);

  await sendEmail({
    to: params.email,
    subject: params.isReminder
      ? `Reminder: confirm your attendee list — ${CLUB_NAME}`
      : `Confirm your attendee list — ${CLUB_NAME}`,
    html: await renderEmailHtml(() => schoolAttendeeConfirmationTemplate({
      firstName: params.firstName,
      schoolName: params.schoolName,
      confirmUrl,
      checkIn: params.checkIn,
      checkOut: params.checkOut,
      guestCount: params.guestCount,
      isReminder: params.isReminder,
    })),
    bookingContext: classifyBookingOwnerContext(params.bookingContext),
    templateName: "school-attendee-confirmation",
    templateData: {
      firstName: params.firstName,
      confirmUrl,
      // #2268: the same fallback the hand-built HTML uses, applied here so the
      // flat body's "{{schoolName}}'s stay" is never orphaned as "'s stay"
      // when the booking records no school name.
      schoolName: params.schoolName ?? "your school group",
      checkIn: emailCalendarDay(params.checkIn),
      checkOut: emailCalendarDay(params.checkOut),
      guestCount: params.guestCount,
      isReminder: params.isReminder,
    },
  });
}
