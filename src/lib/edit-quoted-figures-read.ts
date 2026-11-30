import { reductionLeftAfterAskCents, type ReductionAgainstUnpaidAsk } from "@/lib/additional-ask-reduction";
import { bookingOwner, type BookingOwnerSource } from "@/lib/booking-owner";
import { previewPaidReductionCreditGiveBackCents } from "@/lib/booking-modify-credit-give-back";
import type { BookingModificationSettlementOptions } from "@/lib/booking-modify-settlement-options";
import type { CalendarDate } from "@/lib/club-time";
import { editQuotedFigures, type EditQuotedFigures, type EditQuotedPriceFigures } from "@/lib/edit-quoted-figures";

type GiveBackRead = Parameters<typeof previewPaidReductionCreditGiveBackCents>[0];

/**
 * #5516 (`INV-MOD-064`): an edit's figures, price and split, read the one way
 * the preview (`modify-quote`) and both writers (`modifyBookingBatch`,
 * `modifyBookingDates`) all read them: off the edit's one unpaid-ask read and
 * its settlement options, with the applied-credit give-back the preview has
 * always quoted (#3809) for what is left after the ask. A writer calls it on
 * its post-lock re-read, after the options and before any settlement, so the
 * comparison never sees a figure it has itself written.
 */
export async function readEditQuotedFigures(
  db: GiveBackRead["db"],
  {
    booking,
    price,
    reduction,
    settlementOptions,
    todayAtClub,
  }: {
    booking: GiveBackRead["booking"] & BookingOwnerSource;
    price: EditQuotedPriceFigures;
    reduction: ReductionAgainstUnpaidAsk;
    settlementOptions: BookingModificationSettlementOptions | null;
    /** The day the settlement options were tiered on, resolved before any transaction (`INV-LOCK-004`). */
    todayAtClub: CalendarDate;
  },
): Promise<EditQuotedFigures> {
  const appliedCreditGiveBackCents = await previewPaidReductionCreditGiveBackCents({
    booking,
    ownerMemberId: bookingOwner(booking).memberId ?? null,
    reductionCents: reductionLeftAfterAskCents(reduction),
    cardBasisCents: settlementOptions?.basisAmountCents ?? 0,
    todayAtClub,
    db,
  });
  return editQuotedFigures(price, { reduction, settlementOptions, appliedCreditGiveBackCents });
}
