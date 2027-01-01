/**
 * ALP-1230 (`INV-PAY-196`) - the words of the officers' notice that a bank
 * transfer refund waits on them, shared by its hand-built HTML
 * (`email-templates/admin-bank-refund-held.ts`) and the `{{heldRefundNote}}`
 * token (#2268). Pure: the caller passes the club's formatters.
 */
import { type RefundOnRecordHow, refundsOnRecordParagraph } from "@/lib/refunds-on-record-words";

export type HeldRefundNoteFacts = {
  /** Held on the Refund requests page; false where the officer's own refund task carries the check. */
  held: boolean;
  amount: string;
  /** Each credit note by its number, its amount and the day the app first saw it. */
  notes: Array<{ number: string | null; amount: string; recordedOn: string | null }>;
  /** The day the first refund the notes may be for was raised. */
  refundRaisedOn: string | null;
  /** Every refund the app has on record, which the officer compares with the bank. */
  onRecord: ReadonlyArray<{ how: RefundOnRecordHow; phrase: string }>;
  /** The day that list was read. */
  onRecordAsAt: string;
};

/** "Xero credit note CN-12 for $200.00, first seen 3 Jul 2026". */
export function heldRefundNotePhrase({ number, amount, recordedOn }: HeldRefundNoteFacts["notes"][number]): string {
  return `Xero credit note ${number ?? "with no number"} for ${amount}${recordedOn ? `, first seen ${recordedOn}` : ""}`;
}

/** What the notes may be, for the email and the page. The list and the question after it are `refunds-on-record-words.ts`. */
export function heldRefundNotesSentence({ notes, refundRaisedOn }: Pick<HeldRefundNoteFacts, "notes" | "refundRaisedOn">): string {
  const named = notes.map(heldRefundNotePhrase).join("; ");
  const one = notes.length === 1;
  return `${named}. ${one ? "It does" : "They do"} not say which refund ${one ? "it is" : "they are"} for. ${one ? "It" : "They"} may be the paperwork for a refund already on this booking${refundRaisedOn ? `, raised ${refundRaisedOn}` : ""}, or for a second refund.`;
}

export function heldRefundNote(facts: HeldRefundNoteFacts): string {
  const check = `${heldRefundNotesSentence(facts)} ${refundsOnRecordParagraph(facts.onRecord, facts.onRecordAsAt)}`;
  return facts.held
    ? `A bank transfer refund of ${facts.amount} is on hold and has not been paid. ${check} If not, choose "Same refund" on the Refund requests page and the ${facts.amount} goes on the refund list to pay. If so, choose "Second refund" and nothing more is paid. Neither answer can be undone in the app.`
    : `A bank transfer refund of ${facts.amount} is on the refund list, with a check to make before it is paid. ${check} If not, pay it. If so, do not pay it: dismiss it as "Raised in error". The app counts the second refund, and puts anything still owed back on the list.`;
}

/** Stored in tasks' reasons and read back by `carriesHeldCheck`: never reword it, or older tasks lose their answer. */
const HELD_CHECK_MARK = " CHECK FIRST: ";

/** Whether a refund task carries the check, so dismissing it as raised in error says the note was a second refund. */
export const carriesHeldCheck = (task: { reason: string | null }): boolean => task.reason?.includes(HELD_CHECK_MARK) ?? false;

/** The reason of the task for what a second refund left owed (`count-second-refund.ts`). */
export const restOfCheckedRefundReason = (bookingId: string): string =>
  `The rest of a bank transfer refund on booking ${bookingId}. An officer found that a second refund had already gone, so this is only what is still owed. Pay it, then mark it paid.`;

/** Added to the officer's message once that dismissal is recorded. */
export const secondRefundCountedMessage = (stillOwed: string | null): string =>
  stillOwed ? `The second refund is counted, and the ${stillOwed} still owed is back on the list.` : "The second refund is counted, and nothing more is owed.";

/**
 * The line of a refund task that carries the check itself, after the reason it was raised with. The reason gives way to
 * it at the column's limit, never the other way round, so it is short: the screen shows the list, how to compare and the
 * whole question beside it.
 */
export function reasonWithHeldCheck(reason: string, check: { notes: ReadonlyArray<{ creditNoteNumber: string | null }> } | null, maxLength: number): string {
  if (!check) return reason.slice(0, maxLength);
  const [first, ...others] = check.notes.map(({ creditNoteNumber }) => creditNoteNumber ?? "with no number");
  const named = `Xero credit note ${first}${others.length > 0 ? ` and ${others.length} more` : ""}`;
  const line = `${HELD_CHECK_MARK}${named} may be for a second refund. If the member has had one, by bank or in cash, that is not in the app's list, do not pay this: dismiss it as "Raised in error".`;
  return `${reason.slice(0, maxLength - line.length)}${line}`;
}
