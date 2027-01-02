/**
 * WHAT ONE OLD EDIT OWES THE LEDGER (#3583 PR 2; split from
 * `booking-ledger-back-post.ts` for size, #4521): its change fee alone, and the
 * figure it moved the price by. Pure, through the edit planner itself.
 */
import type { BookingModification } from "@prisma/client";

import type { BackPostRefusal } from "@/lib/booking-ledger-back-post-report";
import { planModificationChargeLines, type ModificationPostingPlan } from "@/lib/booking-ledger-modification-posting";
import type { BookingLedgerCensusRow } from "@/lib/booking-ledger-projection-census-row";
import { parseModificationLines, sumModificationLines, type ModificationPricingSide } from "@/lib/booking-modification-lines";

const EMPTY_SIDE: ModificationPricingSide = { guests: [], promoAdjustmentCents: 0 };

/**
 * One edit's change fee alone, through the edit planner itself: with no nights
 * on either side it plans exactly the `CHANGE_FEE` line a live edit posts,
 * under the same key and anchor.
 */
export function changeFeeOnlyPlan(bookingId: string, lodgeId: string, modificationId: string, changeFeeCents: number): ModificationPostingPlan {
  return planModificationChargeLines({
    bookingId,
    lodgeId,
    bookingModificationId: modificationId,
    before: EMPTY_SIDE,
    after: EMPTY_SIDE,
    changeFeeCents,
    expectedCents: changeFeeCents,
    postedLines: [],
  });
}

/** The figure an unposted edit moved the price by, checked against its own stored lines. */
export function editMovementCents(
  modification: Pick<BookingModification, "id" | "modificationType" | "priceDiffCents" | "priceLines">,
  census: BookingLedgerCensusRow,
): { cents: number } | { refusal: BackPostRefusal; detail: string; lineCents?: number } {
  if (modification.modificationType === "PRICE_REBASE") {
    const rebase = census.modifications.find((row) => row.id === modification.id)?.reviewRebase ?? null;
    if (!rebase) return { refusal: "REBASE_MOVEMENT_UNREADABLE", detail: `re-price ${modification.id} records no readable movement` };
    return { cents: rebase.movementCents };
  }
  if (modification.priceLines !== null) {
    const lines = parseModificationLines(modification.priceLines);
    const total = lines === null ? null : sumModificationLines(lines);
    if (total !== modification.priceDiffCents) {
      return {
        refusal: "PRICE_LINES_DISAGREE",
        detail: `edit ${modification.id}: stored lines come to ${total ?? "unreadable"}, its price difference is ${modification.priceDiffCents}`,
        ...(total === null ? {} : { lineCents: total }),
      };
    }
  }
  return { cents: modification.priceDiffCents };
}
