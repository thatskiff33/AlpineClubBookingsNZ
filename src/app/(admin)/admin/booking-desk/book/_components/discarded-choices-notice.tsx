import { Alert } from "@/components/ui/alert";
import type { DiscardedPriceChoices } from "@/hooks/use-booking-price";

/**
 * Tells the officer what came off the booking when the guests, dates or lodge
 * were set again, so a total without the discount does not pass for one with it.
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
  if (promoCodes.length === 0 && !creditCameOff) return null;
  return (
    <Alert title="The price was worked out again for these guests and dates">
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
