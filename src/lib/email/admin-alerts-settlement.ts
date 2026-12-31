/**
 * #3638: the admin alert for a booking a card payment settled and Xero then
 * reported paid as well, #3979's for a bank transfer whose recorded amount
 * needs checking, and ALP-1131's for bank transfer money on a cancelled
 * booking's invoice. Split from `admin-alerts-finance.ts` by size; the barrel
 * (`./admin-alerts`) re-exports them with the rest of the family.
 */
import { adminSecondInstrumentSettlementConflictTemplate } from "@/lib/email-templates/admin-finance";
import { adminBankTransferSettlementFigureTemplate } from "@/lib/email-templates/admin-bank-transfer-settlement";
import { adminLateCashAfterCancelTemplate } from "@/lib/email-templates/admin-late-cash-after-cancel";
import { type LateCashAfterCancelAmounts, lateCashAfterCancelNote } from "@/lib/late-cash-after-cancel-note";
import { adminBankRefundHeldTemplate } from "@/lib/email-templates/admin-bank-refund-held";
import { heldRefundNote } from "@/lib/bank-refund-held-note";
import { type RefundOnRecord, refundOnRecordPhrase } from "@/lib/refunds-on-record-words";
import { adminDuplicateCaptureKeptTemplate } from "@/lib/email-templates/admin-duplicate-capture-kept";
import { adminSupersededCaptureRefusedTemplate } from "@/lib/email-templates/admin-superseded-capture-refused";
import { supersededCaptureRefusedAction, supersededCaptureRefusedParagraph } from "@/lib/superseded-capture-refused-note";
import {
  duplicateCaptureKeptAction,
  duplicateCaptureKeptParagraph,
  type CancellationRefundNote,
  type DuplicateCaptureKeptReason,
} from "@/lib/duplicate-capture-kept-note";
import { ibSettlementFigureParagraph, type IbSettlementKeptReason } from "@/lib/ib-settlement-figure-note";
import { secondInstrumentConflictOutcomeParagraph } from "../email-message-notes";
import { formatCents as formatMoneyCents } from "@/lib/utils";
import { sendUnmuteableAdminAlert } from "./admin-alerts-shared";
import { stampXeroOrganisation } from "./admin-alert-xero-links";
import { renderEmailHtml } from "@/lib/email-theme";
import { emailCalendarDay, emailClubDate } from "@/lib/email-templates-club-time";
import type { ClubFormat } from "@/lib/club-format";
import { adminHref } from "@/lib/admin-hubs";
import { getAppBaseUrl } from "@/lib/app-url";
import { formatBookingReference } from "@/lib/booking-reference";

/**
 * #3638 (`INV-PAY-102`): a card payment settled the booking and Xero then
 * reported its Internet Banking invoice paid as well — the club may hold the
 * price twice. It first shipped as a generic "Payment Failed" mail through
 * `sendAdminPaymentFailureAlert`, which misdescribed the event (#2761's
 * finding) and let the `adminPaymentFailure` checkbox mute it.
 *
 * ITS OWN SUBJECT, naming the double payment. NOT GATED ON A NOTIFICATION
 * PREFERENCE, and delivery-locked in the registry, through
 * `sendUnmuteableAdminAlert` — the #2774 reasoning: this is the one thing that
 * pulls a person to reconcile money the club may hold twice, and the system
 * refunds nothing on its own. Same audience as its siblings: whoever can edit
 * finance.
 *
 * Repeat sends are throttled by the caller with a cross-instance AlertCooldown
 * claim keyed on (payment, invoice). #2262's sibling alert
 * (`sendAdminManualSettlementConflictAlert`) is unchanged: its registry entry
 * records a deliberate decision not to lock it.
 */
export async function sendAdminSecondInstrumentSettlementConflictAlert(data: {
  memberName: string;
  checkIn: Date;
  checkOut: Date;
  bookingId: string;
  bookingStatus: string;
  conflictKind: "settled" | "cancelledAfterCard" | "cancelledAfterRefund";
  invoiceAmountCents: number;
  cardHeldCents: number;
  cardPaymentIntentId: string | null;
  xeroInvoiceNumber: string | null;
  xeroInvoiceUrl: string | null;
},
  format: ClubFormat,
) {
  const baseUrl = getAppBaseUrl();
  const reviewUrl = `${baseUrl}${adminHref("payments")}`;
  const bookingUrl = `${baseUrl}/bookings/${data.bookingId}`;
  const xeroInvoiceUrl = await stampXeroOrganisation(data.xeroInvoiceUrl);

  await sendUnmuteableAdminAlert({
    subject: `Booking may have been paid twice — card and Xero: ${data.memberName}`,
    html: await renderEmailHtml(() =>
      adminSecondInstrumentSettlementConflictTemplate(
        { ...data, xeroInvoiceUrl, bookingUrl, reviewUrl },
        format,
      ),
    ),
    templateName: "admin-second-instrument-settlement-conflict",
    templateData: {
      memberName: data.memberName,
      checkIn: emailCalendarDay(data.checkIn),
      checkOut: emailCalendarDay(data.checkOut),
      bookingId: data.bookingId,
      status: data.bookingStatus,
      amount: formatMoneyCents(data.invoiceAmountCents, format),
      paidAmount: formatMoneyCents(data.cardHeldCents, format),
      paymentIntentId: data.cardPaymentIntentId ?? "",
      xeroInvoiceNumber: data.xeroInvoiceNumber ?? "",
      xeroObjectUrl: xeroInvoiceUrl ?? "",
      bookingUrl,
      reviewUrl,
      // The same sentence the hand-built HTML renders, so an admin's saved
      // default cannot describe the other case (#2268 convention).
      secondInstrumentConflictNote: secondInstrumentConflictOutcomeParagraph(
        data.conflictKind,
      ),
    },
    requirement: { area: "finance", level: "edit" },
  });
}

/**
 * #3979 (`INV-PAY-125`): the inbound settle recorded a bank transfer but kept
 * the stored figure instead of the invoice's cash, or the cash is not what the
 * booking owes; or (#5561, `INV-PAY-180`) a credit note that stopped counting
 * left it above the booking. It first shipped through `sendAdminPaymentFailureAlert`
 * ("Payment Failed"), which misdescribed it and let the `adminPaymentFailure`
 * checkbox mute it. ITS OWN SUBJECT, NOT GATED ON A NOTIFICATION PREFERENCE and
 * delivery-locked in the registry, through `sendUnmuteableAdminAlert`, as #3638's
 * sibling above: a wrong recorded figure sizes every later refund and credit,
 * and this mail is what pulls a person to check it. Same audience: whoever can
 * edit finance. Sent once per marker by the caller
 * (`raiseCashSettlementAlert`).
 */
export async function sendAdminBankTransferSettlementFigureAlert(data: {
  memberName: string;
  checkIn: Date;
  checkOut: Date;
  bookingId: string;
  keptReason: IbSettlementKeptReason | null;
  owed: "overpaid" | "underpaid" | null;
  hasSupplementaryInvoice: boolean;
  recordedCents: number;
  cashCents: number | null;
  owedCents: number | null;
  /** #5561 (`INV-PAY-180`): what a credit note that stopped counting left above the booking. */
  uncountedExcessCents: number | null;
  /** #5561: the most this and an alert already emailed can be about together, where they may share money. */
  uncountedWithEarlierAlertsCents: number | null;
  /** #5561: all the paid cancel kept above the price, on an ask it wrote: that can include what a policy kept on an earlier edit. */
  uncountedKeptAboveCents: number | null;
  xeroInvoiceNumber: string | null;
  xeroInvoiceUrl: string | null;
},
  format: ClubFormat,
) {
  const baseUrl = getAppBaseUrl();
  const reviewUrl = `${baseUrl}${adminHref("payments")}`;
  const bookingUrl = `${baseUrl}/bookings/${data.bookingId}`;
  const xeroInvoiceUrl = await stampXeroOrganisation(data.xeroInvoiceUrl);

  return sendUnmuteableAdminAlert({
    subject: `Bank transfer amount needs checking: ${data.memberName}`,
    html: await renderEmailHtml(() =>
      adminBankTransferSettlementFigureTemplate({ ...data, xeroInvoiceUrl, bookingUrl, reviewUrl }, format),
    ),
    templateName: "admin-bank-transfer-settlement-figure",
    templateData: {
      memberName: data.memberName,
      checkIn: emailCalendarDay(data.checkIn),
      checkOut: emailCalendarDay(data.checkOut),
      bookingId: data.bookingId,
      amount: formatMoneyCents(data.recordedCents, format),
      paidAmount: data.cashCents === null ? "check in Xero" : formatMoneyCents(data.cashCents, format),
      amountOwing: data.owedCents === null ? "as recorded" : formatMoneyCents(data.owedCents, format),
      xeroInvoiceNumber: data.xeroInvoiceNumber ?? "",
      xeroObjectUrl: xeroInvoiceUrl ?? "",
      bookingUrl,
      reviewUrl,
      settlementFigureNote: ibSettlementFigureParagraph({
        keptReason: data.keptReason,
        owed: data.owed,
        hasSupplementaryInvoice: data.hasSupplementaryInvoice,
        uncountedExcess: data.uncountedExcessCents ? formatMoneyCents(data.uncountedExcessCents, format) : null,
        uncountedWithEarlierAlerts: data.uncountedWithEarlierAlertsCents ? formatMoneyCents(data.uncountedWithEarlierAlertsCents, format) : null,
        uncountedKeptAbove: data.uncountedKeptAboveCents ? formatMoneyCents(data.uncountedKeptAboveCents, format) : null,
      }),
    },
    requirement: { area: "finance", level: "edit" },
  });
}

/**
 * ALP-1131 (`INV-PAY-184`): a cancelled booking's Xero invoice holds more bank
 * transfer money than the app's receipts, and the app can't tell how much was
 * paid before the cancel, so it raised no task and credited nothing; or
 * (ALP-1136) some of that money rests on a refund task closed as raised in
 * error, and the invoice's payments may have changed since. It first
 * went out through `sendAdminPaymentFailureAlert` ("Payment Failed"), which
 * misdescribed it and let the `adminPaymentFailure` checkbox mute it. ITS OWN
 * SUBJECT, NOT GATED ON A NOTIFICATION PREFERENCE and delivery-locked in the
 * registry, through `sendUnmuteableAdminAlert`, as its siblings here: no board
 * lists this money, so this mail is what pulls a person to it. Same audience:
 * whoever can edit finance. Sent once per marker by the caller
 * (`owed-marker-alerts.ts`), which owns the retry when nobody received it.
 */
export async function sendAdminLateCashAfterCancelAlert(data: LateCashAfterCancelAmounts & {
  memberName: string;
  checkIn: Date;
  checkOut: Date;
  bookingId: string;
  xeroInvoiceNumber: string | null;
  xeroInvoiceUrl: string | null;
},
  format: ClubFormat,
) {
  const baseUrl = getAppBaseUrl();
  const reviewUrl = `${baseUrl}${adminHref("payments")}`;
  const bookingUrl = `${baseUrl}/bookings/${data.bookingId}`;
  const xeroInvoiceUrl = await stampXeroOrganisation(data.xeroInvoiceUrl);

  return sendUnmuteableAdminAlert({
    subject: `Money on a cancelled booking's invoice: ${data.memberName}`,
    html: await renderEmailHtml(() =>
      adminLateCashAfterCancelTemplate({ ...data, xeroInvoiceUrl, bookingUrl, reviewUrl }, format),
    ),
    templateName: "admin-late-cash-after-cancel",
    templateData: {
      memberName: data.memberName,
      checkIn: emailCalendarDay(data.checkIn),
      checkOut: emailCalendarDay(data.checkOut),
      bookingReference: formatBookingReference(data.bookingId),
      amount: formatMoneyCents(data.newMoneyCents, format),
      paidAmount: formatMoneyCents(data.invoiceCashCents, format),
      xeroInvoiceNumber: data.xeroInvoiceNumber ?? "unknown",
      xeroObjectUrl: xeroInvoiceUrl ?? "",
      bookingUrl,
      reviewUrl,
      lateCashNote: lateCashAfterCancelNote(data, (cents) => formatMoneyCents(cents, format)),
    },
    requirement: { area: "finance", level: "edit" },
  });
}

/**
 * ALP-1230 (`INV-PAY-195`): a bank transfer refund is on hold, or on the refund
 * list with a check to make first, because a credit note in Xero may be for a
 * refund already made. ITS OWN SUBJECT, NOT GATED ON A NOTIFICATION PREFERENCE
 * and delivery-locked in the registry, through `sendUnmuteableAdminAlert`, as
 * its siblings here: a member waits for the answer. Same audience: whoever can
 * edit finance. Sent once per marker by the caller (`owed-marker-alerts.ts`).
 */
export async function sendAdminBankRefundHeldAlert(data: {
  memberName: string;
  checkIn: Date;
  checkOut: Date;
  bookingId: string;
  held: boolean;
  cents: number;
  notes: ReadonlyArray<{ creditNoteNumber: string | null; cents: number; recordedAt: string | null }>;
  refundRaisedAt: string | null;
  onRecord: readonly RefundOnRecord[];
},
  format: ClubFormat,
) {
  const baseUrl = getAppBaseUrl();
  const reviewUrl = `${baseUrl}${adminHref(data.held ? "refund-requests" : "payments")}`;
  const bookingUrl = `${baseUrl}/bookings/${data.bookingId}`;
  const day = (value: string | null) => (value === null ? null : emailClubDate(new Date(value)));
  const facts = {
    held: data.held,
    amount: formatMoneyCents(data.cents, format),
    notes: data.notes.map((note) => ({ number: note.creditNoteNumber, amount: formatMoneyCents(note.cents, format), recordedOn: day(note.recordedAt) })),
    refundRaisedOn: day(data.refundRaisedAt),
    onRecordAsAt: emailClubDate(new Date()),
    onRecord: data.onRecord.map((refund) => ({ how: refund.how, phrase: refundOnRecordPhrase(refund, { amount: (cents) => formatMoneyCents(cents, format), day: (iso) => emailClubDate(new Date(iso)) }) })),
  };

  return sendUnmuteableAdminAlert({
    subject: `Bank transfer refund to check: ${data.memberName}`,
    html: await renderEmailHtml(() => adminBankRefundHeldTemplate({ ...data, ...facts, bookingUrl, reviewUrl })),
    templateName: "admin-bank-refund-held",
    templateData: {
      memberName: data.memberName,
      checkIn: emailCalendarDay(data.checkIn),
      checkOut: emailCalendarDay(data.checkOut),
      bookingReference: formatBookingReference(data.bookingId),
      amount: formatMoneyCents(data.cents, format),
      bookingUrl,
      reviewUrl,
      heldRefundNote: heldRefundNote(facts),
    },
    requirement: { area: "finance", level: "edit" },
  });
}

/**
 * #4211 (`INV-PAY-043`): the duplicate-capture guard KEPT a card capture on a
 * paid booking - another payment on it still holds money and nothing records
 * which one settled it - so nothing was refunded and a person decides. It first
 * shipped through `sendAdminPaymentFailureAlert` ("Payment Failed"), which
 * misdescribed it and let the `adminPaymentFailure` checkbox and a digest-only
 * delivery mode silence it. ITS OWN SUBJECT, NOT GATED ON A NOTIFICATION
 * PREFERENCE and delivery-locked in the registry, through
 * `sendUnmuteableAdminAlert`, as #3638's sibling above: the system refunds
 * nothing on its own and this mail is the only thing that pulls a person to it.
 * Same audience: whoever can edit finance. Throttled by the caller
 * (`alertCaptureKeptWithoutRecordedSettler`).
 */
export async function sendAdminDuplicateCaptureKeptAlert(data: {
  memberName: string;
  checkIn: Date;
  checkOut: Date;
  bookingId: string;
  reason: DuplicateCaptureKeptReason;
  amountCents: number;
  paymentIntentId: string;
  otherPaymentIntentId: string | null;
  otherHoldsMoney?: boolean;
  cancellationRefund?: CancellationRefundNote | null;
},
  format: ClubFormat,
) {
  const baseUrl = getAppBaseUrl();
  const reviewUrl = `${baseUrl}${adminHref("payments")}`;
  const bookingUrl = `${baseUrl}/bookings/${data.bookingId}`;

  await sendUnmuteableAdminAlert({
    subject: `Booking may have been paid twice — check by hand: ${data.memberName}`,
    html: await renderEmailHtml(() =>
      adminDuplicateCaptureKeptTemplate({ ...data, bookingUrl, reviewUrl }, format),
    ),
    templateName: "admin-duplicate-capture-kept",
    templateData: {
      memberName: data.memberName,
      checkIn: emailCalendarDay(data.checkIn),
      checkOut: emailCalendarDay(data.checkOut),
      bookingId: data.bookingId,
      amount: formatMoneyCents(data.amountCents, format),
      paymentIntentId: data.paymentIntentId,
      bookingUrl,
      reviewUrl,
      // The same sentence the hand-built HTML renders (#2268 convention).
      duplicateCaptureKeptNote: duplicateCaptureKeptParagraph({
        reason: data.reason,
        otherPaymentIntentId: data.otherPaymentIntentId,
        otherHoldsMoney: data.otherHoldsMoney,
        cancellationRefund: data.cancellationRefund,
      }),
      // What to do differs too: with nothing else holding money this payment
      // may be the one paying for the booking (#4211 review).
      duplicateCaptureKeptAction: duplicateCaptureKeptAction({ otherHoldsMoney: data.otherHoldsMoney, reason: data.reason }),
    },
    requirement: { area: "finance", level: "edit" },
  });
}

/**
 * #4300 (`INV-PAY-138`): the settle refused a card capture the superseded
 * machinery owns. It first shipped as the generic "Payment Failed" mail, which
 * misdescribed it and could be muted; now its own template, through
 * `sendUnmuteableAdminAlert` and delivery-locked, for whoever can edit finance.
 * Throttled by the caller (`reportSupersededCaptureRefused`).
 */
export async function sendAdminSupersededCaptureRefusedAlert(data: {
  memberName: string;
  checkIn: Date;
  checkOut: Date;
  bookingId: string;
  bookingCancelled: boolean;
  amountCents: number;
  paymentIntentId: string;
},
  format: ClubFormat,
) {
  const baseUrl = getAppBaseUrl();
  const reviewUrl = `${baseUrl}${adminHref("payments")}`;
  const bookingUrl = `${baseUrl}/bookings/${data.bookingId}`;

  await sendUnmuteableAdminAlert({
    subject: `Card payment on a replaced payment — not applied: ${data.memberName}`,
    html: await renderEmailHtml(() =>
      adminSupersededCaptureRefusedTemplate({ ...data, bookingUrl, reviewUrl }, format),
    ),
    templateName: "admin-superseded-capture-refused",
    templateData: {
      memberName: data.memberName,
      checkIn: emailCalendarDay(data.checkIn),
      checkOut: emailCalendarDay(data.checkOut),
      bookingId: data.bookingId,
      amount: formatMoneyCents(data.amountCents, format),
      paymentIntentId: data.paymentIntentId,
      bookingUrl,
      reviewUrl,
      // The same sentences the hand-built HTML renders (#2268 convention).
      supersededCaptureNote: supersededCaptureRefusedParagraph({ bookingCancelled: data.bookingCancelled }),
      supersededCaptureAction: supersededCaptureRefusedAction({ bookingCancelled: data.bookingCancelled }),
    },
    requirement: { area: "finance", level: "edit" },
  });
}
