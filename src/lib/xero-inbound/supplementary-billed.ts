import type { Prisma } from "@prisma/client";

/**
 * What the booking's own supplementary invoices bill: the edits that raised one
 * (an active `SUPPLEMENTARY_INVOICE` link), each its price change plus fee. That
 * money, paid or not, is never on the primary invoice's receipt (`INV-PAY-125`).
 * `exceptModificationIds` leaves out edits whose money the caller counts itself.
 */
export async function supplementaryBilledCents(
  tx: Prisma.TransactionClient,
  bookingId: string,
  exceptModificationIds: readonly string[] = [],
): Promise<number> {
  const modifications = (
    await tx.bookingModification.findMany({
      where: { bookingId },
      select: { id: true, priceDiffCents: true, changeFeeCents: true },
    })
  ).filter((modification) => !exceptModificationIds.includes(modification.id));
  if (modifications.length === 0) return 0;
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
  const invoiced = new Set(links.map((link) => link.localId));
  return modifications
    .filter((modification) => invoiced.has(modification.id))
    .reduce((sum, modification) => sum + Math.max(0, modification.priceDiffCents + modification.changeFeeCents), 0);
}
