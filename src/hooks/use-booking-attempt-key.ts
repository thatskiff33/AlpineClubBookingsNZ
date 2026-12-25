"use client";

import { useRef } from "react";
import { isBusyReply, replySavedNothing, replySettlesKey } from "@/lib/booking-create-attempt";

/** Where the page's key lives, when that is not just the page itself. */
export interface AttemptKeyStore {
  readAttemptKey: () => string | null;
  keepAttemptKey: (key: string | null) => void;
}

interface BookingPress {
  key: string;
  /**
   * Hand in a reply that could be read; a lost one is never handed in. True when
   * the reply says nothing was saved, but another press with this key has no plain
   * answer yet and may have been: the page must say it could not confirm.
   */
  answered: (reply: { status: number; data: unknown }) => boolean;
}

/**
 * The ONE key a booking page sends with every create, waitlist and draft press
 * (`INV-PAY-181`), so pressing again after a lost reply finds the first booking
 * instead of making a second. It is made and stored before the first request
 * leaves, and dropped only when `replySettlesKey` says so.
 */
export function useBookingAttemptKey(store?: AttemptKeyStore): () => BookingPress {
  const pageKeyRef = useRef<string | null>(null);
  // The key whose every press has had a plain answer. One brought back from the
  // store is not: its reply may be what a reload lost.
  const answeredKeyRef = useRef<string | null>(null);
  const pressCountRef = useRef(0);

  function read() {
    return store ? store.readAttemptKey() : pageKeyRef.current;
  }

  function keep(key: string | null) {
    if (store) store.keepAttemptKey(key);
    else pageKeyRef.current = key;
  }

  return function startPress() {
    const held = read();
    const key = held ?? crypto.randomUUID();
    if (held === null) keep(key);
    const replyMissing = held !== null && answeredKeyRef.current !== held;
    answeredKeyRef.current = null;
    pressCountRef.current += 1;
    const press = pressCountRef.current;
    return {
      key,
      answered(reply) {
        // Two presses can overlap, and a late reply must not touch the key or the
        // missing reply of a press that started after its own.
        const othersOpen = replyMissing || pressCountRef.current !== press;
        if (replySettlesKey(reply)) {
          if (read() === key) keep(null);
        } else if (replySavedNothing(reply) && !othersOpen) {
          answeredKeyRef.current = key;
        }
        return othersOpen && isBusyReply(reply);
      },
    };
  };
}
