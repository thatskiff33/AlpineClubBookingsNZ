import type { ClubDateFormat } from "@/lib/club-time";
import { useClubTime } from "@/components/club-time-provider";
import { describeNightsLeft, priceIncludesPastNights, type WaitlistStayFields } from "./waiting-wording";

/** The stay an entry is waiting for, with the nights left once a night has passed. */
export function WaitlistStay({ entry, format }: { entry: WaitlistStayFields; format: ClubDateFormat }) {
  const passed = describeNightsLeft(entry, format, useClubTime().today());
  if (!passed) {
    return (
      <>
        <div>{entry.checkIn}</div>
        <div className="text-xs text-muted-foreground">to {entry.checkOut}</div>
      </>
    );
  }
  return (
    <div className="min-w-36 max-w-56 space-y-1">
      {passed.nightsLeft && <div>Nights left: {passed.nightsLeft}</div>}
      <div className="text-xs text-muted-foreground">Asked for: {passed.askedFor}</div>
      <p className="text-xs text-muted-foreground">{passed.note}</p>
    </div>
  );
}

/** Said beside a price that still covers nights that have passed. */
export function WaitlistPriceNote({ entry }: { entry: WaitlistStayFields }) {
  if (!priceIncludesPastNights(entry)) return null;
  return <div className="text-xs text-muted-foreground">Includes nights that have passed</div>;
}
