"use client";

import { useRef } from "react";
import { replySettlesKey } from "@/lib/booking-create-attempt";

/** Where the page's key lives, when that is not just the page itself. */
export interface AttemptKeyStore {
  readAttemptKey: () => string | null;
  keepAttemptKey: (key: string | null) => void;
}

interface BookingPress {
  key: string;
  /** An earlier press with this key never got its reply, so it may have been saved. */
  replyMissing: boolean;
  /**
   * Hand in a reply that could be read; a lost one is never handed in.
   * `madeNothing` is false for a server fault that can follow the commit.
   */
  answered: (reply: { status: number; data: unknown }, madeNothing: boolean) => void;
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

  function keep(key: string | null) {
    if (store) store.keepAttemptKey(key);
    else pageKeyRef.current = key;
  }

  return function startPress() {
    const held = store ? store.readAttemptKey() : pageKeyRef.current;
    const key = held ?? crypto.randomUUID();
    if (held === null) keep(key);
    const replyMissing = held !== null && answeredKeyRef.current !== held;
    answeredKeyRef.current = null;
    return {
      key,
      replyMissing,
      answered(reply, madeNothing) {
        if (replySettlesKey(reply)) keep(null);
        else if (madeNothing && !replyMissing) answeredKeyRef.current = key;
      },
    };
  };
}
