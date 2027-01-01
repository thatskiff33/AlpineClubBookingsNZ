import type { BookingStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  getDisplayedWaitlistPositions,
  type DisplayedWaitlistPosition,
} from "@/lib/waitlist-queue";
import {
  waitlistOfferBlocked,
  type WaitlistOfferBlock,
  type WaitlistOfferBlockEntry,
} from "@/lib/waitlist-offer-blocked";

/** The place, and why no offer can be made at each lodge a rule blocks (`INV-CAP-046`). */
export type BookingDetailWaitlistPlace = DisplayedWaitlistPosition & {
  offerBlock?: WaitlistOfferBlock | null;
};

const NOT_WAITING: BookingDetailWaitlistPlace = {
  position: null,
  pausedReason: null,
};

/**
 * #5402 (`INV-CAP-041`): the booking's true place in its lodge's waitlist
 * queue, read now from the live queue rather than a number stored when it
 * joined, and why it is paused when it is: silenced ("No emails" on) or at a
 * deactivated lodge. Neither for a booking that is not `WAITLISTED`. Read
 * unlocked: it is display only and the next render corrects a queue that moved.
 *
 * `notesOn` is the club's day for a viewer who may read why offers are blocked
 * (the owner or an officer), and null for anyone else on the booking.
 */
export async function loadBookingDetailWaitlistPosition(booking: WaitlistOfferBlockEntry & {
  id: string;
  lodgeId: string;
  checkIn: Date;
  checkOut: Date;
  createdAt: Date;
  status: BookingStatus;
  noEmails: boolean;
}, notesOn: Date | null): Promise<BookingDetailWaitlistPlace> {
  if (booking.status !== "WAITLISTED") return NOT_WAITING;
  const [positions, blocks] = await Promise.all([
    getDisplayedWaitlistPositions(prisma, [booking]),
    notesOn ? waitlistOfferBlocked([booking], notesOn) : null,
  ]);
  return {
    ...(positions.get(booking.id) ?? NOT_WAITING),
    offerBlock: blocks?.get(booking.id) ?? null,
  };
}
