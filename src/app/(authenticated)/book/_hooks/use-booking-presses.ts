"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast, type Action } from "sonner";
import { useClubFormat } from "@/components/club-format-provider";
import { OPEN_EARLIER_BOOKING } from "@/lib/booking-create-attempt";
import {
  lateRefusal,
  lateRequestSent,
  lateSuccess,
  partyInWords,
  stayInWords,
  openingEarlier,
  stillWaitingForEarlier,
  type BookingPressAction,
} from "@/lib/late-booking-answer";

/**
 * The way on when a request never answers. Opening Book a Stay again frees the
 * buttons, and brings back kept work with the same press key, so a press then
 * finds the booking if it was made after all (`INV-PAY-182`). Not a reload: the
 * address of a Join Work Party visit starts that visit afresh, with only the key.
 */
const LOOK_FIRST = "If none comes within a few minutes, open My Bookings in this tab to see whether it was made.";
const IF_IT_DOES_NOT_OPEN = "If it does not open, you will find it under My Bookings.";
function openAgain(changed: boolean, kept: boolean): string {
  const again = "If it was not, open Book a Stay again from there";
  if (kept) return `${again} and your ${changed ? "changed booking" : "booking"} comes back.`;
  return `${again}. What you ${changed ? "changed" : "entered"} here is not kept, so you will have to enter it again.`;
}

/** An answer for a member the page can no longer show it to. It waits until they close it. */
export function announceAnswer(message: string, action?: Action) {
  toast.info(message, { duration: Infinity, closeButton: true, action });
}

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
  /**
   * The booking was made and is to be paid by card. True when the page may open
   * its payment step, which says which booking it is for if that is not the one
   * shown. False once the member has left: they are told, and nothing is opened.
   */
  offerCardPayment: () => boolean;
  /** The same words, for a booking that opens on its own page. */
  madeInWords: string;
  sentInWords: string;
  /** The press has been answered. `opening`: with a booking, whose own page is loading while the buttons stay off. */
  ended: (opening: boolean) => void;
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
  /** `keepingWork`: would opening the page again bring the member's work back? Read when the line is drawn: a request sent meanwhile ends the keeping. */
  { keepingWork, hasLeft }: { keepingWork: boolean; hasLeft: () => boolean },
) {
  const format = useClubFormat();
  const router = useRouter();
  const [lateAnswer, setLateAnswer] = useState<LateAnswer | null>(null);
  const [waiting, setWaiting] = useState<{ quote: Quote | null; message: string; opening: boolean } | null>(null);

  function startPress(action: BookingPressAction): BookingPress {
    const onPage = watchQuote();
    const bookedFor = partyInWords(shown.guests);
    const stay = stayInWords(shown.checkIn, shown.checkOut, shown.lodgeName, format);
    const made = lateSuccess(action, bookedFor, stay);
    const pressed = {
      quote: shown.quote,
      message: stillWaitingForEarlier(action, bookedFor, "book, join the waitlist or save"),
      opening: false,
    };
    setLateAnswer(null);
    // A request holds none of the booking buttons, so none of them waits for it.
    if (action !== "request") setWaiting(pressed);
    return {
      isLate: () => !onPage(),
      tellLateRefusal: (reason, earlierBookingId = null) => {
        const message = lateRefusal(reason, action, bookedFor, stay);
        if (!hasLeft()) return setLateAnswer({ message, earlierBookingId });
        announceAnswer(message, earlierBookingId ? {
          label: OPEN_EARLIER_BOOKING,
          onClick: () => router.push(`/bookings/${earlierBookingId}`),
        } : undefined);
      },
      offerCardPayment: () => {
        if (hasLeft()) {
          announceAnswer(`Your booking was made. Open My Bookings to check payment. ${made}`);
          return false;
        }
        if (!onPage()) setLateAnswer({ message: made, earlierBookingId: null });
        return true;
      },
      madeInWords: made,
      sentInWords: lateRequestSent(bookedFor, stay),
      ended: (opening) =>
        setWaiting((current) => {
          if (current !== pressed) return current;
          return opening ? { ...pressed, message: openingEarlier(action, bookedFor), opening: true } : null;
        }),
    };
  }

  /** Why the buttons do nothing yet. `earlier`: the press they wait for was for another price than the one shown. */
  function waitingNotice() {
    if (!waiting) return null;
    const earlier = waiting.quote !== shown.quote;
    const current = waiting.opening ? "Opening your booking." : "Waiting for an answer.";
    const wayOn = waiting.opening ? IF_IT_DOES_NOT_OPEN : `${LOOK_FIRST} ${openAgain(earlier, keepingWork)}`;
    return { earlier, message: `${earlier ? waiting.message : current} ${wayOn}` };
  }

  return { startPress, lateAnswer, waitingNotice: waitingNotice() };
}
