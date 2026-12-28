import type { BookingStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  getDisplayedWaitlistPositions,
  type DisplayedWaitlistPosition,
} from "@/lib/waitlist-queue";

const NOT_WAITING: DisplayedWaitlistPosition = {
  position: null,
  pausedReason: null,
};

/**
 * #5402 (`INV-CAP-041`): the booking's true place in its lodge's waitlist
 * queue, read now from the live queue rather than a number stored when it
 * joined, and why it is paused when it is: silenced ("No emails" on) or at a
 * deactivated lodge. Neither for a booking that is not `WAITLISTED`. Read
 * unlocked: it is display only and the next render corrects a queue that moved.
 */
export async function loadBookingDetailWaitlistPosition(booking: {
  id: string;
  lodgeId: string;
  checkIn: Date;
  checkOut: Date;
  createdAt: Date;
  status: BookingStatus;
  noEmails: boolean;
}): Promise<DisplayedWaitlistPosition> {
  if (booking.status !== "WAITLISTED") return NOT_WAITING;
  return (
    (await getDisplayedWaitlistPositions(prisma, [booking])).get(booking.id) ??
    NOT_WAITING
  );
}
