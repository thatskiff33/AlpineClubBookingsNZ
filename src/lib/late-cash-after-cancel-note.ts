/**
 * ALP-1131, ALP-1136 (`INV-PAY-184`, `INV-PAY-186`) - the words of the officers' notice about
 * bank transfer money on a cancelled booking's invoice that the app cannot place,
 * for either reason it cannot, shared by its hand-built HTML
 * (`email-templates/admin-late-cash-after-cancel.ts`) and the
 * `{{lateCashNote}}` token (#2268). Like `ib-settlement-figure-note.ts` it
 * imports nothing: the caller passes the club's money format.
 */
type LateCashAfterCancelWords = {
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
  /** The money rests on refund tasks closed as "Raised in error" (ALP-1136), or null: nothing proves what was paid before the cancel. */
  closedTask: LateCashClosedTaskWords | null;
};

type LateCashClosedTaskWords = {
  several: boolean;
  /** What the closed tasks were raised for. */
  taskAmount: string;
  /** The money to check is exactly what the closed tasks were raised for, so one put back is paid at the right amount. */
  wholeAmount: boolean;
  /** The total is above the highest an earlier notice named, and every payment that notice listed is still there. */
  onTopOfTold: boolean;
  /** Other money on the invoice that the same report raised a new task for, or null. */
  raisedNow: string | null;
};

// It says what the earlier notice named, never that anybody read it or acted on it.
const earlierNotice = (toldOf: string, sinceThen: string) => `An earlier notice covered this invoice up to ${toldOf}. ${sinceThen} Check whether the earlier amount was dealt with.`;
const SHARED_INVOICE = "Another booking is on this invoice too, so some of this may be its money. Check whose it is before you return any.";
const joined = (sentences: ReadonlyArray<string | null>) => sentences.filter((sentence) => sentence !== null).join(" ");

/** ALP-1136: the money rests on a closed task. It may have been given back by hand, so the officers check before anything is paid. */
function closedTaskParagraph(input: LateCashAfterCancelWords & { sinceTold: string }, { several, taskAmount, wholeAmount, onTopOfTold, raisedNow }: LateCashClosedTaskWords): string {
  return joined([
    `The invoice of a cancelled booking shows ${input.invoiceCash} of bank transfer money. ${several ? `Refund tasks for ${taskAmount} in all were` : `A refund task for ${taskAmount} was`} closed as Raised in error, and the payments on the invoice may have changed since, so check ${input.newMoney} of this money.`,
    input.toldOf ? earlierNotice(input.toldOf, onTopOfTold ? `${input.sinceTold} is new since then.` : "The payments on it have changed since then.") : null,
    input.sharedInvoice ? SHARED_INVOICE : null,
    raisedNow
      ? `A new refund task covers another ${raisedNow} on this invoice. None has been raised for the money to check, because it may already have been given back.`
      : "No new task has been raised, because this money may already have been given back.",
    wholeAmount
      ? `Check the bank statement. If money has arrived that nobody has returned, put ${several ? "the task it matches" : "that task"} back on the list (listed for 30 days after it was closed) and pay it there. After that, return the money and raise its Xero credit note by hand.`
      : `Check the bank statement. If money has arrived that nobody has returned, return it and raise its Xero credit note by hand. Leave ${several ? "those tasks" : "that task"} closed: the amounts are different.`,
    input.toldOf && !onTopOfTold ? "This is sent once for these payments." : "This is sent once for this amount.",
  ]);
}

export function lateCashAfterCancelParagraph(input: LateCashAfterCancelWords & {
  /** The invoice's cash above the highest total told of; read only with `toldOf`. */
  sinceTold: string;
}): string {
  if (input.closedTask) return closedTaskParagraph(input, input.closedTask);
  return joined([
    input.justRecorded
      ? `The invoice of a cancelled booking now shows ${input.invoiceCash} of bank transfer money. The app's receipts held ${input.receipts} before Xero's report of it. The app recorded a receipt of ${input.justRecorded} only now, from that same report, so the receipt does not show when the money was paid.`
      : `The invoice of a cancelled booking now shows ${input.invoiceCash} of bank transfer money, and the app's receipts hold ${input.receipts}.`,
    input.toldOf
      ? earlierNotice(input.toldOf, `${input.sinceTold} is new since then.`)
      : `That leaves ${input.newMoney} to check.`,
    input.otherInvoice
      ? "This payment has also been on another invoice, so the receipts may hold that invoice's money. Check everything this invoice shows, not only that amount."
      : null,
    input.sharedInvoice ? SHARED_INVOICE : null,
    "The app can't tell how much was paid before the cancellation, so it has raised no refund task and credited nothing. Check the invoice in Xero and the bank statement. If money arrived after the cancellation, return it by hand. This is sent once for this amount.",
  ]);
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
  /** The closed refund tasks the money rests on, what they were raised for, what the same report raised a new task for, and whether a payment an earlier notice listed is gone; null for ALP-1131's notice. */
  closedTask: { count: number; cents: number; raisedCents: number; toldPaymentGone: boolean } | null;
};

/** The one sentence set the HTML and the {{lateCashNote}} token render (#2268); `money` formats an amount for the club. */
export function lateCashAfterCancelNote(amounts: LateCashAfterCancelAmounts, money: (cents: number) => string): string {
  const { closedTask, invoiceCashCents, toldOfCents } = amounts;
  return lateCashAfterCancelParagraph({
    invoiceCash: money(invoiceCashCents),
    receipts: money(amounts.receiptCents),
    justRecorded: amounts.justRecordedCents > 0 ? money(amounts.justRecordedCents) : null,
    toldOf: toldOfCents === null ? null : money(toldOfCents),
    sinceTold: money(invoiceCashCents - (toldOfCents ?? 0)),
    newMoney: money(amounts.newMoneyCents),
    otherInvoice: amounts.otherInvoice,
    sharedInvoice: amounts.sharedInvoice,
    closedTask: closedTask && {
      several: closedTask.count > 1,
      taskAmount: money(closedTask.cents),
      wholeAmount: amounts.newMoneyCents === closedTask.cents,
      onTopOfTold: invoiceCashCents > (toldOfCents ?? 0) && !closedTask.toldPaymentGone,
      raisedNow: closedTask.raisedCents > 0 ? money(closedTask.raisedCents) : null,
    },
  });
}
