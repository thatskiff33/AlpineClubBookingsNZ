"use client";

import { useRef } from "react";
import { Alert } from "@/components/ui/alert";
import type { DiscardedPriceChoices } from "@/hooks/use-booking-price";
import { useRevealAttention } from "@/hooks/use-scroll-to-feedback";

/**
 * Tells whoever is booking, the member in the wizard or the officer at the desk,
 * what came off the booking when the guests, dates or lodge were set again, so a
 * total without the discount does not pass for one with it.
 *
 * It takes focus and comes into view when it appears. Continue sits at the foot
 * of a long guest form and the page keeps its scroll position, so the review
 * opens with its top, and this note, above the screen.
 */
export function DiscardedChoicesNotice({
  discarded: { promoCodes, credit },
  creditOffered,
}: {
  discarded: DiscardedPriceChoices;
  /** Whether the page still has a credit box to tick. */
  creditOffered: boolean;
}) {
  const creditCameOff = credit && creditOffered;
  const shown = promoCodes.length > 0 || creditCameOff;
  const noticeRef = useRef<HTMLDivElement>(null);
  useRevealAttention(noticeRef, shown ? 1 : 0);
  if (!shown) return null;
  return (
    <Alert
      ref={noticeRef}
      className="outline-none"
      title="The price was worked out again for these guests and dates"
    >
      {promoCodes.length > 0 && (
        <p>
          {promoCodes.length === 1
            ? `Promo code ${promoCodes[0]} was taken off. Apply it again below if this booking should still have it.`
            : `Promo codes ${promoCodes.join(", ")} were taken off. Apply them again below if this booking should still have them.`}
        </p>
      )}
      {creditCameOff && <p>Account credit was unticked. Tick it again below to use it.</p>}
    </Alert>
  );
}
