/**
 * ALP-1198 (`INV-INT-058`): what "Resolve (fixed in Xero)" says about a booking
 * invoice, or a change's extra invoice, that Xero never answered for. Client-safe:
 * the resolve modules and the Xero operations panel's dialog both read it.
 */
import { HAND_MADE_DOCUMENT_CHECKS } from "@/lib/bank-refund-void-follow-up-copy";
import { EXAMPLE_INVOICE_NUMBER } from "@/lib/xero-resolve-reversal-copy";
import { VOIDED_INVOICE_RETRY_STEP } from "@/lib/xero-unanswered-exit";

/** Which invoice a row asks for: a booking's own, or the extra one for a change. */
export type ResolveInvoiceAsk = "booking" | "extra";

export const RESOLVE_INVOICE_NOT_ASKED_MESSAGE = "This Xero operation does not ask for an invoice number. Reload it and check before resolving.";
export const RESOLVE_INVOICE_CHANGED_MESSAGE = "This Xero operation changed while the invoice was being checked. Nothing was recorded. Reload it and check Xero before resolving.";
export const RESOLVE_INVOICE_BUSY_MESSAGE = "This payment is being updated right now, so nothing was recorded. Try again in a minute.";

const typeItsNumber = `type its number (for example ${EXAMPLE_INVOICE_NUMBER})`;

export const RESOLVE_BOOKING_INVOICE_NUMBER_REQUIRED_MESSAGE = `Xero never answered when the app sent this booking's invoice. If the invoice is in Xero, ${typeItsNumber}, so the app can match the member's payment to it. If it is not there, press Retry in background instead.`;
export const RESOLVE_EXTRA_INVOICE_ANSWER_REQUIRED_MESSAGE = `Xero never answered when the app sent this extra invoice. If it is in Xero, ${typeItsNumber}, so the app can match the member's payment to it. If the change was billed another way, say so. If it was not billed at all, follow the steps on its row first.`;
export const RESOLVE_EXTRA_INVOICE_ONE_ANSWER_MESSAGE = "Give the invoice's number, or say the change was billed another way, not both.";

/** An unanswered row that stored no request: nothing says what its invoice should come to. */
export const RESOLVE_INVOICE_NO_REQUEST_MESSAGE = `The app kept no copy of what it sent, so it cannot check the invoice's amount. If Xero made an invoice for it, void it there. ${VOIDED_INVOICE_RETRY_STEP}`;
/** A booking that needs no invoice of its own: linking one would bill it twice. */
export const RESOLVE_BOOKING_INVOICE_NOT_OWED_MESSAGE = "This booking was settled another way, so it needs no Xero invoice of its own. If one is there, void it in Xero. Then press Retry in background: the app closes this operation and sends nothing.";

export const bookingInvoiceAlreadyLinkedMessage = (invoiceNumber: string | null) => `This booking already has ${invoiceNumber ? `invoice ${invoiceNumber}` : "an invoice"} on record, so another number cannot be recorded for it. Void the extra invoice in Xero if there are two.`;
export const bookingInvoiceAlreadyNamedMessage = (invoiceNumber: string | null) => `The app already has the number of this booking's invoice${invoiceNumber ? `, ${invoiceNumber}` : ""}. Press Retry in background to finish linking it.`;
export const invoiceUsedElsewhereMessage = (invoiceNumber: string) => `Invoice ${invoiceNumber} is already recorded here for something else, so it cannot also be this one. Check the number.`;

export const bookingInvoiceBeingLinkedMessage = (invoiceNumber: string) => `Invoice ${invoiceNumber} is recorded as this booking's invoice. The app is now linking it, and picks up any payment already on it. This operation leaves the failure list once that is done.`;
export const bookingInvoiceLinkWaitsMessage = (invoiceNumber: string) => `Invoice ${invoiceNumber} is recorded as this booking's invoice, but the app could not start linking it. Press Retry in background on this operation to finish.`;
export const extraInvoiceLinkedMessage = (invoiceNumber: string) => `Invoice ${invoiceNumber} is linked to this booking change, and the app will match payments to it. The app sent the member no notice of it, so send it from Xero if they have not had it.`;
/** Linked, but what is already paid on it could not be read. */
export const extraInvoiceLinkedUnreadMessage = (invoiceNumber: string) => `${extraInvoiceLinkedMessage(invoiceNumber)} The app could not read whether it is paid yet. If it is, replay its notice under Inbound Events.`;
export const RESOLVE_EXTRA_INVOICE_OTHER_WAY_MESSAGE = "Recorded: this change was billed another way. The app sends no invoice for it, and matches no payment for it.";

/** Why the dialog asks. `amount` is formatted; null where the app kept no copy of what it sent. */
export const resolveInvoiceQuestionContext = (ask: ResolveInvoiceAsk, amount: string | null): string =>
  ask === "booking"
    ? `Xero never answered when the app sent this booking's ${amount ? `${amount} ` : ""}invoice. Look for it in Xero and give its number. The app links it, and picks up any payment on it. If it is not in Xero, cancel this and press Retry in background.`
    : `Xero never answered when the app sent this ${amount ? `${amount} ` : ""}extra invoice for a booking change. Look for it in Xero first. If it is not there and the change is not billed, cancel this and follow the steps on the row.`;

/** What the invoice must be. */
export const resolveInvoiceNumberHelp = (amount: string | null) =>
  amount ? `It must be for exactly ${amount}, and approved or paid. The app checks its ${HAND_MADE_DOCUMENT_CHECKS}.` : "The app kept no copy of what it sent, so it cannot check a number here.";

export const RESOLVE_EXTRA_INVOICE_ANSWERS = {
  found: { label: "It is in Xero" },
  "another-way": { label: "The change was billed another way", help: "For example on another invoice, or the club decided not to charge it. The app matches no payment for this change afterwards." },
} as const;
