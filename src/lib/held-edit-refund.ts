/**
 * THE PART OF AN EDIT'S REFUND THAT WAITS FOR AN OFFICER (ALP-1230,
 * `INV-PAY-196`), for the one step every edit door settles through
 * (`applyPaymentAdjustments`), so no door can hold money without a request that
 * says so. `refundableCashForModification` has already left the held money out
 * of what the edit pays; this works out what the edit would have paid of it, by
 * the same basis and tier, and files the request in the door's transaction,
 * under the `lock(1)` every door holds.
 */
import { PaymentSource, type Prisma } from "@prisma/client";
import type { ReductionAgainstUnpaidAsk } from "@/lib/additional-ask-reduction";
import type { ClubFormat } from "@/lib/club-format";
import { hasCapturedPayment, isSettledBookingStatus } from "@/lib/booking-payment-state";
import { splitHeldRefund } from "@/lib/held-refund-request";
import type { CalendarDate } from "@/lib/club-time";
import { calculateDualRefundAmounts, daysUntilDate, loadCancellationPolicy } from "@/lib/cancellation";
import { type ModificationRefundCashRead, refundableCashBesideHeld, settlementBasisCents } from "@/lib/booking-modify-settlement-options";
import type { BookingModificationSettlementMethod, LoadedBookingForModify } from "@/lib/booking-modify-validation";
import logger from "@/lib/logger";
import { fileHeldBankRefund, type HeldBankRefund, type HeldTaskCheck, heldTaskCheck, sendOwedBankRefundHeldAlerts } from "@/lib/xero-inbound/unproved-note-refund";

export type HeldEditRefund = {
  /** The part of the reduction's basis held back: money this edit owes, whichever way it goes in the end. */
  basisCents: number;
  /** What the booking has on hold once this edit added to it, which the member is told; 0 where it added nothing. */
  heldForCheckCents: number;
  /** Where an officer's task pays it instead: the check that task carries. */
  refundCheck: HeldTaskCheck | null;
};

export const NOTHING_HELD: HeldEditRefund = { basisCents: 0, heldForCheckCents: 0, refundCheck: null };

/** The edit's reduction, under the locks its door holds. `reduction` is the door's one read of the unpaid ask. */
export type HeldEdit<Booking = Pick<LoadedBookingForModify, "status" | "payment">> = { booking: Booking; reduction: ReductionAgainstUnpaidAsk };

/** How much of the reduction's basis is held back, and the basis with any amount left alone. Reads only. */
export async function heldEditBasis(tx: Prisma.TransactionClient, { booking, reduction }: HeldEdit, read: ModificationRefundCashRead = {}): Promise<{ basisCents: number; held: HeldBankRefund | null; basisLeavingAlone: (leftAloneCents: number) => number }> {
  const netChargeCents = reduction.netChargeLeftCents;
  if (netChargeCents >= 0 || booking.payment?.source !== PaymentSource.INTERNET_BANKING || !isSettledBookingStatus(booking.status) || !hasCapturedPayment(booking.payment)) return { basisCents: 0, held: null, basisLeavingAlone: () => 0 };
  const { cashCents, held } = await refundableCashBesideHeld(tx, booking.payment, reduction, read);
  const basisLeavingAlone = (leftAloneCents: number) => settlementBasisCents(booking, netChargeCents, Math.max(0, cashCents - leftAloneCents)) ?? 0;
  // What is already gone or promised is not this edit's to hold.
  return { basisCents: held ? basisLeavingAlone(held.spokenForCents) - basisLeavingAlone(held.heldCents) : 0, held, basisLeavingAlone };
}

type HeldEditTerms = HeldEdit<Pick<LoadedBookingForModify, "status" | "payment" | "checkIn" | "lodgeId">> & {
  /** Undefined where nothing was left to offer a choice about: the request is paid by bank transfer, so the card tier. */
  settlementMethod: BookingModificationSettlementMethod | undefined;
  todayAtClub: CalendarDate;
  /** The edit returns its reduction in full, with no cancellation tier. */
  untiered: boolean;
};

/** What the policy would pay of the reduction with the held money and without it; null where nothing is held. Reads only. */
async function sizeHeldEditRefund(tx: Prisma.TransactionClient, { settlementMethod, todayAtClub, untiered, ...edit }: HeldEditTerms, read?: ModificationRefundCashRead) {
  const { basisCents, held, basisLeavingAlone } = await heldEditBasis(tx, edit, read);
  if (!held) return null;
  const { checkIn, lodgeId } = edit.booking;
  const policy = untiered ? null : await loadCancellationPolicy(checkIn, lodgeId, tx);
  const refundOfBasis = (basis: number) => {
    if (policy === null || basis === 0) return basis;
    const { cardRefundAmountCents, creditRefundAmountCents } = calculateDualRefundAmounts(basis, daysUntilDate(checkIn, todayAtClub), policy);
    return settlementMethod === "credit" ? creditRefundAmountCents : cardRefundAmountCents;
  };
  return { basisCents, held, ...splitHeldRefund(held, (leftAloneCents) => refundOfBasis(basisLeavingAlone(leftAloneCents))) };
}

/** What saving this edit would put on hold, for each way its refund can go back, for the preview to say: never the money before the policy. */
export async function editRefundHeldCents(db: Prisma.TransactionClient, edit: Omit<HeldEditTerms, "settlementMethod">): Promise<{ card: number; credit: number }> {
  const editHeldCents = async (settlementMethod: BookingModificationSettlementMethod) =>
    (await sizeHeldEditRefund(db, { ...edit, settlementMethod }, { advice: true }))?.newlyHeldCents ?? 0;
  return { card: await editHeldCents("card"), credit: await editHeldCents("credit") };
}

export async function holdEditRefund(tx: Prisma.TransactionClient, edit: HeldEditTerms): Promise<HeldEditRefund> {
  const sized = await sizeHeldEditRefund(tx, edit);
  if (!sized) return NOTHING_HELD;
  const { basisCents, held, wholeCents, owedIfSecondCents, newlyHeldCents } = sized;
  const refundCheck = heldTaskCheck(held, { payCents: wholeCents, owedIfSecondCents });
  if (basisCents <= 0) return { ...NOTHING_HELD, refundCheck };
  const request = await fileHeldBankRefund(tx, held, newlyHeldCents);
  return { basisCents, heldForCheckCents: newlyHeldCents > 0 ? (request?.cents ?? 0) : 0, refundCheck };
}

/** What an edit's result says of a held refund, for the officers' notice. */
export type HeldRefundToTell = { paymentId: string | null; heldForCheckCents: number; refundCheckRaised: boolean };

/** After an edit commits: the officers are told what it put on hold, or has a task of theirs to check. Best effort; the inbound cron sends one lost here. */
export async function tellOfficersOfHeldEditRefund({ paymentId, heldForCheckCents, refundCheckRaised }: HeldRefundToTell, format: ClubFormat): Promise<void> {
  if (paymentId === null || (heldForCheckCents <= 0 && !refundCheckRaised)) return;
  await sendOwedBankRefundHeldAlerts({ paymentId }, format).catch((err: unknown) => logger.error({ err, paymentId }, "Failed to send the held refund's notice after an edit"));
}
