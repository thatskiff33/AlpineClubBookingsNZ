import { reductionLeftAfterAskCents, type ReductionAgainstUnpaidAsk } from "@/lib/additional-ask-reduction";
import { bookingOwner, type BookingOwnerSource } from "@/lib/booking-owner";
import { previewPaidReductionCreditGiveBackCents } from "@/lib/booking-modify-credit-give-back";
import { reductionCardBasisCents, type BookingModificationSettlementOptions } from "@/lib/booking-modify-settlement-options";
import type { CalendarDate } from "@/lib/club-time";
import {
  assertEditQuotedFigures,
  EditPriceChangedError,
  editQuotedFigures,
  type EditQuotedFigures,
  type EditQuotedPriceFigures,
} from "@/lib/edit-quoted-figures";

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
  db: GiveBackRead["db"],
  {
    booking,
    price,
    reduction,
    settlementOptions,
    todayAtClub,
    quoted,
  }: {
    booking: GiveBackRead["booking"] & BookingOwnerSource;
    price: EditQuotedPriceFigures;
    reduction: ReductionAgainstUnpaidAsk;
    settlementOptions: BookingModificationSettlementOptions | null;
    /** The day the settlement options were tiered on, resolved before any transaction (`INV-LOCK-004`). */
    todayAtClub: CalendarDate;
    /** The figures the member's preview showed; absent for the preview itself and officer callers. */
    quoted?: EditQuotedFigures;
  },
): Promise<EditQuotedFigures> {
  const appliedCreditGiveBackCents = await previewPaidReductionCreditGiveBackCents({
    booking,
    ownerMemberId: bookingOwner(booking).memberId ?? null,
    reductionCents: reductionLeftAfterAskCents(reduction),
    cardBasisCents: reductionCardBasisCents(settlementOptions),
    todayAtClub,
    db,
  });
  const figures = editQuotedFigures(price, { reduction, settlementOptions, appliedCreditGiveBackCents });
  assertEditQuotedFigures(quoted, figures);
  return figures;
}

/**
 * #5516 (`INV-MOD-064`): an edit's settlement (`applyPaymentAdjustments`), held to the
 * bound figures' give-back. The give-back is settled on the member
 * credit-ledger key's own re-read (`giveBackPaidReductionCredit`), which a
 * Xero applied-credit repair writes under alone, so the door's `lock(1)` read
 * can be stale. Refused inside the writer's transaction, so the give-back's
 * writes roll back, and before anything leaves it. `bound` is absent with no
 * quote. A quote never meets an untiered give-back: the only edits that settle
 * one (a finished-stay or work-party correction) refuse quoted figures at entry
 * (`assertFinishedStayCorrectionCall`, `assertOfficerWorkPartyCorrectionCall`).
 */
export function settledAsQuoted<T extends { appliedCreditGivenBackCents: number }>(
  bound: EditQuotedFigures | undefined,
  settled: T,
): T {
  if (bound && settled.appliedCreditGivenBackCents !== bound.appliedCreditGiveBackCents) {
    throw new EditPriceChangedError({ ...bound, appliedCreditGiveBackCents: settled.appliedCreditGivenBackCents });
  }
  return settled;
}
