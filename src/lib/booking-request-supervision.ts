/**
 * The children's rule when an officer approves a booking request (`INV-HOST-061`,
 * ALP-1436). A public request stops until the officer says why a child may stay a
 * night with no adult. A school request always goes through: its review opens by
 * itself and keeps the group from checking in until an officer decides it.
 *
 * It has no rule of its own (`INV-SSOT`). Both are called inside the approval's
 * transaction, under its locks, once the booking's guests are written and before its
 * payment is. A replayed approval writes nothing and is never judged.
 */
import type { Prisma } from "@prisma/client";

import type { SupervisionAnswer } from "@/lib/adult-supervision-answer";
import {
  approveGapOrAsk,
  judgeAtConfirm,
  openConfirmReview,
} from "@/lib/adult-supervision-confirm";
import { BOOKING_GUESTS_IN_DOCUMENT_ORDER } from "@/lib/booking-guest-document-order";
import type { ClubDateFormat } from "@/lib/club-time";
import { automaticReviewReason } from "@/lib/review-reason-label";

/** A school approval asks the officer nothing, so the review records why it has no reason. */
const SCHOOL_REASON = automaticReviewReason(
  "this school request was approved with no adult on it for these nights. School approvals do not ask for a reason.",
);

/**
 * The booking the approval has just written. Its guests are read in one fixed order:
 * the nights an officer sends back are compared with these, and the order counts.
 */
async function judgeWrittenBooking(tx: Prisma.TransactionClient, bookingId: string) {
  const booking = await tx.booking.findUniqueOrThrow({
    where: { id: bookingId },
    include: { guests: { include: { nights: true }, orderBy: [...BOOKING_GUESTS_IN_DOCUMENT_ORDER] } },
  });
  return { booking, gap: await judgeAtConfirm(tx, booking) };
}

/** A public request: throws the question, so the whole approval rolls back, unless `answer` covers the nights. */
export async function decideRequestGap(
  tx: Prisma.TransactionClient,
  bookingId: string,
  { answer, officerId, format }: { answer: SupervisionAnswer; officerId: string; format: ClubDateFormat },
): Promise<void> {
  const { booking, gap } = await judgeWrittenBooking(tx, bookingId);
  if (gap) await approveGapOrAsk(tx, booking, { gap, answer, officerId, format });
}

/** A school request: opens the review and answers the nights it is for, or none. */
export async function openSchoolGap(
  tx: Prisma.TransactionClient,
  bookingId: string,
  format: ClubDateFormat,
): Promise<string[]> {
  const { booking, gap } = await judgeWrittenBooking(tx, bookingId);
  if (!gap) return [];
  await openConfirmReview(tx, booking, { gap, format, reason: SCHOOL_REASON });
  return gap.nights;
}
