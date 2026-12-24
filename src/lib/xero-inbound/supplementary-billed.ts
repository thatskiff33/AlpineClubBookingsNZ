import type { Prisma } from "@prisma/client";
import { isInvoiceLinkCancelledInXero } from "@/lib/xero-cancelled-invoice-status";
import { resolvedSupplementaryInvoiceOperationsWhere, supplementaryInvoiceStillComingWhere } from "@/lib/xero-supplementary-invoice-statuses";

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
 */
export async function supplementaryBilledCents(
  tx: Prisma.TransactionClient,
  bookingId: string,
  options: { exceptModificationIds?: readonly string[]; notYetLinked?: boolean } = {},
): Promise<number> {
  const modifications = (
    await tx.bookingModification.findMany({
      where: { bookingId },
      select: { id: true, priceDiffCents: true, changeFeeCents: true },
    })
  ).filter((modification) => !options.exceptModificationIds?.includes(modification.id));
  if (modifications.length === 0) return 0;
  const anchors = modifications.map(({ id }) => ({ localModel: "BookingModification" as const, localId: id }));
  const notYetLinked = options.notYetLinked
    ? await tx.xeroSyncOperation.findMany({
        where: { OR: anchors.flatMap((anchor) => [supplementaryInvoiceStillComingWhere(anchor), resolvedSupplementaryInvoiceOperationsWhere(anchor)]) },
        select: { localId: true },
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
    select: { localId: true, metadata: true },
  });
  const linked = new Set(links.map((link) => link.localId));
  const invoiced = new Set(
    [...notYetLinked.filter((row) => row.localId !== null && !linked.has(row.localId)), ...links.filter((link) => !isInvoiceLinkCancelledInXero(link.metadata))].map(
      (row) => row.localId,
    ),
  );
  return modifications
    .filter((modification) => invoiced.has(modification.id))
    .reduce((sum, modification) => sum + Math.max(0, modification.priceDiffCents + modification.changeFeeCents), 0);
}
