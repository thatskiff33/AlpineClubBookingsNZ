import "server-only";

/**
 * A WHOLE BOOKING'S CHARGE HISTORY, INTO THE MEMBER-MONEY JOURNAL (#4521, Ledger
 * M9): the back-post's `wholeHistory` option, which only the member-money trial
 * run sets (`member-money-back-post.ts`). Every charge line the booking holds,
 * through the live booking door, each event on the day its own record says
 * (`member-money-back-post-dates.ts`). It runs in the back-post's transaction,
 * under its locks.
 */
import type { Prisma } from "@prisma/client";

import { journalOnDay, postBookingLedgerJournal, type BookingJournalContext } from "@/lib/member-money/doors";
import type { BookingChargeDates } from "@/lib/member-money-back-post-dates";
import { compareOrdinal } from "@/lib/ordinal-order";

type Tx = Prisma.TransactionClient;

/**
 * Post every charge line the booking holds but its cancellation's into the
 * journal: the confirmation (R01), then an R26 for each edit and each review
 * closure, oldest first, each with its own lines on its own day. The lines are
 * the stored ones, just written or long there, so a booking whose old lines
 * were kept posts exactly as one whose lines this run made. Returns why it
 * cannot: an event with no day of its own.
 */
export async function postHistoricCharges(
  tx: Tx,
  journal: BookingJournalContext,
  booking: { id: string; lodgeId: string },
  dates: BookingChargeDates,
): Promise<string | null> {
  const lines = await tx.bookingLedgerLine.findMany({
    where: { bookingId: booking.id, side: { not: "SETTLEMENT" }, anchorKind: { not: "CANCELLATION" } },
    orderBy: { id: "asc" },
    select: { anchorKind: true, anchorId: true, postingKey: true },
  });
  const keysOf = (rows: typeof lines) => rows.flatMap((line) => (line.postingKey ? [line.postingKey] : []));
  const confirmation = keysOf(lines.filter((line) => line.anchorKind === "CONFIRMATION"));
  if (confirmation.length === 0) return null; // never confirmed: no sale to post
  await postBookingLedgerJournal(tx, journalOnDay(journal, dates.charge), {
    bookingId: booking.id, lodgeId: booking.lodgeId, event: { kind: "confirmation" }, postingKeys: confirmation, leaveOtherLines: true,
  });
  const events = new Map<string, { at: Date | null; name: string; keys: string[] }>();
  for (const line of lines.filter((candidate) => candidate.anchorKind !== "CONFIRMATION")) {
    const name = `${line.anchorKind} ${line.anchorId}`;
    const at = (line.anchorKind === "MODIFICATION" ? dates.edits : dates.reviews).get(line.anchorId) ?? null;
    events.set(name, { at, name, keys: [...(events.get(name)?.keys ?? []), ...keysOf([line])] });
  }
  const undated = [...events.values()].find((event) => event.at === null);
  if (undated) return `nothing stored says when ${undated.name} happened`;
  for (const event of [...events.values()].sort((left, right) => left.at!.getTime() - right.at!.getTime() || compareOrdinal(left.name, right.name))) {
    await postBookingLedgerJournal(tx, journalOnDay(journal, event.at!), {
      bookingId: booking.id, lodgeId: booking.lodgeId, event: { kind: "back-post" }, postingKeys: event.keys, leaveOtherLines: true,
    });
  }
  return null;
}

/** Post the cancellation (R04) from the lines a live cancel already left in the old ledger. */
export async function postKeptCancellation(tx: Tx, journal: BookingJournalContext, booking: { id: string; lodgeId: string }): Promise<void> {
  const lines = await tx.bookingLedgerLine.findMany({
    where: { bookingId: booking.id, anchorKind: "CANCELLATION", side: { not: "SETTLEMENT" } },
    orderBy: { id: "asc" },
    select: { postingKey: true },
  });
  await postBookingLedgerJournal(tx, journal, { bookingId: booking.id, lodgeId: booking.lodgeId, event: { kind: "cancellation" },
    postingKeys: lines.flatMap((line) => (line.postingKey ? [line.postingKey] : [])), leaveOtherLines: true });
}
