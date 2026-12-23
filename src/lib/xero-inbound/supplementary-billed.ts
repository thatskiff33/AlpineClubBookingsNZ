import type { Prisma } from "@prisma/client";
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
    select: { localId: true },
  });
  const invoiced = new Set([...notYetLinked, ...links].map((row) => row.localId));
  return modifications
    .filter((modification) => invoiced.has(modification.id))
    .reduce((sum, modification) => sum + Math.max(0, modification.priceDiffCents + modification.changeFeeCents), 0);
}
