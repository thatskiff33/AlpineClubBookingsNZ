/**
 * ALP-1102 (`INV-INT-054`, `INV-PAY-151`): what "Resolve by hand" says about a
 * failed card refund's reversal invoice. Client-safe: the resolve module and
 * the Xero operations panel's dialog both read it.
 */
import { CARD_REFUND_VOIDS_TITLE, HAND_MADE_DOCUMENT_CHECKS } from "@/lib/bank-refund-void-follow-up-copy";

export const EXAMPLE_INVOICE_NUMBER = "INV-0123";

/** Xero's own limit on an invoice number. */
export const HAND_MADE_INVOICE_NUMBER_MAX = 255;

export const RESOLVE_REVERSAL_MADE_LABEL = "I made the invoice in Xero";
export const RESOLVE_REVERSAL_NONE_LABEL = "No invoice was made";

/** What the officer's invoice must be. The app never records its Stripe receipt. */
export const reversalNumberHelp = (amount: string) =>
  `It must be for exactly ${amount} and approved, and paid into the club's Stripe account in Xero. The app checks its ${HAND_MADE_DOCUMENT_CHECKS}.`;

/** The dialog's two answers. `amount` is formatted. */
export function resolveReversalAnswerCopy(amount: string): Record<"made" | "none", { label: string; help: string }> {
  return {
    made: {
      label: RESOLVE_REVERSAL_MADE_LABEL,
      help: reversalNumberHelp(amount),
    },
    none: {
      label: RESOLVE_REVERSAL_NONE_LABEL,
      help: "Look in Xero first, on the member's contact: the app may have made it before this job failed. The refund's credit note then stays counted, unless it has been voided in Xero.",
    },
  };
}

/** Why the dialog asks. */
export function resolveReversalQuestionContext(amount: string): string {
  return `A card refund failed after its credit note reached Xero. This job puts that ${amount} back with an invoice. The app must know whether that invoice was made, or other refunds on the payment can end up with too little credit in Xero.`;
}

/** Under a row that was resolved by hand and still does not say. */
export const RESOLVE_REVERSAL_NOT_STATED_NOTICE = "Resolved by hand, but nobody has said whether its invoice was made in Xero. Refund credit notes on this payment wait on that.";
/** Under a row whose answer was "none": an invoice found since can still be recorded. */
export const RESOLVE_REVERSAL_SAID_NONE_NOTICE = "An officer said no invoice was made in Xero.";
/** The button under either row. */
export const resolvedReversalActionLabel = (saidNoneMade: boolean) => (saidNoneMade ? "Record its invoice" : "Say if it was made");

/** ALP-1160: the button on a row whose every reversal invoice was voided or deleted in Xero. */
export const REPLACE_REVERSAL_LABEL = "Record its replacement";
/** On a finished or part-finished job, beside the voided invoice it made where it names one, once the replacement is on record. */
export const reversalReplacedByLabel = (invoiceNumber: string) => `Replaced by ${invoiceNumber}`;
/** Voided and not made again is not finished while the failed refund's own credit note stands in Xero with nothing against it. With that note voided too, a new invoice would leave Xero short. Never says "voided": a job's own message carries it, and would read as Xero refusing the job. */
export const NO_LIVE_REVERSAL_ADVICE = `If none is live there, look at the failed refund's own credit note in Xero. If that note is still live, Xero stays over-credited by that refund: make a new reversal invoice and press "${REPLACE_REVERSAL_LABEL}" to give its number, or ask the treasurer. If that note is no longer live either, make no invoice: there is nothing to put back.`;
/** Beside that button. */
export const REPLACE_REVERSAL_NOTICE = `Its invoice was voided or deleted in Xero, so the failed refund's credit note counts again, unless it was voided too. If another invoice is live in its place, record it here, or void it in Xero if that note was voided too. ${NO_LIVE_REVERSAL_ADVICE}`;
/** Where refund notes read as too much: while a job still asks for its replacement, that is why, and voiding a note for it leaves Xero short. Once none asks, a surplus note is a duplicate. */
export const REPLACE_REVERSAL_BEFORE_VOIDING_NOTES = `If a Xero operation for a failed card refund on the payment still offers "${REPLACE_REVERSAL_LABEL}", and that refund's own credit note is still live in Xero, do that first, making the invoice in Xero if none is live, and void no note until then.`;
/** The dialog that button opens. `amount` is formatted. */
export function replaceReversalQuestionContext(amount: string): string {
  return `The invoice that put ${amount} back for a failed card refund was voided or deleted in Xero. Give the number of the invoice made in its place, so the app counts that one.`;
}

export const RESOLVE_REVERSAL_ANSWER_REQUIRED_MESSAGE = `This job puts a failed card refund's money back with an invoice in Xero. Type that invoice's number (for example ${EXAMPLE_INVOICE_NUMBER}) if one was made, or say that none was made.`;
export const RESOLVE_REVERSAL_ONE_ANSWER_MESSAGE = "Give the invoice's number, or say that none was made, not both.";
export const RESOLVE_REVERSAL_NOT_ASKED_MESSAGE = "This job does not ask for a reversal invoice. Reload it and check before resolving.";
export const RESOLVE_REVERSAL_CHANGED_MESSAGE = "This Xero operation changed while it was being resolved, and it may have made its invoice in Xero. Nothing was recorded. Reload it and check Xero before resolving.";
export const RESOLVE_REVERSAL_STALE_MESSAGE = "This Xero operation changed after you opened it, and it may now name an invoice. Nothing was recorded. Reload the page and read the operation again before you answer.";
export const RESOLVE_REVERSAL_BUSY_MESSAGE = "This payment is being updated right now, so nothing was recorded. Try again in a minute.";
export const RESOLVE_REVERSAL_NUMBER_INVALID_MESSAGE = `Type the invoice's number as Xero shows it, for example ${EXAMPLE_INVOICE_NUMBER}.`;
export const RESOLVE_REVERSAL_NUMBER_EDGE_SPACE_MESSAGE = "The invoice number starts or ends with a space. Remove it and try again.";
export const RESOLVE_REVERSAL_SAID_NONE_MESSAGE = "Recorded: no reversal invoice was made in Xero, so the failed refund's credit note still counts. If Xero then shows more given back on this payment than the member received, make the invoice there and record it here, or ask the treasurer.";
export const RESOLVE_REVERSAL_ALREADY_SAID_NONE_MESSAGE = "An officer already said no reversal invoice was made for this job.";

/** "None", or another number, on a job that names an invoice Xero still shows as live. */
export const RESOLVE_REVERSAL_NAMED_INVOICE_LIVE_MESSAGE = "Xero made an invoice for this job, and it is still live there. The job's error message links to it. Give that invoice's number, or void it in Xero first and then answer again.";

/** The same answer when Xero could not show that invoice. `why` is what the read refused with. */
export function namedReversalInvoiceUnreadMessage(why: string | null): string {
  return `Xero made an invoice for this job, and this answer can be taken only once the app sees it voided in Xero. ${why ?? "Xero did not return that invoice. Check it there, then try again."}`;
}

/**
 * What an officer is told while the close's reversal invoice is on record and
 * not known to be voided: only what the app has heard from Xero counts.
 */
export function reversalInvoiceOnRecordMessage(recordedNumber: string | null): string {
  return `This failed refund's reversal invoice is already on record${recordedNumber ? ` as ${recordedNumber}` : ""}, and another number can replace it only once the app has heard that it was voided in Xero. If you have voided it, reload this page: "${REPLACE_REVERSAL_LABEL}" appears here once that arrives, and a missed notice can be replayed under Inbound Events. If it is not the right invoice, ask the treasurer.`;
}

/** "None was made" of a close whose invoice was made, then voided. */
export const REPLACE_REVERSAL_NONE_REFUSED_MESSAGE = `A reversal invoice was made for this failed refund and then voided in Xero, so it cannot be recorded that none was made. The refund's credit note already counts again, unless it was voided too. If another invoice is live in its place, give its number, or void it in Xero if that note was voided too. ${NO_LIVE_REVERSAL_ADVICE}`;

/** An invoice that is already the reversal of another failed refund, on any payment. */
export function reversalInvoiceForAnotherRefundMessage(invoiceNumber: string): string {
  return `Invoice ${invoiceNumber} is already on record for another failed refund. One invoice reverses one refund, so this one needs its own. If this refund's own credit note is still live in Xero, make another there and give its number. If not, make none.`;
}

export function reversalInvoiceUsedElsewhereMessage(invoiceNumber: string): string {
  return `Invoice ${invoiceNumber} is already recorded here for something else, so it cannot also be this reversal. Check the number.`;
}

/** What the officer is told once the invoice is recorded, and whether a voided refund note is now to be asked about. */
export function reversalInvoiceRecordedMessage(parts: { invoiceNumber: string; askAgain: boolean }): string {
  const recorded = `Invoice ${parts.invoiceNumber} is recorded as this reversal, so the failed refund's credit note no longer counts.`;
  return parts.askAgain ? `${recorded} Another refund on this payment had its credit note voided, and more of it now needs an answer: it is on Stuck States under "${CARD_REFUND_VOIDS_TITLE}".` : recorded;
}
