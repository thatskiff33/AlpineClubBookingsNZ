"use client";

import { useState } from "react";
import { useClubFormat } from "@/components/club-format-provider";
import {
  lateRefusal,
  lateRequestSent,
  lateSuccess,
  partyInWords,
  stayInWords,
  stillWaitingForEarlier,
  type BookingPressAction,
} from "@/lib/late-booking-answer";

/**
 * The way on when a request never answers. A reload frees the buttons and brings
 * back the kept work with the same press key, so a press then finds the booking
 * if it was made after all (`INV-PAY-182`). My Bookings comes first, because a
 * page that replaces a request keeps neither.
 */
const IF_NONE_COMES =
  "If none comes within a few minutes, open My Bookings to see whether it was made, then reload this page and go on from there.";

/** What the page is told about a booking it no longer shows. A new object each time, so the same words said twice are two. */
export interface LateAnswer {
  message: string;
  /** The booking a refused repeat may open (`INV-PAY-182`). */
  earlierBookingId: string | null;
}

/** One press of Confirm, Save as Draft, Join Waitlist or the Booking Officer request. */
export interface BookingPress {
  /** The booking on the page has changed, or the member has gone back a step or left, since the press. */
  isLate: () => boolean;
  tellLateRefusal: (message: string, earlierBookingId?: string | null) => void;
  /** Says, above the payment step, which booking is about to be paid for. */
  tellLateBooking: () => void;
  /** The same words, for a booking that opens on its own page. */
  madeInWords: string;
  sentInWords: string;
  /** The press has been answered, or never will be. */
  ended: () => void;
}

/**
 * Which booking each press was for (ALP-1163). The answer can land after the
 * member has gone back and changed the party, the dates or the lodge, so each
 * press holds the booking as it was, and `watchQuote` says whether it is still
 * the one on the page. A late answer has its own place on the page: put in the
 * error box, it and the changed booking's own refusal would overwrite each other.
 */
export function useBookingPresses<Quote>(
  watchQuote: () => () => boolean,
  shown: {
    guests: ReadonlyArray<{ firstName: string; lastName: string }>;
    checkIn: string | null;
    checkOut: string | null;
    /** Null where there is only one lodge, so there is nothing to tell apart. */
    lodgeName: string | null;
    quote: Quote | null;
  },
) {
  const format = useClubFormat();
  const [lateAnswer, setLateAnswer] = useState<LateAnswer | null>(null);
  const [waiting, setWaiting] = useState<{ quote: Quote | null; message: string } | null>(null);

  function startPress(action: BookingPressAction): BookingPress {
    const onPage = watchQuote();
    const bookedFor = partyInWords(shown.guests);
    const stay = stayInWords(shown.checkIn, shown.checkOut, shown.lodgeName, format);
    const made = lateSuccess(action, bookedFor, stay);
    const pressed = { quote: shown.quote, message: `${stillWaitingForEarlier(action, bookedFor)} ${IF_NONE_COMES}` };
    setLateAnswer(null);
    // A request holds none of the booking buttons, so none of them waits for it.
    if (action !== "request") setWaiting(pressed);
    return {
      isLate: () => !onPage(),
      tellLateRefusal: (message, earlierBookingId = null) =>
        setLateAnswer({ message: lateRefusal(message, action, bookedFor, stay), earlierBookingId }),
      tellLateBooking: () => setLateAnswer({ message: made, earlierBookingId: null }),
      madeInWords: made,
      sentInWords: lateRequestSent(bookedFor, stay),
      ended: () => setWaiting((current) => (current === pressed ? null : current)),
    };
  }

  return {
    startPress,
    lateAnswer,
    /** Why the buttons do nothing yet, when the press they wait for was for another price than the one shown. */
    waitingForEarlier: waiting && waiting.quote !== shown.quote ? waiting.message : null,
  };
}
