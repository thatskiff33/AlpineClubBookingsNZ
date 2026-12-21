import type { BookingNarrativeState } from "@/lib/booking-narrative";
import type { BookingNarrativeTone } from "@/lib/booking-narrative-tone";

/**
 * The tone each booking narrative state is meant to be shown in, written out
 * a second time on purpose: `booking-narrative-tone.ts` is the one map the
 * app reads, and this is the pin its test and both surfaces' tests hold it
 * to. Changing a tone is two edits, the map and this.
 *
 * Exhaustive by type: a new state fails `tsc` here until its tone is chosen.
 */
export const EXPECTED_NARRATIVE_TONE: Record<BookingNarrativeState, BookingNarrativeTone> = {
  payable: "info",
  expired_payable: "info",
  nothing_to_pay: "info",
  paid: "success",
  balance_owing: "warning",
  organiser_pays: "info",
  payment_unconfirmed: "info",
  bumped: "info",
  cancelled_pre_payment: "warning",
  cancelled_post_payment: "warning",
  declined: "danger",
  under_review: "info",
  unknown: "info",
};

export const NARRATIVE_STATES = Object.keys(EXPECTED_NARRATIVE_TONE) as BookingNarrativeState[];
