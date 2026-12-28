/**
 * #5527: what finance is shown about the receive overpayments the app creates
 * for credits of a member's own money (owner decision F1: "a repair-check
 * finding for an unmatched or duplicated receipt if that can be detected").
 * One derivation, read by the conversion's room (`xero-cash-credit-backing.ts`)
 * and the finance queue's flags (`xero-cash-credit-mismatches.ts`), so what
 * the queue warns about and what the cap holds back cannot drift (`INV-SSOT`).
 *
 * - **Not matched to the bank.** Xero still says the app's bank transaction is
 *   not reconciled {@link RECEIPT_UNMATCHED_AFTER_DAYS} days after its date.
 *   Read from the last refresh (`bankReconciled`); not yet known is never
 *   "not reconciled".
 * - **Possibly recorded twice.** Another receive overpayment, not the app's,
 *   on the same contact for the same total, dated within
 *   {@link RECEIPT_DUPLICATE_WINDOW_DAYS} days of an app receipt. The contact
 *   linked to the receipt's member counts as the receipt's too: a refresh never
 *   changes the saved contact of a receipt that is used up, so one whose
 *   contact was merged in Xero would be missed by it alone (ALP-1278). Perhaps the
 *   treasurer created one for the bank line instead of matching it. The app
 *   holds that document back from conversion and flags it. It is a likeness,
 *   not proof: finance checks it in Xero, and is never told to deduct credit
 *   for it. A duplicate on another family member's contact cannot be seen.
 */
import type { Prisma } from "@prisma/client";
import { addCalendarDays, calendarDateOfDateOnlyInstant, compareCalendarDates, type CalendarDate } from "@/lib/club-time";

/** Days after its date before a receipt Xero has not reconciled is flagged. */
export const RECEIPT_UNMATCHED_AFTER_DAYS = 30;
/** Days either side of an app receipt's date in which a like overpayment may be the same money. */
export const RECEIPT_DUPLICATE_WINDOW_DAYS = 14;

/** A snapshot row as the receipt checks read it. */
export interface ReceiptFindingDocument {
  id: string;
  kind: "OVERPAYMENT" | "PREPAYMENT";
  xeroContactId: string;
  documentDate: Date | null;
  totalCents: number;
  appReceiptMemberCreditId: string | null;
  bankReconciled: boolean | null;
}

/** An app receipt with the contact now linked to the member who holds its credit. */
interface AppReceipt extends ReceiptFindingDocument {
  appReceiptLot: { member: { xeroContactId: string | null } } | null;
}

/** Whether `other` looks like a second record of the app's `receipt`. */
function looksLikeReceiptDuplicate(receipt: AppReceipt, other: ReceiptFindingDocument): boolean {
  if (other.id === receipt.id || other.appReceiptMemberCreditId !== null || receipt.appReceiptMemberCreditId === null) return false;
  if (other.kind !== "OVERPAYMENT" || other.totalCents !== receipt.totalCents) return false;
  if (other.xeroContactId !== receipt.xeroContactId && other.xeroContactId !== receipt.appReceiptLot?.member.xeroContactId) return false;
  if (!receipt.documentDate || !other.documentDate) return true;
  const receiptOn = calendarDateOfDateOnlyInstant(receipt.documentDate);
  const otherOn = calendarDateOfDateOnlyInstant(other.documentDate);
  return compareCalendarDates(otherOn, addCalendarDays(receiptOn, -RECEIPT_DUPLICATE_WINDOW_DAYS)) >= 0 &&
    compareCalendarDates(otherOn, addCalendarDays(receiptOn, RECEIPT_DUPLICATE_WINDOW_DAYS)) <= 0;
}

/** Whether the app's receipt is still not matched to its bank line, long enough after its date to flag. */
export function receiptUnmatched(document: ReceiptFindingDocument, today: CalendarDate): boolean {
  if (document.appReceiptMemberCreditId === null || document.bankReconciled !== false || !document.documentDate) return false;
  const due = addCalendarDays(calendarDateOfDateOnlyInstant(document.documentDate), RECEIPT_UNMATCHED_AFTER_DAYS);
  return compareCalendarDates(today, due) >= 0;
}

/** What the receipt findings read of a document's saved row. */
export const RECEIPT_FINDING_SELECT = {
  id: true, kind: true, xeroContactId: true, documentDate: true, totalCents: true, appReceiptMemberCreditId: true, bankReconciled: true,
} as const satisfies Prisma.XeroCashCreditSelect;

/**
 * Of these documents, as the caller read them, the ids of those that look like
 * a second record of an app receipt on their contact. Reads the app's receipts
 * saved on the same contacts, or whose member is linked to one of them.
 */
export async function possibleReceiptDuplicateIds(
  db: Pick<Prisma.TransactionClient, "xeroCashCredit">,
  read: readonly ReceiptFindingDocument[],
): Promise<Set<string>> {
  const flagged = new Set<string>();
  const documents = read.filter((document) => document.appReceiptMemberCreditId === null && document.kind === "OVERPAYMENT");
  if (documents.length === 0) return flagged;
  const onContacts = { in: [...new Set(documents.map((document) => document.xeroContactId))] };
  const receipts = await db.xeroCashCredit.findMany({
    where: { appReceiptMemberCreditId: { not: null }, OR: [{ xeroContactId: onContacts }, { appReceiptLot: { member: { xeroContactId: onContacts } } }] },
    select: { ...RECEIPT_FINDING_SELECT, appReceiptLot: { select: { member: { select: { xeroContactId: true } } } } },
  });
  for (const document of documents) {
    if (receipts.some((receipt) => looksLikeReceiptDuplicate(receipt, document))) flagged.add(document.id);
  }
  return flagged;
}
