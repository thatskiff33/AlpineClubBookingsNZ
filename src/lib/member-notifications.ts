/**
 * The stored half of the in-app notification feed (#5467, `INV-CAP-048`): one
 * `MemberNotification` row for each booking event a member is told about in the
 * app. Waitlist offers are the only kind, and nothing shows an entry yet.
 *
 * An entry says which event it is and whether it has been seen. Its deadline,
 * lodge, dates and owner are the booking's, read live, so no writer has to
 * follow an offer that is restarted, accepted, lapsed or cancelled: an entry
 * whose booking no longer holds that offer is inert until it is pruned.
 *
 * Nothing here opens a transaction or takes an advisory key.
 */
import { BookingStatus, type Prisma } from "@prisma/client";

import logger from "@/lib/logger";
import { OWED_NOTICE_PAYLOAD_ID, owedNoticeId } from "@/lib/owed-notice/store";
import { prisma } from "@/lib/prisma";

/** Stored as text: never rename it. */
const WAITLIST_OFFER_KIND = "waitlist-offer";

/** How long an entry is kept after its offer has ended. */
const ENDED_ENTRY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** One offer: the booking, and the time it was made, which is its identity (`waitlistOfferMovedOn`). */
interface WaitlistOffer {
  bookingId: string;
  offeredAt: Date;
}

/** An entry's id, `<kind>:<bookingId>:<eventAtMs>`: the owed notices' format, so one event has one id. */
const offerEntryId = ({ bookingId, offeredAt }: WaitlistOffer) =>
  owedNoticeId(WAITLIST_OFFER_KIND, bookingId, offeredAt);

/** A booking id with a colon could give two events one id. */
const canBeKeyed = ({ bookingId }: WaitlistOffer) => OWED_NOTICE_PAYLOAD_ID.test(bookingId);

/** One insert that skips an entry already there, so it never undoes a read one or raises a unique-key error. */
async function insertOfferEntries(
  db: Pick<Prisma.TransactionClient, "memberNotification">,
  offers: readonly WaitlistOffer[],
): Promise<number> {
  const { count } = await db.memberNotification.createMany({
    data: offers.map((offer) => ({
      id: offerEntryId(offer),
      kind: WAITLIST_OFFER_KIND,
      bookingId: offer.bookingId,
      eventAt: offer.offeredAt,
    })),
    skipDuplicates: true,
  });
  return count;
}

/**
 * Inside the offer's transaction, under the locks it already holds: the offer's
 * entry. It throws for a booking id that cannot be keyed, as the offer's owed
 * notices do (`recordOwedNotices`).
 */
export async function recordWaitlistOfferNotification(
  tx: Pick<Prisma.TransactionClient, "memberNotification">,
  offer: WaitlistOffer,
): Promise<void> {
  if (!canBeKeyed(offer)) throw new Error(`Member notification: booking ${JSON.stringify(offer.bookingId)} is not an id`);
  await insertOfferEntries(tx, [offer]);
}

type NotificationStore = Pick<typeof prisma, "booking" | "memberNotification">;

/** Every offer a booking holds now, its deadline passed or not: until it lapses, a restart can still revive it. */
async function readHeldOffers(store: NotificationStore): Promise<WaitlistOffer[]> {
  const bookings = await store.booking.findMany({
    where: { status: BookingStatus.WAITLIST_OFFERED, deletedAt: null, waitlistOfferedAt: { not: null } },
    select: { id: true, waitlistOfferedAt: true },
  });
  return bookings.flatMap(({ id, waitlistOfferedAt }) =>
    waitlistOfferedAt ? [{ bookingId: id, offeredAt: waitlistOfferedAt }] : [],
  );
}

/**
 * Give every held offer its entry: those made before this table existed, and
 * those the previous release makes while a deploy switches over. Safe beside a
 * running offer pass: both write the same id, and the entry of an offer that
 * ends after the read is inert. Returns how many were missing.
 */
export async function ensureWaitlistOfferNotifications(store: NotificationStore = prisma): Promise<number> {
  const offers = await readHeldOffers(store);
  const unkeyable = offers.filter((offer) => !canBeKeyed(offer));
  if (unkeyable.length > 0) {
    logger.error({ bookingIds: unkeyable.map(({ bookingId }) => bookingId) }, "Waitlist offers whose booking id cannot key a notification were skipped");
  }
  const keyable = offers.filter(canBeKeyed);
  return keyable.length > 0 ? insertOfferEntries(store, keyable) : 0;
}

/**
 * Delete entries over 30 days old, except those of an offer still held, however
 * long its window. An offer made after the read is safe too: its entry is new.
 * And an offer that had ended by the read never comes back: a new one has a new
 * time. Returns how many went.
 */
export async function pruneWaitlistOfferNotifications(
  now: Date = new Date(),
  store: NotificationStore = prisma,
): Promise<number> {
  const held = await readHeldOffers(store);
  const { count } = await store.memberNotification.deleteMany({
    where: {
      kind: WAITLIST_OFFER_KIND,
      createdAt: { lt: new Date(now.getTime() - ENDED_ENTRY_RETENTION_MS) },
      id: { notIn: held.map(offerEntryId) },
    },
  });
  return count;
}
