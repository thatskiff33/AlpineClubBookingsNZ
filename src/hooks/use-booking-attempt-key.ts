"use client";

import { useRef } from "react";
import {
  isBusyReply,
  replySavedNothing,
  replySettlesKey,
  type BookingAttemptInput,
} from "@/lib/booking-create-attempt";

/** Where the page's key lives, when that is not just the page itself. */
export interface AttemptKeyStore {
  readAttemptKey: () => string | null;
  keepAttemptKey: (key: string | null) => void;
}

interface BookingPress {
  /** What to send as the request's `attempt`. Undefined on a page that can make no key. */
  attempt: BookingAttemptInput | undefined;
  /**
   * Hand in a reply that could be read; a lost one is never handed in. True when
   * the reply says nothing was saved, but another press with this key may have
   * been: the page must say it could not confirm.
   */
  answered: (reply: { status: number; data: unknown }) => boolean;
}

/**
 * A browser has `randomUUID` only on a secure page. Over plain HTTP the press
 * goes without a key, which the server takes as it always did, rather than fail.
 */
function newKey(): string | null {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : null;
}

/**
 * The ONE key a booking page sends with every create, waitlist and draft press
 * (`INV-PAY-182`), so pressing again after a lost reply finds the first booking
 * instead of making a second. It is made and stored before the first request
 * leaves, and dropped only when `replySettlesKey` says so. `shown` is what the
 * page was showing when the button was pressed.
 */
export function useBookingAttemptKey(
  store?: AttemptKeyStore,
): (shown: Omit<BookingAttemptInput, "key">) => BookingPress {
  const pageKeyRef = useRef<string | null>(null);
  // How many presses with `key` have had no reply saying they saved nothing. A key
  // brought back from the store starts at one: its reply may be what a reload lost.
  const openRef = useRef<{ key: string | null; presses: number }>({ key: null, presses: 0 });

  function read() {
    return store ? store.readAttemptKey() : pageKeyRef.current;
  }

  function keep(key: string | null) {
    if (store) store.keepAttemptKey(key);
    else pageKeyRef.current = key;
  }

  return function startPress(shown) {
    const held = read();
    const key = held ?? newKey();
    if (key !== held) keep(key);
    if (openRef.current.key !== key) openRef.current = { key, presses: held === null ? 0 : 1 };
    // Presses can overlap, so each keeps its own key's count: a late reply must
    // not touch a newer key, or that key's count.
    const open = openRef.current;
    open.presses += 1;
    return {
      attempt: key === null ? undefined : { ...shown, key },
      answered(reply) {
        if (replySettlesKey(reply)) {
          if (read() === key) keep(null);
        } else if (replySavedNothing(reply)) {
          open.presses -= 1;
        }
        return open.presses > 0 && isBusyReply(reply);
      },
    };
  };
}
