/**
 * ALP-1131, ALP-1136, ALP-1245 (`INV-PAY-184`, `INV-PAY-188`, `INV-PAY-192`) - the words of the officers' notice about
 * bank transfer money on a cancelled booking's invoice that the app cannot place,
 * for each reason it cannot, shared by its hand-built HTML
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
  /** What a refund the app knows only from its Xero credit note already gave back on this payment, or null (ALP-1245). */
  refundedByNote?: string | null;
  /** Why some such refund is not proved, where the notice's own reason does not say so (ALP-1245), or null. */
  noteRefundDoubt?: LateCashNoteRefundDoubt | null;
  /** The money was left off the refund list beside a refund only its Xero credit note records (ALP-1245), or null. */
  noteRefund?: LateCashNoteRefundWords | null;
};

/**
 * Why a refund only its Xero credit note records is not proved, in the order asked; the one list of them.
 * - `hold-released`: before #3535 releasing a hold raised its clearing note in the refund note's role, and that moved no money.
 * - `may-be-recorded`: a completed hand-back, or one still open when the note was made, has no note naming it, or a card
 *   refund is on the payment, so the note may be that refund's.
 * - `retired`, `voided`: the note no longer stands, which does not say whether its money went.
 * - `set-aside`: the note's link is off, though Xero may still hold the note, so nothing says whether its refund was another one.
 * - `no-amount`: the note's amount cannot be read.
 * - `edit-refund`: a booking change's own note records a refund, which no task of the cancellation counts.
 * - `closed-task`: an item an officer closed unpaid and the note come to more than was received, so they may be one refund.
 */
export const LATE_CASH_NOTE_REFUND_DOUBTS = ["hold-released", "may-be-recorded", "retired", "voided", "set-aside", "no-amount", "edit-refund", "closed-task"] as const;
export type LateCashNoteRefundDoubt = (typeof LATE_CASH_NOTE_REFUND_DOUBTS)[number];

/** Why such refunds left money off the refund list: the proved ones gave back at least that much, or one is not proved. */
export type LateCashNoteRefundReason = "above-cash" | LateCashNoteRefundDoubt;

type LateCashNoteRefundWords = {
  reason: LateCashNoteRefundReason;
  /** Other money on the invoice that the same report raised a new task for, or null. */
  raisedNow: string | null;
  /** An earlier notice may have asked about some of this money. */
  mayOverlapEarlier: boolean;
  /** The booking's own refund tasks, each a clause, so the notes are not taken for all that went back. */
  tasks: readonly string[];
};

/** The cents of a cancelled booking's refund tasks beside such a refund, by what became of them. */
export type LateCashTaskCents = { openCents: number; paidCents: number; closedUnpaidCents: number };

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

/** What the app knows of a refund it can't prove, each a clause after "because". */
const UNPROVED_NOTE_REFUND: Readonly<Record<LateCashNoteRefundDoubt, string>> = {
  "hold-released": "this booking's beds were released unpaid, and a Xero credit note on its payment may have cleared the invoice or recorded a refund",
  "may-be-recorded": "a Xero credit note on this payment doesn't say which refund it is for, and it may be one the app has counted already",
  retired: "a Xero credit note for a refund on this payment was retired here as not found in Xero",
  voided: "a Xero credit note for a refund on this payment has been voided",
  "set-aside": "the app has set aside a Xero credit note for a refund on this payment, and Xero may still hold it",
  "no-amount": "a Xero credit note records a refund on this payment, and the app can't read its amount",
  "edit-refund": "a change to this booking has a Xero credit note for a refund of its own",
  "closed-task": "a refund task on this booking was closed without being paid here, and a Xero credit note on its payment may be for the same money",
};

/** For the alert about money given back beside such a refund, so nobody pays it unaware; "" where every refund is proved. */
export function noteRefundDoubtSentence(doubt: LateCashNoteRefundDoubt | null): string {
  return doubt === null ? "" : ` Check the payment's credit notes in Xero before you return anything: ${UNPROVED_NOTE_REFUND[doubt]}. The app can't tell whether that refund should come off this money, so the amount here may be too high or too low.`;
}

/** ALP-1245: some of the money was left off the refund list, because a refund only its credit note records may have given it back. */
function noteRefundParagraph(input: LateCashAfterCancelWords, { reason, raisedNow, mayOverlapEarlier, tasks }: LateCashNoteRefundWords): string {
  return joined([
    `The invoice of a cancelled booking now shows ${input.invoiceCash} of bank transfer money.`,
    reason === "above-cash"
      ? `The app left ${input.newMoney} of it off the refund list, because ${tasks.length > 0 ? "refunds it knows only from their Xero credit notes, added to this booking's refund tasks, already cover it" : "refunds it knows only from their Xero credit notes already gave back at least that much"}.`
      : `The app left ${input.newMoney} of it off the refund list, because ${UNPROVED_NOTE_REFUND[reason]}. The app can't tell whether that money already went back.`,
    noteRefundDoubtSentence(input.noteRefundDoubt ?? null).trim() || null,
    raisedNow ? `A new refund task covers another ${raisedNow} on this invoice.` : "The same report raised no refund task.",
    tasks.length > 0 ? `This booking also has refund tasks: ${tasks.join(", ")}. Check what each one really sent back.` : null,
    input.sharedInvoice ? SHARED_INVOICE : null,
    mayOverlapEarlier ? "An earlier email about this booking may have asked about some of the same money. Take off anything already returned because of it." : null,
    `Check the credit notes in Xero, any account credit given for this booking and the bank statement. If ${input.newMoney} has not gone back, return it by hand and raise its Xero credit note by hand. If it has, do nothing. This is sent once for this amount.`,
  ]);
}

export function lateCashAfterCancelParagraph(input: LateCashAfterCancelWords & {
  /** The invoice's cash above the highest total told of; read only with `toldOf`. */
  sinceTold: string;
}): string {
  if (input.noteRefund) return noteRefundParagraph(input, input.noteRefund);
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
    input.refundedByNote
      ? `${input.refundedByNote} has already been refunded on this payment, which the app knows only from its Xero credit notes. Take that into account before you return anything, so the same money does not go back twice.`
      : null,
    noteRefundDoubtSentence(input.noteRefundDoubt ?? null).trim() || null,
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
  /** ALP-1245: what refunds only their Xero credit notes record already gave back on the payment, for ALP-1131's notice; absent when none. */
  refundedByNoteCents?: number;
  /** ALP-1245: why some such refund is not proved, where the notice's own reason does not say so; absent when all are. */
  noteRefundDoubt?: LateCashNoteRefundDoubt;
  /** ALP-1245: why a refund only its Xero credit note records left the money off the refund list, and what the same report raised a task for; null for the other two. */
  noteRefund?: { reason: LateCashNoteRefundReason; raisedCents: number; mayOverlapEarlier?: boolean; tasks?: LateCashTaskCents } | null;
};

function taskClauses(tasks: LateCashTaskCents | undefined, money: (cents: number) => string): string[] {
  if (!tasks) return [];
  const clause = (cents: number, what: string) => (cents > 0 ? [`${money(cents)} ${what}`] : []);
  return [...clause(tasks.openCents, "still to be paid"), ...clause(tasks.paidCents, "paid back"), ...clause(tasks.closedUnpaidCents, "closed without being paid here")];
}

/** The one sentence set the HTML and the {{lateCashNote}} token render (#2268); `money` formats an amount for the club. */
export function lateCashAfterCancelNote(amounts: LateCashAfterCancelAmounts, money: (cents: number) => string): string {
  const { closedTask, noteRefund, invoiceCashCents, toldOfCents } = amounts;
  return lateCashAfterCancelParagraph({
    invoiceCash: money(invoiceCashCents),
    receipts: money(amounts.receiptCents),
    justRecorded: amounts.justRecordedCents > 0 ? money(amounts.justRecordedCents) : null,
    toldOf: toldOfCents === null ? null : money(toldOfCents),
    sinceTold: money(invoiceCashCents - (toldOfCents ?? 0)),
    newMoney: money(amounts.newMoneyCents),
    otherInvoice: amounts.otherInvoice,
    sharedInvoice: amounts.sharedInvoice,
    refundedByNote: amounts.refundedByNoteCents ? money(amounts.refundedByNoteCents) : null,
    noteRefundDoubt: amounts.noteRefundDoubt ?? null,
    noteRefund: noteRefund && { reason: noteRefund.reason, raisedNow: noteRefund.raisedCents > 0 ? money(noteRefund.raisedCents) : null, mayOverlapEarlier: noteRefund.mayOverlapEarlier ?? false, tasks: taskClauses(noteRefund.tasks, money) },
    closedTask: closedTask && {
      several: closedTask.count > 1,
      taskAmount: money(closedTask.cents),
      wholeAmount: amounts.newMoneyCents === closedTask.cents,
      onTopOfTold: invoiceCashCents > (toldOfCents ?? 0) && !closedTask.toldPaymentGone,
      raisedNow: closedTask.raisedCents > 0 ? money(closedTask.raisedCents) : null,
    },
  });
}
