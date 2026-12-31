import type { Prisma } from "@prisma/client";
import { reductionLeftAfterAskCents, type ReductionAgainstUnpaidAsk } from "@/lib/additional-ask-reduction";
import { bookingOwner, type BookingOwnerSource } from "@/lib/booking-owner";
import { previewPaidReductionCreditGiveBackCents } from "@/lib/booking-modify-credit-give-back";
import { reductionCardBasisCents, type BookingModificationSettlementOptions } from "@/lib/booking-modify-settlement-options";
import type { LoadedBookingForModify } from "@/lib/booking-modify-validation";
import { heldEditBasis } from "@/lib/held-edit-refund";
import type { CalendarDate } from "@/lib/club-time";
import {
  assertEditQuotedFigures,
  EditPriceChangedError,
  editQuotedFigures,
  type EditQuotedFigures,
  type EditQuotedPriceFigures,
} from "@/lib/edit-quoted-figures";

/** What the preview also asks of the same edit (ALP-1230), beside its figures. */
export { editRefundPartlyHeld } from "@/lib/held-edit-refund";

type GiveBackRead = Parameters<typeof previewPaidReductionCreditGiveBackCents>[0];

/**
 * #5516 (`INV-MOD-064`): an edit's figures, price and split, read the one way
 * the preview (`modify-quote`) and both writers (`modifyBookingBatch`,
 * `modifyBookingDates`) all read them: off the edit's one unpaid-ask read and
 * its settlement options, with the applied-credit give-back the preview has
 * always quoted (#3809) for what is left after the ask. A writer calls it on
 * its post-lock re-read, after the options and before any settlement, so the
 * comparison never sees a figure it has itself written: with `quoted`, the
 * member's preview figures, it refuses here (`assertEditQuotedFigures`).
 */
export async function readEditQuotedFigures(
  db: GiveBackRead["db"] & Prisma.TransactionClient,
  {
    booking,
    price,
    reduction,
    settlementOptions,
    todayAtClub,
    quoted,
    advice = false,
  }: {
    booking: GiveBackRead["booking"] & BookingOwnerSource & Pick<LoadedBookingForModify, "status" | "payment">;
    price: EditQuotedPriceFigures;
    reduction: ReductionAgainstUnpaidAsk;
    settlementOptions: BookingModificationSettlementOptions | null;
    /** The day the settlement options were tiered on, resolved before any transaction (`INV-LOCK-004`). */
    todayAtClub: CalendarDate;
    /** The figures the member's preview showed; absent for the preview itself and officer callers. */
    quoted?: EditQuotedFigures;
    /** The preview, which holds no lock (`ModificationRefundCashRead`); every writer omits it. */
    advice?: boolean;
  },
): Promise<EditQuotedFigures> {
  // ALP-1230: held cash is the bank payment's to return, never applied credit's, here as in the settlement.
  const { basisCents: heldBasisCents } = await heldEditBasis(db, { booking, reduction }, { advice });
  const appliedCreditGiveBackCents = await previewPaidReductionCreditGiveBackCents({
    booking,
    ownerMemberId: bookingOwner(booking).memberId ?? null,
    reductionCents: reductionLeftAfterAskCents(reduction),
    cardBasisCents: heldBasisCents + reductionCardBasisCents(settlementOptions),
    todayAtClub,
    db,
  });
  const figures = editQuotedFigures(price, { reduction, settlementOptions, appliedCreditGiveBackCents });
  assertEditQuotedFigures(quoted, figures);
  return figures;
}

/**
 * #5516 (`INV-MOD-064`): an edit's settlement (`applyPaymentAdjustments`), held to the
 * bound figures' give-back and dispute hold. The give-back is settled on the
 * member credit-ledger key's own re-read (`giveBackPaidReductionCredit`), which a
 * Xero applied-credit repair writes under alone, so the door's `lock(1)` read
 * can be stale. The dispute hold is the settlement's own second read
 * (`editReductionDisputeHold`, `INV-PAY-154`): the dispute webhook's insert takes
 * no lock the edit holds, so a dispute committed after the options read is seen
 * only there (PR #5634 review), and a card refund the member was shown would be
 * held for the treasurer. Either is refused inside the writer's transaction, so
 * the settlement's writes roll back, and before anything leaves it. `bound` is
 * absent with no quote. A quote never meets an untiered give-back: the only
 * edits that settle one (a finished-stay or work-party correction) refuse quoted
 * figures at entry (`assertFinishedStayCorrectionCall`,
 * `assertOfficerWorkPartyCorrectionCall`).
 */
export function settledAsQuoted<T extends { appliedCreditGivenBackCents: number; refundHeldForDispute: boolean }>(
  bound: EditQuotedFigures | undefined,
  settled: T,
): T {
  if (!bound) return settled;
  const boundHeld = bound.quotedRefundRoute === "HELD_FOR_DISPUTE";
  if (settled.appliedCreditGivenBackCents !== bound.appliedCreditGiveBackCents || settled.refundHeldForDispute !== boundHeld) {
    throw new EditPriceChangedError({
      ...bound,
      appliedCreditGiveBackCents: settled.appliedCreditGivenBackCents,
      // Only a card refund is ever held (`editQuotedRefundRoute`), so a hold that came or went moves it between these two.
      quotedRefundRoute: settled.refundHeldForDispute === boundHeld ? bound.quotedRefundRoute : boundHeld ? "CARD" : "HELD_FOR_DISPUTE",
    });
  }
  return settled;
}
