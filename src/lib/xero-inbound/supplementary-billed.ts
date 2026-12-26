import type { Prisma } from "@prisma/client";
import { isPrimaryInvoiceGapPayload, readGapBilledChangeIds } from "@/lib/additional-capture-receipt-payload";
import { isInvoiceLinkCancelledInXero } from "@/lib/xero-cancelled-invoice-status";
import { XERO_REQUEUE_OPERATION_TYPE } from "@/lib/xero-hardening-shared";
import { asRecord } from "@/lib/xero-json";
import { supplementaryInvoiceBilledCents } from "@/lib/xero-operation-outbox-payload";
import { findPrimaryInvoiceGapInvoice, readPrimaryInvoiceFeeAtLink } from "@/lib/xero-primary-invoice-gap-anchors";
import {
  resolvedSupplementaryInvoiceOperationsWhere,
  SUPPLEMENTARY_INVOICE_ATTEMPT_WHERE,
  supplementaryInvoiceStillComingWhere,
} from "@/lib/xero-supplementary-invoice-statuses";

/**
 * What the booking's own supplementary invoices bill: the edits that raised one
 * (an active `SUPPLEMENTARY_INVOICE` link), each its price change plus fee. That
 * money, paid or not, is never on the primary invoice's receipt (`INV-PAY-125`).
 *
 * `exceptModificationIds` leaves out edits whose money the caller counts itself.
 * `notYetLinked` also counts an edit whose invoice is queued, failed or made by
 * hand in Xero: it bills the same money, but has no link. Those are read before
 * the links, so an invoice raised between the two reads is seen by one of them.
 *
 * #5561: an invoice Xero voided or deleted bills nothing, once an inbound sync
 * has read the void and stamped the link. The link then answers for its edit:
 * the operation that raised it, or a retry of it, is not read as one still to
 * come. An invoice made by hand has no link, so its void is never seen.
 *
 * ALP-1070: the primary invoice's gap invoice (`INV-PAY-136`) bills several
 * edits together on the link and operation of one, so it is sized by what it
 * bills ({@link gapInvoiceCents}). An edit it bills that the caller counts, or
 * that has an invoice of its own too, is counted once: it takes its own amount
 * off the gap invoice's. Once voided, the gap invoice bills none of its edits.
 */
export async function supplementaryBilledCents(
  tx: Prisma.TransactionClient,
  bookingId: string,
  options: { exceptModificationIds?: readonly string[]; notYetLinked?: boolean } = {},
): Promise<number> {
  const modifications = await tx.bookingModification.findMany({
    where: { bookingId },
    select: { id: true, priceDiffCents: true, changeFeeCents: true },
  });
  if (modifications.length === 0) return 0;
  const billableCents = new Map(modifications.map((edit) => [edit.id, Math.max(0, edit.priceDiffCents + edit.changeFeeCents)]));
  const anchors = modifications.map(({ id }) => ({ localModel: "BookingModification" as const, localId: id }));
  const notYetLinked = options.notYetLinked
    ? await tx.xeroSyncOperation.findMany({
        where: { OR: anchors.flatMap((anchor) => [supplementaryInvoiceStillComingWhere(anchor), resolvedSupplementaryInvoiceOperationsWhere(anchor)]) },
        select: { id: true, localId: true, operationType: true },
      })
    : [];
  const links = await tx.xeroObjectLink.findMany({
    where: {
      localModel: "BookingModification",
      localId: { in: modifications.map((modification) => modification.id) },
      xeroObjectType: "INVOICE",
      role: "SUPPLEMENTARY_INVOICE",
      active: true,
    },
    select: { localId: true, xeroObjectId: true, metadata: true },
  });
  // Read after the links: a send writes its row's invoice and its link together, so every link read has its row here.
  // Not narrowed to queued rows: an officer's Retry raises the invoice from a row of its own, with no queue type.
  const creates = await tx.xeroSyncOperation.findMany({
    where: {
      ...SUPPLEMENTARY_INVOICE_ATTEMPT_WHERE,
      status: { not: "CANCELLED" },
      localModel: "BookingModification",
      localId: { in: modifications.map((modification) => modification.id) },
    },
    select: { id: true, localId: true, correlationKey: true, xeroObjectId: true, requestPayload: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  const comingIds = new Set(notYetLinked.map((row) => row.id));
  const gaps = creates.flatMap((row) => {
    const gap = readGapInvoice(row);
    if (!gap) return [];
    // The queued row never names an invoice its Retry raised; the Retry's row does, under the same correlation key.
    const sharing = creates.filter((create) => create.correlationKey !== null && create.correlationKey === row.correlationKey);
    const raisedBy = row.xeroObjectId ? [row] : sharing;
    const own = links.filter((link) => raisedBy.some((create) => create.xeroObjectId === link.xeroObjectId));
    const bills = own.length > 0 ? own.some((link) => !isInvoiceLinkCancelledInXero(link.metadata)) : comingIds.has(row.id);
    return [{ ...gap, rowIds: [row.id, ...sharing.map((create) => create.id)], invoiceIds: own.map((link) => link.xeroObjectId), bills }];
  });
  const createIds = new Set(creates.map((row) => row.id));
  const gapRowIds = new Set(gaps.flatMap((gap) => gap.rowIds));
  const gapAnchorIds = new Set(gaps.map((gap) => gap.anchorId));
  const gapInvoiceIds = new Set(gaps.flatMap((gap) => gap.invoiceIds));
  // The invoices raised for one edit alone; a gap invoice's link says nothing about an invoice still to come for its anchor.
  const ownLinks = links.filter((link) => !gapInvoiceIds.has(link.xeroObjectId));
  const linked = new Set(ownLinks.map((link) => link.localId));

  // The edits with an invoice of their own. A gap invoice's row, and an operator's retry of it, is not one; nor is a
  // row withdrawn since it was read as still to come.
  const invoiced = new Set(
    [
      ...notYetLinked.filter(
        (row) =>
          row.localId !== null && !linked.has(row.localId) &&
          (row.operationType === XERO_REQUEUE_OPERATION_TYPE ? !gapAnchorIds.has(row.localId) : createIds.has(row.id) && !gapRowIds.has(row.id)),
      ),
      ...ownLinks.filter((link) => !isInvoiceLinkCancelledInXero(link.metadata)),
    ].map((row) => row.localId),
  );
  // Edits whose money is the caller's to count, or already in the figure.
  const counted = new Set(options.exceptModificationIds);
  let totalCents = 0;
  for (const [id, cents] of billableCents) {
    if (!invoiced.has(id) || counted.has(id)) continue;
    totalCents += cents;
    counted.add(id);
  }
  for (const gap of gaps) {
    if (!gap.bills) continue;
    const editIds = gap.editIds ?? (await editsOfUnlistedGapInvoice(tx, bookingId, gap.anchorId));
    totalCents += gapInvoiceCents(gap.billedCents, editIds.filter((id) => counted.has(id)).map((id) => billableCents.get(id) ?? 0));
    for (const id of editIds) counted.add(id);
  }
  return totalCents;
}

/**
 * What a gap invoice adds to the figure: its own amount, less its edits that are
 * already counted. Never more than it bills, and never below nothing.
 */
function gapInvoiceCents(billedCents: number, countedEditCents: readonly number[]): number {
  return Math.max(0, billedCents - countedEditCents.reduce((sum, cents) => sum + cents, 0));
}

/** The primary invoice's gap invoice this queued row raises or raised; null for an edit's own supplementary invoice. */
function readGapInvoice(row: { localId: string | null; requestPayload: Prisma.JsonValue }) {
  const payload = asRecord(row.requestPayload);
  const billedCents = supplementaryInvoiceBilledCents(payload);
  if (!isPrimaryInvoiceGapPayload(payload) || billedCents === null || row.localId === null) return null;
  return { anchorId: row.localId, billedCents, editIds: readGapBilledChangeIds(payload) };
}

/**
 * The edits of a gap invoice queued before its row listed them: read again from
 * the figures stored with the booking's primary invoice, as the gap check read
 * them. Where those are gone, the one edit it is anchored on.
 */
async function editsOfUnlistedGapInvoice(tx: Prisma.TransactionClient, bookingId: string, anchorId: string): Promise<string[]> {
  const payment = await tx.payment.findUnique({ where: { bookingId }, select: { xeroInvoiceId: true } });
  const stored = payment?.xeroInvoiceId ? await readPrimaryInvoiceFeeAtLink(bookingId, payment.xeroInvoiceId, tx) : null;
  const editIds = stored ? ((await findPrimaryInvoiceGapInvoice(bookingId, stored, tx))?.anchorIds ?? []) : [];
  return editIds.includes(anchorId) ? editIds : [anchorId];
}
