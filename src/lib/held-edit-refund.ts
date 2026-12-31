/**
 * THE PART OF AN EDIT'S REFUND THAT WAITS FOR AN OFFICER (ALP-1230,
 * `INV-PAY-195`), for the one step every edit door settles through
 * (`applyPaymentAdjustments`), so no door can hold money without a request that
 * says so. `refundableCashForModification` has already left the held money out
 * of what the edit pays; this works out what the edit would have paid of it, by
 * the same basis and tier, and files the request in the door's transaction,
 * under the `lock(1)` every door holds.
 */
import type { Prisma } from "@prisma/client";
import type { ReductionAgainstUnpaidAsk } from "@/lib/additional-ask-reduction";
import type { CalendarDate } from "@/lib/club-time";
import { calculateDualRefundAmounts, daysUntilDate, loadCancellationPolicy } from "@/lib/cancellation";
import { refundableCashBesideHeld, settlementBasisCents } from "@/lib/booking-modify-settlement-options";
import type { BookingModificationSettlementMethod, LoadedBookingForModify } from "@/lib/booking-modify-validation";
import { fileHeldBankRefund, type HeldBankRefund, heldRefundCents } from "@/lib/xero-inbound/unproved-note-refund";

export type HeldEditRefund = {
  /** The part of the reduction's basis held back: money this edit owes, whichever way it goes in the end. */
  basisCents: number;
  /** What this edit newly put on hold, which the member is told. */
  heldForCheckCents: number;
};

const NOTHING_HELD: HeldEditRefund = { basisCents: 0, heldForCheckCents: 0 };

/** The edit's reduction, under the locks its door holds. `reduction` is the door's one read of the unpaid ask. */
type HeldEdit = { booking: LoadedBookingForModify; reduction: ReductionAgainstUnpaidAsk };

/** How much of the reduction's basis is held back, and the basis with any amount left alone. Reads only. */
export async function heldEditBasis(tx: Prisma.TransactionClient, { booking, reduction }: HeldEdit): Promise<{ basisCents: number; held: HeldBankRefund | null; basisLeavingAlone: (leftAloneCents: number) => number }> {
  const netChargeCents = reduction.netChargeLeftCents;
  if (netChargeCents >= 0 || !booking.payment) return { basisCents: 0, held: null, basisLeavingAlone: () => 0 };
  const { cashCents, held } = await refundableCashBesideHeld(tx, booking.payment, reduction);
  const basisLeavingAlone = (leftAloneCents: number) => settlementBasisCents(booking, netChargeCents, Math.max(0, cashCents - leftAloneCents)) ?? 0;
  // What a request already waiting promises was held by an earlier refund, not by this one.
  return { basisCents: held ? basisLeavingAlone(held.waiting?.cents ?? 0) - basisLeavingAlone(held.heldCents) : 0, held, basisLeavingAlone };
}

export async function holdEditRefund(
  tx: Prisma.TransactionClient,
  { settlementMethod, todayAtClub, untiered, ...edit }: HeldEdit & {
    /** Undefined where nothing was left to offer a choice about: the request is paid by bank transfer, so the card tier. */
    settlementMethod: BookingModificationSettlementMethod | undefined;
    todayAtClub: CalendarDate;
    /** The edit returns its reduction in full, with no cancellation tier. */
    untiered: boolean;
  },
): Promise<HeldEditRefund> {
  const { basisCents, held, basisLeavingAlone } = await heldEditBasis(tx, edit);
  if (!held || basisCents <= 0) return NOTHING_HELD;
  const { checkIn, lodgeId } = edit.booking;
  const policy = untiered ? null : await loadCancellationPolicy(checkIn, lodgeId, tx);
  const refundOfBasis = (basis: number) => {
    if (policy === null || basis === 0) return basis;
    const { cardRefundAmountCents, creditRefundAmountCents } = calculateDualRefundAmounts(basis, daysUntilDate(checkIn, todayAtClub), policy);
    return settlementMethod === "credit" ? creditRefundAmountCents : cardRefundAmountCents;
  };
  const requestCents = heldRefundCents(held, (leftAloneCents) => refundOfBasis(basisLeavingAlone(leftAloneCents)));
  return { basisCents, heldForCheckCents: await fileHeldBankRefund(tx, held, requestCents) };
}
