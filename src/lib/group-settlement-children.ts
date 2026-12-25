/**
 * The children an organiser pays for, as a group settlement reads them. Split
 * from `group-settlement.ts` (ALP-1113) so the apply and the card attach total
 * the group with one query.
 */
import { BookingStatus, type Prisma } from "@prisma/client";
import type { GroupSettlementChildWorth } from "@/lib/group-settlement-invoice-binding";
import { prisma } from "@/lib/prisma";

/** Statuses an organiser-settled child can hold before it is settled. */
export const SETTLEABLE_CHILD_STATUSES = [
  BookingStatus.PAYMENT_PENDING,
  BookingStatus.CONFIRMED,
] as const;

/** #3750: the fee recorded on a child's payment, read with its price. */
export const CHILD_FEE_SELECT = { select: { changeFeeCents: true } } as const;

/** A child whose bed is held for a payment the organiser has not completed. */
export const HELD_CHILD_WHERE = {
  organiserSettled: true,
  deletedAt: null,
  status: BookingStatus.CONFIRMED,
} as const satisfies Prisma.BookingWhereInput;

export interface SettleableChild extends GroupSettlementChildWorth {
  id: string;
  status: BookingStatus;
}

/** All organiser-settled children of the group still awaiting settlement. */
export async function loadSettleableChildren(
  organiserBookingId: string
): Promise<SettleableChild[]> {
  return prisma.booking.findMany({
    where: {
      parentBookingId: organiserBookingId,
      organiserSettled: true,
      deletedAt: null,
      status: { in: [...SETTLEABLE_CHILD_STATUSES] },
    },
    select: { id: true, finalPriceCents: true, status: true, payment: CHILD_FEE_SELECT },
  });
}

/** The children a payment settles as they stand under `lock(1)`: the apply's, and the card attach's re-total. */
export async function loadConfirmedChildren(tx: Prisma.TransactionClient, organiserBookingId: string) {
  return tx.booking.findMany({
    where: { parentBookingId: organiserBookingId, ...HELD_CHILD_WHERE },
    select: {
      id: true,
      finalPriceCents: true,
      payment: CHILD_FEE_SELECT,
      checkIn: true,
      checkOut: true,
      lodgeId: true,
    },
  });
}
