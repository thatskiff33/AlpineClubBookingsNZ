import { useClubTime } from "@/components/club-time-provider";
import { Card, CardContent } from "@/components/ui/card";
import type { ClubFormat } from "@/lib/club-format";
import type { ClubDateFormat } from "@/lib/club-time";
import { WaitlistOfferNotes } from "@/components/waitlist-offer-notes";
import { formatCents } from "@/lib/utils";
import { departedGuestsNote } from "@/lib/waitlist-nights-passed-wording";
import { describeNightsLeft, priceIncludesPastNights, type WaitlistStayFields } from "./waiting-wording";

/** The stay an entry is waiting for, with the nights left once a night has passed and any lodge that cannot offer it. */
export function WaitlistStay({ entry, format }: { entry: WaitlistStayFields; format: ClubDateFormat }) {
  const passed = describeNightsLeft(entry, format, useClubTime().today());
  const notes = entry.offerBlock && (
    <div className="mt-1 min-w-52 max-w-72">
      <WaitlistOfferNotes block={entry.offerBlock} officer paused={entry.waitlistPausedReason === "silenced"} />
    </div>
  );
  if (!passed) {
    return (
      <>
        <div>{entry.checkIn}</div>
        <div className="text-xs text-muted-foreground">to {entry.checkOut}</div>
        {notes}
      </>
    );
  }
  return (
    <>
      <div className="min-w-36 max-w-56 space-y-1">
        {passed.nightsLeft && <div>Nights left: {passed.nightsLeft}</div>}
        <div className="text-xs text-muted-foreground">Asked for: {passed.askedFor}</div>
        <p className="text-xs text-muted-foreground">{passed.note}</p>
      </div>
      {notes}
    </>
  );
}

/** An entry's price, saying so while it still covers nights that have passed. */
export function WaitlistPrice({ entry, format }: { entry: WaitlistStayFields & { finalPriceCents: number }; format: ClubFormat }) {
  return (
    <>
      {formatCents(entry.finalPriceCents, format)}
      {priceIncludesPastNights(entry) && <div className="text-xs text-muted-foreground">Includes nights that have passed</div>}
    </>
  );
}

/** What a hand confirm says of the guests it took off. */
export function DepartedGuestsCard({ count }: { count: number }) {
  const note = departedGuestsNote(count);
  if (!note) return null;
  return (
    <Card className="border-warning/20 bg-warning-muted">
      <CardContent className="pt-6 text-sm text-warning">{note}</CardContent>
    </Card>
  );
}
