/**
 * ALP-1131 (`INV-PAY-184`) - the words of the officers' notice about bank
 * transfer money on a cancelled booking's invoice that the app cannot place,
 * shared by its hand-built HTML
 * (`email-templates/admin-late-cash-after-cancel.ts`) and the
 * `{{lateCashNote}}` token (#2268). Like `ib-settlement-figure-note.ts` it
 * imports nothing: the caller passes the club's money format.
 */
export function lateCashAfterCancelParagraph(input: {
  /** The invoice's bank-transfer cash, in all. */
  invoiceCash: string;
  /** What the app's receipts held of it before the report that raised this notice. */
  receipts: string;
  /** A receipt that same report made the app record, or null: the payment shows it, and it was not there before. */
  justRecorded: string | null;
  /** The highest total an earlier notice named for this invoice, or null on the first. */
  toldOf: string | null;
  /** What this notice asks the officers to check. */
  newMoney: string;
  /** The payment is, or was once, on another invoice too: its receipts may hold that one's money. */
  otherInvoice: boolean;
  /** Another booking is on this invoice too: its cash may be that booking's. */
  sharedInvoice: boolean;
}): string {
  return [
    input.justRecorded
      ? `The invoice of a cancelled booking now shows ${input.invoiceCash} of bank transfer money. The app's receipts held ${input.receipts} before Xero's report of it. The app recorded a receipt of ${input.justRecorded} only now, from that same report, so the receipt does not show when the money was paid.`
      : `The invoice of a cancelled booking now shows ${input.invoiceCash} of bank transfer money, and the app's receipts hold ${input.receipts}.`,
    // It says what the earlier notice named, never that anybody read it or acted on it.
    input.toldOf
      ? `An earlier notice covered this invoice up to ${input.toldOf}. ${input.newMoney} is new since then. Check whether the earlier amount was dealt with.`
      : `That leaves ${input.newMoney} to check.`,
    input.otherInvoice
      ? "This payment has also been on another invoice, so the receipts may hold that invoice's money. Check everything this invoice shows, not only that amount."
      : null,
    input.sharedInvoice
      ? "Another booking is on this invoice too, so some of this may be its money. Check whose it is before you return any."
      : null,
    "The app can't tell how much was paid before the cancellation, so it has raised no refund task and credited nothing. Check the invoice in Xero and the bank statement. If money arrived after the cancellation, return it by hand. This is sent once for this amount.",
  ].filter((sentence) => sentence !== null).join(" ");
}

/** What one notice says, its amounts in integer cents. */
export type LateCashAfterCancelAmounts = {
  /** The invoice's bank-transfer cash, in all. */
  invoiceCashCents: number;
  /** What the app's receipts held of it before the report that raised the notice. */
  receiptCents: number;
  /** Receipts that same report made the app record, or 0. */
  justRecordedCents: number;
  /** The highest total an earlier notice named for this invoice, or null on the first. */
  toldOfCents: number | null;
  /** What the officers are asked to check. */
  newMoneyCents: number;
  /** Whether the payment is, or was once, on another invoice too. */
  otherInvoice: boolean;
  /** Whether another booking is on this invoice too. */
  sharedInvoice: boolean;
};

/** The one sentence set the HTML and the {{lateCashNote}} token render (#2268); `money` formats an amount for the club. */
export function lateCashAfterCancelNote(amounts: LateCashAfterCancelAmounts, money: (cents: number) => string): string {
  return lateCashAfterCancelParagraph({
    invoiceCash: money(amounts.invoiceCashCents),
    receipts: money(amounts.receiptCents),
    justRecorded: amounts.justRecordedCents > 0 ? money(amounts.justRecordedCents) : null,
    toldOf: amounts.toldOfCents === null ? null : money(amounts.toldOfCents),
    newMoney: money(amounts.newMoneyCents),
    otherInvoice: amounts.otherInvoice,
    sharedInvoice: amounts.sharedInvoice,
  });
}
