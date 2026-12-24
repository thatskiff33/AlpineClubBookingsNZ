/**
 * HOW MUCH LESS EACH INVOICE CORRECTION TAKES OFF A PAYMENT'S INVOICE THAN IT
 * ONCE DID (#5561, `INV-PAY-180`): what a note that stopped counting, or counts
 * for less, can still explain. The paid cancel sizes its asks by it
 * (`uncounted-note-cancel.ts`) and the sender's recheck caps one by it
 * (`uncounted-note-excess.ts`), except for a note split over invoices. A module
 * of its own because the first of those imports the second.
 *
 * Reads only, on the caller's client; it takes no lock.
 */
import type { Payment, Prisma } from "@prisma/client";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { clearingAllocationOf, distinctClearingAllocations } from "@/lib/xero-clearing-allocations";
import { asRecord } from "@/lib/xero-json";
import { isIncludedRefundCreditNoteStatus } from "@/lib/xero-refund-note-status";
import { invoiceCorrectionNoteIds } from "./account-credit-modification-notes";
import { decisionInvoiceIdsOf } from "./bank-transfer-payment-of-invoice";
import { paymentsCountingInvoiceCorrections } from "./invoice-correction-payments";
import { readEditNoteIdsOfBookings, readNoteAllocationLinks } from "./shared-note-owner";

/** By note, for the invoice corrections this payment counts: how much less each takes off its invoice than it once did, 0 for one that takes off all of it. */
export async function readStoppedNotes(
  tx: Prisma.TransactionClient,
  payment: Pick<Payment, "id" | "bookingId" | "source" | "xeroInvoiceId">,
): Promise<Map<string, number>> {
  const none = new Map<string, number>();
  if (!(await paymentsCountingInvoiceCorrections([payment.id], tx)).has(payment.id)) return none;
  const invoiceId = (await decisionInvoiceIdsOf([payment], tx)).get(payment.id);
  if (!invoiceId) return none;
  const corrections = [...(await invoiceCorrectionNoteIds(await readEditNoteIdsOfBookings([payment.bookingId], tx), tx))];
  if (corrections.length === 0) return none;
  return readStoppedCents(tx, corrections, invoiceId);
}

/**
 * The recheck's cap for the note an ask names: what it takes less off this
 * payment's invoice than it once did, or null for no cap. Null when nothing can
 * be read about it, and when an allocation link of it, on or off, names another
 * invoice: the refunded total counts those cents on this payment too (#5466,
 * `anchoredAllocations`), and the reading above, one invoice's, does not see
 * them stop.
 */
export async function readStoppedNoteCapCents(
  tx: Prisma.TransactionClient,
  payment: Pick<Payment, "id" | "bookingId" | "source" | "xeroInvoiceId">,
  creditNoteId: string,
): Promise<number | null> {
  const invoiceId = (await decisionInvoiceIdsOf([payment], tx)).get(payment.id);
  const allocations = (await readNoteAllocationLinks([creditNoteId], tx, { includeInactive: true })).map(clearingAllocationOf);
  if (allocations.some((allocation) => allocation !== null && allocation.invoiceId !== invoiceId)) return null;
  return (await readStoppedNotes(tx, payment)).get(creditNoteId) ?? null;
}

/** A voided note takes off nothing; one never on this invoice is left out. */
async function readStoppedCents(tx: Prisma.TransactionClient, creditNoteIds: string[], invoiceId: string): Promise<Map<string, number>> {
  const noteLinks = await tx.xeroObjectLink.findMany({
    where: { xeroObjectType: "CREDIT_NOTE", role: MODIFICATION_CREDIT_NOTE_ROLE, active: true, xeroObjectId: { in: creditNoteIds } },
    select: { xeroObjectId: true, metadata: true },
  });
  const voided = new Set(noteLinks.filter((link) => !isIncludedRefundCreditNoteStatus(asRecord(link.metadata)?.status)).map((link) => link.xeroObjectId));
  const links = (await readNoteAllocationLinks(creditNoteIds, tx, { includeInactive: true })).filter((link) => clearingAllocationOf(link)?.invoiceId === invoiceId);
  return new Map(creditNoteIds.flatMap((creditNoteId): Array<[string, number]> => {
    const onceCents = Math.max(0, ...links.map(clearingAllocationOf).map((allocation) => (allocation?.creditNoteId === creditNoteId ? (allocation.amountCents ?? 0) : 0)));
    const [now] = voided.has(creditNoteId) ? [] : distinctClearingAllocations(links.filter((link) => link.active), { creditNoteId, requireAmount: true });
    return onceCents > 0 ? [[creditNoteId, Math.max(0, onceCents - (now?.amountCents ?? 0))]] : [];
  }));
}
