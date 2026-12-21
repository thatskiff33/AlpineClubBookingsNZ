/**
 * The tone each booking narrative state is shown in: the one map the booking
 * page's banner and the public pay link's card both read (`INV-SSOT-001`,
 * `INV-PAY-177`). Each surface keeps only its own tone -> classes and icon
 * table; neither chooses a tone for a state.
 *
 * Before #4069's follow-up (ALP-1040) each surface kept its own state -> tone
 * table and the two disagreed on `declined`: red on the booking page, amber on
 * the pay link.
 *
 * The tones, in `chip-tones.ts`'s semantic vocabulary:
 *
 * - `success`: the money is in. Only `paid`, so no state the cash cover could
 *   not prove looks like "paid" (#4069 stage 2).
 * - `warning`: the reader should look at money. A balance is still owed, or a
 *   cancellation says what became of a payment.
 * - `danger`: the club said no. Only `declined`, as the booking page's banner
 *   already drew it; a cancellation is not a refusal.
 * - `info`: everything else. A state that asks for a payment is calm here: the
 *   pay step beside it does the asking.
 *
 * Typed by the state union, so a new state fails `tsc` until its tone is
 * chosen. `booking-narrative-tone.test.ts` pins every choice and
 * `booking-narrative-tone-one-home.test.ts` refuses a second map.
 *
 * Type-only imports: the pay link's card is a client component.
 */
import type { BookingNarrativeState } from "@/lib/booking-narrative";
import type { SemanticTone } from "@/lib/chip-tones";

/** A narrative always says something, so it is never `neutral`. */
export type BookingNarrativeTone = Exclude<SemanticTone, "neutral">;

const BOOKING_NARRATIVE_TONES: Record<BookingNarrativeState, BookingNarrativeTone> = {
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

/**
 * The tone for a narrative state. Takes a string because the pay link reads
 * its state off the wire: a state this build does not know (a newer server
 * behind a cached page) is shown as `unknown` is.
 */
export function bookingNarrativeTone(state: string): BookingNarrativeTone {
  return Object.hasOwn(BOOKING_NARRATIVE_TONES, state)
    ? BOOKING_NARRATIVE_TONES[state as BookingNarrativeState]
    : BOOKING_NARRATIVE_TONES.unknown;
}
