/**
 * What one reading of a credit note says it pays for, per local payment: the
 * amounts the inbound applied-credit repair (`credit-note-repairs.ts`) brings the
 * app's record to. Reads only, before that repair opens a transaction.
 */
import { prisma } from "@/lib/prisma";
import logger from "@/lib/logger";
import { APPLIED_CREDIT_ALLOCATION_ROLES } from "@/lib/xero-applied-credit-link-roles";
import { XeroAppliedCreditOperationBusyError } from "@/lib/xero-applied-credit-operation-serialization";
import { getJsonRecord } from "./amounts";
import { findActiveXeroObjectLinks } from "./object-links";
import type { AccountCreditAllocationTarget } from "./types";

const TARGET_PAYMENT_SELECT = { id: true, bookingId: true, xeroInvoiceId: true, booking: { select: { memberId: true } } } as const;

/** The note's cents on one payment's invoices. */
export interface NotePaymentTarget {
  payment: { id: string; bookingId: string; xeroInvoiceId: string | null; booking: { memberId: string | null } };
  /** The invoice the total is recorded against: the payment's own, where the note is on it. */
  invoiceId: string;
  /** The payment's other invoices the note is or was on, their cents counted in `amountCents`. */
  otherInvoices: AccountCreditAllocationTarget[];
  /** The app's records behind an allocation the reading no longer shows, to be found unchanged under the member's key. */
  removalLinks: { id: string; updatedAt: Date }[];
  amountCents: number;
}

async function includeDeletedAppliedCreditAllocationTargets(
  creditNoteId: string,
  allocationTargets: AccountCreditAllocationTarget[],
  askedAt: Date | undefined,
) {
  const activeHistoricalLinks = await prisma.xeroObjectLink.findMany({
    where: {
      xeroObjectType: "ALLOCATION",
      role: { in: [...APPLIED_CREDIT_ALLOCATION_ROLES] },
      active: true,
      metadata: { path: ["creditNoteId"], equals: creditNoteId },
    },
    select: { id: true, updatedAt: true, metadata: true },
  });
  const targetsByInvoiceId = new Map(
    allocationTargets.map((target) => [target.invoiceId, target]),
  );

  const removals = new Map<string, NotePaymentTarget["removalLinks"]>();
  for (const link of activeHistoricalLinks) {
    const metadata = getJsonRecord(link.metadata);
    const invoiceId = typeof metadata?.invoiceId === "string"
      ? metadata.invoiceId
      : null;
    if (invoiceId && !targetsByInvoiceId.get(invoiceId)?.amountCents) {
      // Written after Xero was asked, so the answer cannot speak for it: asked again, never skipped, as the allocation may
      // really be gone. `updatedAt`, not `createdAt`: the same cents allocated again bring an ended link back.
      if (askedAt && link.updatedAt >= askedAt) {
        throw new XeroAppliedCreditOperationBusyError(`Credit note ${creditNoteId} changed while Xero was being asked about invoice ${invoiceId}. Retry the sync.`);
      }
      const links = removals.get(invoiceId) ?? [];
      links.push({ id: link.id, updatedAt: link.updatedAt });
      removals.set(invoiceId, links);
      // Xero omits zero-valued allocations entirely. An active local link proves
      // this note was previously allocated to the invoice, so absence from the
      // provider response is an observed target of zero, not "no information".
      targetsByInvoiceId.set(invoiceId, { invoiceId, amountCents: 0 });
    }
  }

  return { invoices: targetsByInvoiceId.values(), removals };
}

/** The one local payment an invoice belongs to, or how many it could be. */
async function paymentOfInvoice(invoiceId: string) {
  const linkedPaymentIds = (await findActiveXeroObjectLinks("INVOICE", invoiceId))
    .filter((link) => link.localModel === "Payment")
    .map((link) => link.localId);
  const candidates = await prisma.payment.findMany({
    where: { OR: [{ xeroInvoiceId: invoiceId }, ...(linkedPaymentIds.length > 0 ? [{ id: { in: linkedPaymentIds } }] : [])] },
    select: TARGET_PAYMENT_SELECT,
  });
  // "Exactly one local payment" said as a first with no rest (#2800).
  const [payment, ...extra] = candidates;
  return { payment: extra.length === 0 ? payment : undefined, matchedPayments: candidates.length };
}

/**
 * The reading's targets, one per payment (`INV-PAY-198`). A payment can have two
 * invoices of its own (its booking's, and one reversing a card refund), and a booking
 * holds one amount per note: taken invoice by invoice, each would overwrite the last.
 *
 * An invoice the note was recorded on and no longer pays is a target of zero, after
 * those it does. An invoice that is not exactly one payment's is skipped.
 */
export async function noteTargetsByPayment(
  creditNoteId: string,
  allocationTargets: AccountCreditAllocationTarget[],
  /** When the app asked Xero for the reading. */
  askedAt?: Date,
): Promise<{ targets: NotePaymentTarget[]; skippedAllocations: number }> {
  const byPayment = new Map<string, { payment: NotePaymentTarget["payment"]; invoices: AccountCreditAllocationTarget[] }>();
  let skippedAllocations = 0;
  const reading = await includeDeletedAppliedCreditAllocationTargets(creditNoteId, allocationTargets, askedAt);
  for (const target of reading.invoices) {
    const { payment, matchedPayments } = await paymentOfInvoice(target.invoiceId);
    if (payment === undefined) {
      skippedAllocations += 1;
      logger.warn(
        { creditNoteId, invoiceId: target.invoiceId, matchedPayments },
        "Skipping account-credit allocation repair because the allocated invoice did not resolve to exactly one local payment",
      );
      continue;
    }
    const known = byPayment.get(payment.id);
    if (known) known.invoices.push(target);
    else byPayment.set(payment.id, { payment, invoices: [target] });
  }

  const targets = [...byPayment.values()].flatMap(({ payment, invoices }): NotePaymentTarget[] => {
    const own = invoices.find((invoice) => invoice.invoiceId === payment.xeroInvoiceId) ?? invoices[0];
    if (own === undefined) return [];
    return [{
      payment,
      invoiceId: own.invoiceId,
      removalLinks: invoices.flatMap(({ invoiceId }) => reading.removals.get(invoiceId) ?? []),
      otherInvoices: invoices.filter((invoice) => invoice !== own),
      amountCents: invoices.reduce((sum, invoice) => sum + invoice.amountCents, 0),
    }];
  });
  return { targets, skippedAllocations };
}
