/**
 * ALP-1198, ALP-1295 (`INV-INT-058`): what "Resolve (fixed in Xero)" says about a
 * failed booking invoice, or a change's failed extra invoice, whether or not Xero
 * answered. Client-safe: the resolve modules and the Xero operations panel's
 * dialog both read it.
 */
import { HAND_MADE_DOCUMENT_CHECKS } from "@/lib/bank-refund-void-follow-up-copy";
import { EXAMPLE_INVOICE_NUMBER } from "@/lib/xero-resolve-reversal-copy";

/**
 * What a row asks for. `booking`: the number of a booking's own invoice, and only
 * that, because Xero may have one. `booking-or-none`: its number, or that no
 * invoice of its own is owed. `extra`: the number of a change's extra invoice, or
 * that the change was billed another way.
 */
export type ResolveInvoiceAsk = "booking" | "booking-or-none" | "extra";

export const RESOLVE_INVOICE_NOT_ASKED_MESSAGE = "This Xero operation does not ask for an invoice number. Reload it and check before resolving.";
export const RESOLVE_INVOICE_CHANGED_MESSAGE = "This Xero operation changed while the invoice was being checked. Nothing was recorded. Reload it and check Xero before resolving.";
export const RESOLVE_INVOICE_BUSY_MESSAGE = "This payment is being updated right now, so nothing was recorded. Try again in a minute.";
export const RESOLVE_INVOICE_ONE_ANSWER_MESSAGE = "Give the invoice's number or the other answer, not both.";

const typeItsNumber = `type its number (for example ${EXAMPLE_INVOICE_NUMBER})`;

/** Each ask's refusal of a resolve that gives no answer, or one the row does not take. */
export const RESOLVE_INVOICE_ANSWER_REQUIRED_MESSAGES: Record<ResolveInvoiceAsk, string> = {
  booking: `Xero never answered when the app sent this booking's invoice. If the invoice is in Xero, ${typeItsNumber}, so the app can match the member's payment to it. If it is not there, press Retry in background instead.`,
  "booking-or-none": `The app has not linked this booking to an invoice. If one is in Xero, ${typeItsNumber}, so the app can match the member's payment to it. If the booking needs no invoice, or was billed another way, say so.`,
  extra: `The app has no record of this extra invoice. If it is in Xero, ${typeItsNumber}, so the app can match the member's payment to it. If the change was billed another way, say so. If it was not billed at all, follow the steps on its row first.`,
};

/** An extra invoice whose queued request is gone: nothing says what it should come to. */
export const RESOLVE_INVOICE_NO_REQUEST_MESSAGE = "The app kept no copy of what this extra invoice should bill, so it cannot check the number. If the change is billed in full in Xero, say it was billed another way. The app then matches no payment for it, so look for the payment in Xero yourself.";
/** A booking that needs no invoice of its own: linking one would bill it twice. */
export const RESOLVE_BOOKING_INVOICE_NOT_OWED_MESSAGE = "This booking was settled another way, so it needs no Xero invoice of its own. If one is there, void it in Xero. Then press Retry in background: the app closes this operation and sends nothing.";
/** The same where Resolve takes that answer. Its row may be non-replayable, so no Retry is named. */
export const RESOLVE_BOOKING_INVOICE_NOT_OWED_SAY_SO_MESSAGE = "This booking was settled another way, so it needs no Xero invoice of its own. If one is there, void it in Xero. Then resolve this again and say that no invoice is needed.";

export const bookingInvoiceAlreadyLinkedMessage = (invoiceNumber: string | null) => `This booking already has ${invoiceNumber ? `invoice ${invoiceNumber}` : "an invoice"} on record, so another number cannot be recorded for it. Void the extra invoice in Xero if there are two.`;
export const bookingInvoiceAlreadyNamedMessage = (invoiceNumber: string | null) => `The app already has the number of this booking's invoice${invoiceNumber ? `, ${invoiceNumber}` : ""}. Press Retry in background to finish linking it.`;
/** The row names an invoice, and the number given is not that one's. */
export const bookingInvoiceIsAnotherMessage = (invoiceNumber: string | null) => `The app already knows this booking's invoice${invoiceNumber ? `, ${invoiceNumber}` : ""}, so it did not record another. Give that one's number. If the other is the right one, void ${invoiceNumber ?? "the first"} in Xero, then give the other's number again.`;
export const invoiceUsedElsewhereMessage = (invoiceNumber: string) => `Invoice ${invoiceNumber} is already recorded here for something else, so it cannot also be this one. Check the number.`;

export const bookingInvoiceBeingLinkedMessage = (invoiceNumber: string) => `Invoice ${invoiceNumber} is recorded as this booking's invoice. The app is now linking it, and picks up any payment already on it. This operation leaves the failure list once that is done.`;
export const bookingInvoiceLinkWaitsMessage = (invoiceNumber: string) => `Invoice ${invoiceNumber} is recorded as this booking's invoice, but the app could not start linking it. Press Retry in background on this operation to finish.`;
export const RESOLVE_BOOKING_INVOICE_NONE_MESSAGE = "Recorded: this booking needs no invoice of its own. The app queues no new one by itself, and matches no payment in Xero to this booking. If Xero Operations lists another failed invoice for this booking, resolve it the same way: Retry on it would send that invoice.";
export const extraInvoiceLinkedMessage = (invoiceNumber: string) => `Invoice ${invoiceNumber} is linked to this booking change, and the app will match payments to it. The app sent the member no notice of it, so send it from Xero if they have not had it.`;
/** Linked, but what is already paid on it could not be read. */
export const extraInvoiceLinkedUnreadMessage = (invoiceNumber: string) => `${extraInvoiceLinkedMessage(invoiceNumber)} The app could not read whether it is paid yet. If it is, replay its notice under Inbound Events.`;
export const RESOLVE_EXTRA_INVOICE_OTHER_WAY_MESSAGE = "Recorded: this change was billed another way. The app sends no invoice for it, and matches no payment for it.";

const FOUND = "It is in Xero";

/** The dialog for each ask. `context` is why it asks; `amount` is formatted, or null where the row holds no amount; `known` is the number of an invoice the row already names. `other` is the answer beside the number, where one is taken. */
export const RESOLVE_INVOICE_QUESTIONS: Record<ResolveInvoiceAsk, { title: string; context: (amount: string | null, known: string | null) => string; numberHelpWithoutAmount: string; other: { label: string; help: string } | null }> = {
  booking: {
    title: "Which invoice is this booking's?",
    context: (amount) => `Xero never answered when the app sent this booking's ${amount ? `${amount} ` : ""}invoice. Look for it in Xero and give its number. The app links it, and picks up any payment on it. If it is not in Xero, cancel this and press Retry in background.`,
    numberHelpWithoutAmount: "It must be for exactly what the booking is worth now, and approved or paid.",
    other: null,
  },
  "booking-or-none": {
    title: "Which invoice is this booking's?",
    context: (amount, known) => `${known ? `The app made or was told of invoice ${known} for this booking, but has not linked it. If it is in Xero` : `The app has no record of this booking's ${amount ? `${amount} ` : ""}invoice. If one is in Xero`}, give its number. The app links it, and picks up any payment on it. If the booking still needs an invoice, cancel this first.`,
    numberHelpWithoutAmount: "It must be for exactly what the booking is worth now, and approved or paid.",
    other: {
      label: "No invoice is needed, or it was billed another way",
      help: "The app then matches no payment in Xero to this booking. If the booking is unpaid and its beds are held for a bank transfer, that hold still runs out.",
    },
  },
  extra: {
    title: "Where was this change billed?",
    context: (amount) => `The app has no record of this ${amount ? `${amount} ` : ""}extra invoice for a booking change. Look for it in Xero first. If it is not there and the change is not billed, cancel this and follow the steps on the row.`,
    numberHelpWithoutAmount: "It must be for exactly what this change was to bill, and approved or paid.",
    other: { label: "The change was billed another way", help: "For example on another invoice, or the club decided not to charge it. The app matches no payment for this change afterwards." },
  },
};

/** What the invoice must be. */
export const resolveInvoiceNumberHelp = (ask: ResolveInvoiceAsk, amount: string | null, acceptsCurrentWorth = false) =>
  `${amount ? `It must be for exactly ${amount}${acceptsCurrentWorth ? " or what the booking is worth now" : ""}, and approved or paid.` : RESOLVE_INVOICE_QUESTIONS[ask].numberHelpWithoutAmount} The app checks its ${HAND_MADE_DOCUMENT_CHECKS}.`;

/** The answers to choose between, or undefined where only the number is taken. */
export function resolveInvoiceChoices(ask: ResolveInvoiceAsk, numberHelp: string) {
  const { other } = RESOLVE_INVOICE_QUESTIONS[ask];
  return other ? ([{ gives: "number", label: FOUND, help: numberHelp }, { gives: "other", ...other }] as const) : undefined;
}
