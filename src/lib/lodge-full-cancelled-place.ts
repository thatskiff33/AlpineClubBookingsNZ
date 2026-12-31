/**
 * ALP-1376: WHOSE place a lodge-full cancellation took, and the words the
 * member's email, the officers' notice and their editable bodies say it in.
 *
 * A split booking (#738) has two halves with one owner: the member's own, and
 * their guests' provisional one, which is paid for later. When only the guests'
 * half is cancelled the member may still have a paid place, so telling them they
 * have none could stop them travelling. Which case it is, is read as each notice
 * is sent (`lodgeFullCancelledPlace`, `lodge-full-cancellation-notices.ts`).
 * Words only, so the email registry can preview them.
 */
import { splitGuestPortionOwnBookingLine } from "@/lib/email-message-notes";

/**
 * `whole`: the owner has no place left. `guests-own-confirmed` and
 * `guests-own-unsettled`: only their guests' half was cancelled, and their own
 * half stands, confirmed or not settled yet.
 */
export type LodgeFullCancelledPlace = "whole" | "guests-own-confirmed" | "guests-own-unsettled";

interface PlaceCopy {
  /** The member's heading and subject. */
  memberHeading: string;
  /** The member's opening, after "Hi <name>,". */
  memberNote: string;
  /** The officers' heading and subject. */
  officersHeading: string;
  /** The officers' note, after "came through after the lodge had filled, so". */
  officersNote: string;
}

const guestsOnly = (ownConfirmed: boolean): PlaceCopy => ({
  memberHeading: "Your Guests' Place Was Cancelled: the Lodge Was Full",
  memberNote: `the lodge filled up before your payment for your guests came through, so your guests' place has been cancelled. ${splitGuestPortionOwnBookingLine(ownConfirmed)}`,
  officersHeading: "Guests' Place Cancelled: Lodge Full When Payment Arrived",
  officersNote: `the place for their guests was cancelled automatically. ${ownConfirmed ? "Their own booking is unaffected and remains confirmed." : "Their own linked booking has not been changed by this."}`,
});

export const LODGE_FULL_PLACE_COPY: Readonly<Record<LodgeFullCancelledPlace, PlaceCopy>> = {
  whole: {
    memberHeading: "Booking Cancelled: the Lodge Was Full",
    memberNote: "the lodge filled up before your payment came through, so your booking has been cancelled. You no longer have a place on these dates.",
    officersHeading: "Booking Cancelled: Lodge Full When Payment Arrived",
    officersNote: "the booking was cancelled automatically.",
  },
  "guests-own-confirmed": guestsOnly(true),
  "guests-own-unsettled": guestsOnly(false),
};
