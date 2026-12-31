/**
 * WHAT AN OFFICER COMPARES WITH THE BANK (ALP-1230, `INV-PAY-195`): every
 * refund the app has on record for a payment, and the one question about them.
 *
 * Counting refunds at the bank answers it wrongly both ways. A note may be the
 * paperwork for one of two bank refunds the app already has, and one bank
 * refund may be a second one where the app gave the first as account credit. So
 * the officer reads this list and looks for a refund that is not in it. The
 * card, its confirmation, the email and a refund task all say it in these
 * words (`INV-SSOT-001`). Pure, so a client component can read it.
 */

/** How a refund went, or that it has not gone yet. `by-hand`: paid by the club, with nothing on record to say whether by bank transfer or in cash. `note`: known only from its Xero credit note. `unknown`: counted on the payment, with no record of its own. */
export type RefundOnRecordHow = "bank" | "cash" | "by-hand" | "credit" | "card" | "to-pay" | "note" | "unknown";

export type RefundOnRecord = { cents: number; at: string | null; how: RefundOnRecordHow; creditNoteNumber: string | null };

const PHRASES: Record<RefundOnRecordHow, (on: string, number: string) => string> = {
  bank: (on) => `by bank transfer${on && `, marked paid ${on}`}`,
  cash: (on) => `in cash${on && `, marked paid ${on}`}`,
  "by-hand": (on) => `by bank transfer or in cash${on && `, marked paid ${on}`}`,
  credit: (on) => `as account credit${on && ` on ${on}`}`,
  card: (on) => `to a card${on && ` on ${on}`}`,
  "to-pay": (on) => `on the refund list${on && ` since ${on}`}, not yet paid`,
  note: (on, number) => `known only from Xero credit note ${number}${on && `, first seen ${on}`}`,
  unknown: () => "counted as refunded, with no record of how it went",
};

/** "$200.00 by bank transfer, marked paid 21 Dec 2026". The caller passes its own formatters. */
export function refundOnRecordPhrase(refund: RefundOnRecord, format: { amount: (cents: number) => string; day: (iso: string) => string }): string {
  return `${format.amount(refund.cents)} ${PHRASES[refund.how](refund.at === null ? "" : format.day(refund.at), refund.creditNoteNumber ?? "with no number")}`;
}

export const REFUNDS_ON_RECORD_TITLE = "Refunds the app has on record for this payment";
export const NO_REFUNDS_ON_RECORD = "The app has no other refund on record for this payment.";

/** The one question. Yes is a second refund; no is the same refund. */
export const SECOND_REFUND_QUESTION = "Does the bank show a refund that is not in this list?";

/** What to do before answering it. A listed refund the bank already shows is neither a second refund nor still to be paid. */
export const MARK_PAID_FIRST = "If the bank shows a payment for one listed as not yet paid, mark that one paid on the refund list first. It is not a second refund, and it must not be paid twice.";
export const NOT_BY_BANK_TRANSFER = "Account credit, cash and card refunds are not bank transfers, so a bank transfer for the same amount is not in this list.";

export const FIND_OUT_HOW_PAID = "Where the list says \"by bank transfer or in cash\", the app has no record of which. Find out before you answer: one paid in cash does not account for a bank transfer.";

/** The lines between the list and the question, only those that apply. */
export function beforeSecondRefundQuestion(refunds: readonly Pick<RefundOnRecord, "how">[]): string[] {
  const any = (...how: RefundOnRecordHow[]) => refunds.some((refund) => how.includes(refund.how));
  return [...(any("to-pay") ? [MARK_PAID_FIRST] : []), ...(any("by-hand") ? [FIND_OUT_HOW_PAID] : []), ...(any("credit", "card", "cash") ? [NOT_BY_BANK_TRANSFER] : [])];
}

/** The list and the question as one paragraph, for an email. */
export function refundsOnRecordParagraph(refunds: readonly { how: RefundOnRecordHow; phrase: string }[]): string {
  const list = refunds.length > 0 ? `${REFUNDS_ON_RECORD_TITLE}: ${refunds.map(({ phrase }) => phrase).join("; ")}.` : NO_REFUNDS_ON_RECORD;
  return [list, ...beforeSecondRefundQuestion(refunds), `Check the club's bank account. ${SECOND_REFUND_QUESTION}`].join(" ");
}
