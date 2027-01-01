// Split out of `booking-guest-acceptance-reprice.ts` (#3829, composing epic
// #3813 with main, to keep that module inside its size budget): the D-3813-5
// return route a guest's acceptance re-price settles by. Code moved verbatim.

import type { Prisma } from "@prisma/client";

import {
  assertReductionReadForNet,
  reductionLeftAfterAskCents,
  type ReductionAgainstUnpaidAsk,
} from "@/lib/additional-ask-reduction";
import type { LoadedBookingForModify } from "@/lib/booking-modify";
import {
  calculateFullReductionSettlementOptions,
  type BookingModificationSettlementOptions,
} from "@/lib/booking-modify-settlement";
import { fullReductionLockedReads, refundableCashForModification } from "@/lib/booking-modify-settlement-options";
import { lockBookingRowForOwnerRead } from "@/lib/booking-row-lock";
import { heldEditBasis } from "@/lib/held-edit-refund";
import { bookingOwner } from "@/lib/booking-owner";
import { hasCapturedPayment, isSettledBookingStatus } from "@/lib/booking-payment-state";
import { isPaidLikeBookingStatus } from "@/lib/booking-status";
import type { CalendarDate } from "@/lib/club-time";
import { deriveBookingAppliedCreditCents, lockMemberCreditLedger } from "@/lib/member-credit";
import { organiserCardCanReturnInFull } from "@/lib/organiser-child-refund";

export type CreditReturn = { amountCents: number; memberId: string };

export type FullReductionReturnRoute =
  | { kind: "none" }
  | {
      kind: "money-back";
      /** Null where all of the cash is on hold while an officer checks a credit note (`holdEditRefund`, `INV-PAY-196`). */
      settlementOptions: BookingModificationSettlementOptions | null;
      /** The part of the reduction the cash could not cover, paid with credit (D-3813-5). */
      creditRemainder: CreditReturn | null;
    }
  | ({ kind: "account-credit" } & CreditReturn);

/**
 * D-3813-5: how the whole of a reduction goes back the way the booking was
 * paid, or null when it cannot go back in full. `none` is a booking whose
 * payment is not captured (it simply costs less) and every non-reduction.
 *
 * Cash first, up to what is still refundable, then credit for the rest. The
 * credit share is returned by netting the applied credit down to the new price
 * (`clampAppliedCreditToBookingPrice`), which gives back exactly the remainder
 * only when the refundable cash and the credit applied together ARE the price
 * — so that is the test, read under the member's ledger lock, which the return
 * then re-takes, so the two agree. An organisation holds no credit, so a
 * reduction its cash cannot cover cannot go back at all.
 */
export async function fullReductionReturnRoute(
  tx: Prisma.TransactionClient,
  booking: LoadedBookingForModify,
  priceDiffCents: number,
  /**
   * #3954: the reduction set against the booking's unpaid ask, read ONCE by the
   * re-price (`readReductionAgainstUnpaidAsk`) and handed to
   * `applyPaymentAdjustments` too, which retires that ask; only what is left
   * goes back here.
   */
  reduction: ReductionAgainstUnpaidAsk,
  todayAtClub: CalendarDate,
): Promise<FullReductionReturnRoute | null> {
  assertReductionReadForNet(reduction, priceDiffCents, booking.id);
  const reductionCents = reductionLeftAfterAskCents(reduction);
  if (reductionCents === 0) return { kind: "none" };
  const capturedCash = isSettledBookingStatus(booking.status) && hasCapturedPayment(booking.payment);
  if (!capturedCash && !isPaidLikeBookingStatus(booking.status)) return { kind: "none" };
  // Captured cash: the edit's money-back arm, at 100% and never above what is
  // still refundable (`calculateFullReductionSettlementOptions`); null once a
  // card has been refunded in full.
  // The edit's one cash basis (#4872, `INV-PAY-150`): open hand-backs and a
  // live superseded capture are not cash this re-price can return.
  const settlementOptions = capturedCash
    ? calculateFullReductionSettlementOptions({
        booking,
        netChargeCents: reduction.netChargeLeftCents,
        refundableCashCents: await refundableCashForModification(tx, booking.payment, reduction),
        todayAtClub,
        // #5061 follow-up (`INV-PAY-154`), #5303: read under the acceptance's locks.
        ...(await fullReductionLockedReads(tx, booking)),
      })
    : null;
  // #3653 (composed by #3829): an organiser-paid child's cash goes back to the
  // organiser's card. Asked here, before anything is written, whether that card
  // can return it in full - else the refund plan or its reservation would refuse
  // after the codes moved and fail the guest's whole acceptance. #3949: one the
  // organiser paid by Internet Banking goes back by a hand-back instead, which
  // has no card to ask (`organiserCardCanReturnInFull` answers true for it).
  if (
    settlementOptions?.returnsToOrganiser &&
    booking.payment &&
    !(await organiserCardCanReturnInFull(tx, booking, booking.payment, settlementOptions.cardRefundAmountCents))
  ) {
    return null;
  }
  // ALP-1230 (`INV-PAY-196`): the cash on hold comes back as cash, once an officer has checked, so it is cash here too.
  const { basisCents: heldCents } = await heldEditBasis(tx, { booking, reduction });
  const cashCents = (settlementOptions?.basisAmountCents ?? 0) + heldCents;
  if (cashCents > 0 && cashCents === reductionCents) {
    // ALP-1230: the booking row before the held request is filed, as a member merge takes them; it is updated here anyway.
    if (heldCents > 0) await lockBookingRowForOwnerRead(tx, booking.id);
    return { kind: "money-back", settlementOptions, creditRemainder: null };
  }
  const creditHolder = bookingOwner(booking).memberId;
  if (creditHolder === null) return null;
  await lockMemberCreditLedger(creditHolder, tx);
  const appliedCreditCents = await deriveBookingAppliedCreditCents(booking.id, tx);
  // The unpaid ask is the part of the price nobody paid (#3954).
  if (appliedCreditCents + cashCents + reduction.ask.askCents !== booking.finalPriceCents) return null;
  const creditReturn = { amountCents: reductionCents - cashCents, memberId: creditHolder };
  return cashCents > 0
    ? { kind: "money-back", settlementOptions, creditRemainder: creditReturn }
    : { kind: "account-credit", ...creditReturn };
}
