/**
 * WHAT A CANCEL KEEPS FOR A CREDIT NOTE NO VOID REPORTED (#5561, `INV-PAY-180`).
 *
 * A void, a removal or a cut records its own ask when it lowers the refunded
 * total (`uncounted-note-excess.ts`). One read before that release lowered the
 * total and said nothing, and nothing lowers it again, so the cancel is the last
 * place it shows: it refunds no further than the price plus the change fee and
 * keeps the rest (`paidAboveRefundableCents`).
 *
 * The cancel asks only about invoice corrections on this booking's own edits,
 * against a receipt recorded at the stored figure: the notes a kept settle
 * counts as refunded (`INV-PAY-126`). For each it is what the note once took off
 * the payment's invoice less what it still does, and never more than the cancel
 * keeps above the price. A note a standing ask already names is left out, and so
 * are the cents that ask covers, so no money is asked about twice.
 */
import { BookingEventType, PaymentSource, type Payment, type Prisma } from "@prisma/client";
import { asIbSettlementFigureCheckSnapshot, IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON } from "@/lib/manual-settlement-reversal-event";
import { clearingAllocationOf, distinctClearingAllocations } from "@/lib/xero-clearing-allocations";
import { isIncludedRefundCreditNoteStatus } from "@/lib/xero-refund-note-status";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { asRecord } from "@/lib/xero-json";
import { invoiceCorrectionNoteIds } from "./account-credit-modification-notes";
import { decisionInvoiceIdsOf } from "./bank-transfer-payment-of-invoice";
import { paymentsCountingInvoiceCorrections } from "./invoice-correction-payments";
import { readEditNoteIdsOfBookings, readNoteAllocationLinks } from "./shared-note-owner";
import { writeUncountedNoteMarker } from "./uncounted-note-excess";

/**
 * Inside the paid cancel's claim, under every lock it holds, the Payment row
 * last: reads, and writes at most one marker, sent by the inbound cron. It moves
 * no money and changes none of the cancel's figures.
 */
export async function recordCancelKeptNoteExcess(
  tx: Prisma.TransactionClient,
  input: { payment: Payment; organiserSettled: boolean; paidAboveRefundableCents: number },
): Promise<void> {
  const { payment, paidAboveRefundableCents } = input;
  if (paidAboveRefundableCents <= 0 || payment.source !== PaymentSource.INTERNET_BANKING || input.organiserSettled) return;
  if (!(await paymentsCountingInvoiceCorrections([payment.id], tx)).has(payment.id)) return;
  const invoiceId = (await decisionInvoiceIdsOf([payment], tx)).get(payment.id);
  if (!invoiceId) return;
  const corrections = await invoiceCorrectionNoteIds(await readEditNoteIdsOfBookings([payment.bookingId], tx), tx);
  if (corrections.size === 0) return;

  const standing = await tx.bookingEvent.findMany({
    where: { bookingId: payment.bookingId, type: BookingEventType.CANCELLED, reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON },
    select: { snapshot: true },
  });
  const asks = standing.flatMap((event) => asIbSettlementFigureCheckSnapshot(event.snapshot)?.uncountedNote ?? []);
  const askedCents = asks.reduce((sum, ask) => sum + ask.excessCents, 0);
  const stopped = (await readStoppedCents(tx, [...corrections], invoiceId)).filter(
    ({ creditNoteId }) => !asks.some((ask) => ask.creditNoteId === creditNoteId),
  );
  const excessCents = Math.min(
    paidAboveRefundableCents - askedCents,
    stopped.reduce((sum, note) => sum + note.cents, 0),
  );
  if (excessCents <= 0) return;
  await writeUncountedNoteMarker(tx, {
    payment,
    xeroInvoiceNumber: payment.xeroInvoiceNumber,
    owedCents: 0,
    hasSupplementaryInvoice: false,
    uncountedNote: { creditNoteId: stopped.length === 1 ? stopped[0]!.creditNoteId : null, excessCents },
  });
}

/** Of these notes, those that take less off this invoice than they once did, and how much less. A voided note takes off nothing. */
async function readStoppedCents(tx: Prisma.TransactionClient, creditNoteIds: string[], invoiceId: string) {
  const noteLinks = await tx.xeroObjectLink.findMany({
    where: { xeroObjectType: "CREDIT_NOTE", role: MODIFICATION_CREDIT_NOTE_ROLE, active: true, xeroObjectId: { in: creditNoteIds } },
    select: { xeroObjectId: true, metadata: true },
  });
  const voided = new Set(noteLinks.filter((link) => !isIncludedRefundCreditNoteStatus(asRecord(link.metadata)?.status)).map((link) => link.xeroObjectId));
  const links = (await readNoteAllocationLinks(creditNoteIds, tx, { includeInactive: true })).filter((link) => clearingAllocationOf(link)?.invoiceId === invoiceId);
  return creditNoteIds.flatMap((creditNoteId) => {
    const onceCents = Math.max(0, ...links.map(clearingAllocationOf).map((allocation) => (allocation?.creditNoteId === creditNoteId ? (allocation.amountCents ?? 0) : 0)));
    const [now] = voided.has(creditNoteId) ? [] : distinctClearingAllocations(links.filter((link) => link.active), { creditNoteId, requireAmount: true });
    const cents = onceCents - (now?.amountCents ?? 0);
    return cents > 0 ? [{ creditNoteId, cents }] : [];
  });
}
