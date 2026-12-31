/**
 * The children's rule at the doors that confirm or charge a booking already made
 * (`INV-HOST-058`): a saved draft, a hold the job or an officer confirms, a saved
 * card. One question, asked under the caller's locks before anything is confirmed
 * or charged: has a child a night with no agreed adult that no officer has decided?
 *
 * It has no rule of its own. The nights come from `loadSupervisionChange` with the
 * party unchanged, and what a review records from `resolveModifyReviewUpdate`. An
 * edit leaves alone a gap it did not make; a confirm does not, so nothing counts as
 * already there. It judges this booking only and never writes the other half of a
 * split one, which has its own door.
 */
import { BookingStatus, type Prisma } from "@prisma/client";
import { z } from "zod";

import type { AdultMemberHostingPolicyDb } from "@/lib/adult-member-hosting-review";
import {
  loadSupervisionChange,
  writeSupervisionReview,
  type SupervisionChange,
} from "@/lib/adult-supervision-party";
import {
  ADULT_SUPERVISION_REASON_MAX,
  adultSupervisionQuestion,
  MEMBER_CONFIRM_QUESTION,
  OFFICER_NIGHTS_CHANGED_QUESTION,
} from "@/lib/adult-supervision-question";
import { ApiError } from "@/lib/api-error";
import { createAuditLog } from "@/lib/audit";
import { bookingOwner } from "@/lib/booking-owner";
import { reviewParkLacksBeds } from "@/lib/booking-modify-hold";
import {
  resolveModifyReviewUpdate,
  supervisionPreview,
  type ReviewedBooking,
} from "@/lib/booking-modify-review";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import type { ClubDateFormat } from "@/lib/club-time";
import { OPEN_REVIEW_BLOCKS_PAYMENT_MESSAGE, WAITS_FOR_OFFICER_BODY } from "@/lib/open-review-payment-refusal";

/**
 * The answer to the question, as every door reads it from the body. An officer's is
 * their approval, so it carries back the nights they were shown and covers only those
 * (`INV-HOST-057`); a member's reason sends the booking on, whatever the nights are now.
 */
export const supervisionAnswerShape = {
  adultSupervisionReason: z.string().trim().min(1).max(ADULT_SUPERVISION_REASON_MAX).optional(),
  adultSupervisionShown: z.array(z.object({ name: z.string(), nights: z.array(z.string()) })).max(500).optional(),
};
export type SupervisionAnswer = z.infer<z.ZodObject<typeof supervisionAnswerShape>>;

type ConfirmingBooking = ReviewedBooking & Parameters<typeof loadSupervisionChange>[1];

/** The nights a confirm must stop for, and the change that records what is decided of them. */
export interface ConfirmGap {
  nights: string[];
  children: Array<{ name: string; nights: string[] }>;
  change: SupervisionChange;
}

/** `booking` is the row as re-read under the caller's locks, with its guests and nights. */
export async function judgeAtConfirm(
  tx: AdultMemberHostingPolicyDb & Pick<Prisma.TransactionClient, "booking">,
  booking: ConfirmingBooking,
): Promise<ConfirmGap | null> {
  const change = { ...(await loadSupervisionChange(tx, booking, booking)), before: [] };
  const { nights, children } = supervisionPreview(booking, change);
  return nights.length > 0 ? { nights, children, change } : null;
}

type Recorded = { gap: ConfirmGap; format: ClubDateFormat };

/** Ask an officer to decide the nights. The caller decides whether the booking also parks. */
export async function openConfirmReview(
  tx: Pick<Prisma.TransactionClient, "booking">,
  booking: ConfirmingBooking & { id: string },
  { gap, format, reason }: Recorded & { reason: string | null },
): Promise<void> {
  const update = resolveModifyReviewUpdate({
    booking, role: "USER", actorId: "", change: gap.change, format,
    ...(reason ? { memberReviewJustification: reason } : {}),
    door: {
      automaticReason: (nights) =>
        `when this booking was due to be confirmed, a child had no adult who had agreed to come on ${nights}.`,
    },
  });
  await writeSupervisionReview(tx, booking.id, update);
}

/**
 * Record that an officer approved the nights they were shown, with their reason. The
 * audit entry commits with it, and stays when a later edit clears the review.
 */
export async function approveConfirmGap(
  tx: Pick<Prisma.TransactionClient, "booking" | "auditLog">,
  booking: ConfirmingBooking & Parameters<typeof bookingOwner>[0],
  { gap, format, reason, officerId }: Recorded & { reason: string; officerId: string },
): Promise<void> {
  const update = resolveModifyReviewUpdate({
    booking, role: "ADMIN", actorId: officerId, change: gap.change, format, door: { approvedNote: reason },
  });
  await writeSupervisionReview(tx, booking.id, update);
  await createAuditLog(
    {
      action: "booking.review.approve",
      memberId: officerId,
      targetId: booking.id,
      subjectMemberId: bookingOwner(booking).memberId,
      entityType: "Booking",
      entityId: booking.id,
      category: "booking",
      outcome: "success",
      summary: "Admin approved a child's nights with no adult while confirming the booking",
      details: reason,
      memberDisclosure: { visibility: "internal" },
      metadata: { decision: "APPROVED", decidedNights: gap.nights },
    },
    tx,
  );
}

/** Thrown inside a transaction so nothing in it is kept: the nights, for whoever is confirming. */
export class SupervisionReasonRequiredError extends ApiError {
  constructor(readonly question: ReturnType<typeof adultSupervisionQuestion>) {
    super(question.error, 409);
    this.name = "SupervisionReasonRequiredError";
  }
}

/** The question a member gets: they edit the booking or send it to an officer. */
export const memberConfirmQuestion = (gap: ConfirmGap, format: ClubDateFormat) =>
  adultSupervisionQuestion(gap, format, MEMBER_CONFIRM_QUESTION);

/** The reason an officer approves `gap` with, or what to ask them when their answer does not cover it. */
function officerApproval(gap: ConfirmGap, answer: SupervisionAnswer, format: ClubDateFormat) {
  const reason = answer.adultSupervisionReason;
  if (!reason) return { question: adultSupervisionQuestion(gap, format) };
  const listed = (children: SupervisionAnswer["adultSupervisionShown"]) =>
    JSON.stringify(children?.map(({ name, nights }) => [name, nights]));
  return listed(answer.adultSupervisionShown) === listed(gap.children)
    ? { reason }
    : { question: adultSupervisionQuestion(gap, format, OFFICER_NIGHTS_CHANGED_QUESTION) };
}

/**
 * What the review and the children's rule say to a charge or confirm of a held
 * booking by an officer, or by an outside job (`officer` false). A refusal, or the
 * gap to record as approved once the claim is won: the caller returns refusals as
 * values, so an approval written before one would be kept.
 */
export async function reviewAtHeldConfirm(
  tx: Parameters<typeof judgeAtConfirm>[0],
  booking: ConfirmingBooking,
  { officer, answer, format }: { officer: boolean; answer: SupervisionAnswer; format: ClubDateFormat },
) {
  // ALP-1276 (`INV-MOD-013`): an officer decides an open review first.
  if (openReviewBlocksNewPayment(booking)) {
    return {
      approval: null,
      refusal: officer
        ? { error: OPEN_REVIEW_BLOCKS_PAYMENT_MESSAGE, status: 409 }
        : { ...WAITS_FOR_OFFICER_BODY, status: 409 },
    };
  }
  const gap = await judgeAtConfirm(tx, booking);
  if (!gap) return { approval: null, refusal: null };
  if (!officer) return { approval: null, refusal: { ...WAITS_FOR_OFFICER_BODY, status: 409 } };
  const { question, reason } = officerApproval(gap, answer, format);
  if (question) return { approval: null, refusal: { ...question, status: 409 } };
  return { approval: { gap, reason }, refusal: null };
}

/**
 * A saved draft with a gap, or a hold at its card payment step (`INV-HOST-058`). An officer acting for the member
 * approves it with their reason and the draft goes on; anybody else's reason sends
 * it to an officer. It parks, holding its beds, when the lodge has room for it, and
 * otherwise stays a draft with its review open and its expiry running, as a new
 * draft does (`INV-MOD-013`). A hold waits as the hold job leaves one: still PENDING.
 * With no reason, nothing is written.
 */
export async function settleDraftGap(
  tx: Prisma.TransactionClient,
  booking: ConfirmingBooking &
    Parameters<typeof bookingOwner>[0] &
    Parameters<typeof reviewParkLacksBeds>[1]["booking"] & {
      guests: Parameters<typeof reviewParkLacksBeds>[1]["guests"];
    },
  { gap, lodgeId, answer, officerId, format }: Recorded & {
    lodgeId: string;
    answer: SupervisionAnswer;
    /** Set when an officer is acting for the booking's owner. */
    officerId: string | null;
  },
): Promise<"approved" | "parked" | "waits"> {
  if (officerId) {
    const { question, reason } = officerApproval(gap, answer, format);
    if (question) throw new SupervisionReasonRequiredError(question);
    await approveConfirmGap(tx, booking, { gap, format, reason, officerId });
    return "approved";
  }
  const reason = answer.adultSupervisionReason;
  if (!reason) throw new SupervisionReasonRequiredError(memberConfirmQuestion(gap, format));
  await openConfirmReview(tx, booking, { gap, format, reason });
  if (booking.status === BookingStatus.PENDING) return "waits";
  if (await reviewParkLacksBeds(tx, { booking, lodgeId, guests: booking.guests, parkForReview: true })) {
    return "waits";
  }
  const parked = await tx.booking.updateMany({
    where: { id: booking.id, status: BookingStatus.DRAFT },
    data: { status: BookingStatus.AWAITING_REVIEW, draftExpiresAt: null },
  });
  if (parked.count === 0) throw new ApiError("Booking is not a draft", 400);
  return "parked";
}
