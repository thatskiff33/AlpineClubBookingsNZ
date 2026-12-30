/**
 * The children an organiser pays for, as a group settlement reads them. Split
 * from `group-settlement.ts` (ALP-1113) so the apply and the card attach total
 * the group with one query.
 */
import { BookingStatus, type Prisma } from "@prisma/client";
import type { GroupSettlementChildWorth } from "@/lib/group-settlement-invoice-binding";
import { openReviewDoesNotBlockNewPaymentFilter } from "@/lib/booking-review";
import { organiserHasPaidSettlement } from "@/lib/group-organiser-paid";
import { prisma } from "@/lib/prisma";
import { committedGroupChildrenWhere } from "@/lib/xero-group-settlement-invoice-children";

/** Statuses an organiser-settled child can hold before it is settled. */
export const SETTLEABLE_CHILD_STATUSES = [
  BookingStatus.PAYMENT_PENDING,
  BookingStatus.CONFIRMED,
] as const;

/** A joiner the organiser has yet to pay for, holding a bed or waiting for one. */
export const SETTLEABLE_CHILD_WHERE = {
  organiserSettled: true,
  deletedAt: null,
  status: { in: [...SETTLEABLE_CHILD_STATUSES] },
} satisfies Prisma.BookingWhereInput;

/** #3750: the fee recorded on a child's payment, read with its price. */
export const CHILD_FEE_SELECT = { select: { changeFeeCents: true } } as const;

export interface SettleableChild extends GroupSettlementChildWorth {
  id: string;
  status: BookingStatus;
}

/**
 * All organiser-settled children of the group still awaiting settlement. One
 * whose review keeps it from being paid is left out, as a parked one is
 * (ALP-1276, `INV-MOD-013`).
 */
export async function loadSettleableChildren(
  organiserBookingId: string
): Promise<SettleableChild[]> {
  return prisma.booking.findMany({
    where: { parentBookingId: organiserBookingId, ...SETTLEABLE_CHILD_WHERE, ...openReviewDoesNotBlockNewPaymentFilter() },
    select: { id: true, finalPriceCents: true, status: true, payment: CHILD_FEE_SELECT },
  });
}

/** ALP-1126: the organiser's booking of the group this card payment has paid for, or null when it has paid for none. */
export async function organiserBookingPaidByIntent(
  db: Prisma.TransactionClient,
  stripePaymentIntentId: string
): Promise<string | null> {
  const settlement = await db.groupBookingSettlement.findUnique({
    where: { stripePaymentIntentId },
    select: { status: true, groupBooking: { select: { organiserBookingId: true } } },
  });
  return settlement && organiserHasPaidSettlement(settlement) ? settlement.groupBooking.organiserBookingId : null;
}

/** The children a payment settles as they stand under `lock(1)`: the apply's, and the card attach's re-total. */
export async function loadConfirmedChildren(tx: Prisma.TransactionClient, organiserBookingId: string) {
  return tx.booking.findMany({
    where: committedGroupChildrenWhere(organiserBookingId),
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
