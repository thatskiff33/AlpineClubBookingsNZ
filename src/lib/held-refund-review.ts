/**
 * AN OFFICER'S ANSWER ON A REFUND THE APP HELD (ALP-1230, `INV-PAY-195`), for
 * the refund request route: what its decline writes, and the one email that
 * tells the member either answer. The approval is the route's own, as any
 * request's is (`INV-PAY-118`).
 */
import type { Prisma } from "@prisma/client";
import { CLUB_BOOKINGS_NAME } from "@/config/club-identity";
import { heldRefundAnsweredSentence } from "@/lib/booking-modified-email-copy";
import type { ClubFormat } from "@/lib/club-format";
import { formatStayDate } from "@/lib/club-time";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { sendEmail } from "@/lib/email";
import { composeOptionalEmailLine } from "@/lib/email-message-notes";
import { heldRefundAnsweredTemplate } from "@/lib/email-templates/refunds";
import { renderEmailHtml } from "@/lib/email-theme";
import logger from "@/lib/logger";
import { lockBookingRowForOwnerRead } from "@/lib/member-money/doors";
import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { transactionContendedResponse } from "@/lib/transaction-contended-response";
import { formatCents } from "@/lib/utils";
import { countSecondRefund } from "@/lib/xero-inbound/count-second-refund";
import { readHeldMarker } from "@/lib/xero-inbound/unproved-note-refund";

/**
 * Declined: the credit note was a second refund, so its cents go onto the payment with the claim, under the approval's
 * own locks in its order. A lost claim counts nothing, and neither does an answer to another amount (`answeredCents`, what
 * the officer was shown): a cancel or an edit has added to the request since, with a note they may not have checked. An appeal's decline moves no money and takes none of these.
 */
export async function declineHeldRefund(
  { refundRequestId, bookingId, paymentId, answeredCents }: { refundRequestId: string; bookingId: string; paymentId: string; answeredCents: number | undefined },
  claim: (tx: Prisma.TransactionClient) => Promise<{ count: number }>,
): Promise<{ count: number; declinedCents: number } | { movedToCents: number } | { contended: NonNullable<ReturnType<typeof transactionContendedResponse>> }> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await lockBookingRowForOwnerRead(tx, bookingId);
    await lockPaymentForRefundedTotal(tx, paymentId);
    const { status, requestedAmountCents } = await tx.refundRequest.findUniqueOrThrow({ where: { id: refundRequestId }, select: { status: true, requestedAmountCents: true } });
    if (status === "PENDING" && requestedAmountCents !== answeredCents) return { movedToCents: requestedAmountCents ?? 0 };
    const claimed = await claim(tx);
    if (claimed.count === 1) await countSecondRefund(tx, { bookingId, refundRequestId });
    return { count: claimed.count, declinedCents: requestedAmountCents ?? 0 };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET).catch((err: unknown) => {
    const contended = transactionContendedResponse(err, "Held refund decline contended for the lock(1) budget", { context: { refundRequestId } });
    if (contended) return { contended };
    throw err;
  });
}

/** What of a held request an edit of the live booking owed, for its journal posting (`raiseRefundRequestHandBack`). */
export async function heldRequestEditCents(tx: Prisma.TransactionClient, about: { bookingId: string; refundRequestId: string }): Promise<number> {
  return (await readHeldMarker(tx, about.bookingId, about))?.snapshot.fromEditCents ?? 0;
}

/** The answer, in its own email, never the appeal's. Best effort, as the appeal's two are. */
export async function emailHeldRefundAnswer(data: {
  to: string;
  recipientMemberId: string;
  firstName: string;
  booking: { id: string; checkIn: Date; checkOut: Date };
  cents: number;
  answer: Parameters<typeof heldRefundAnsweredSentence>[1];
  adminNotes: string | null;
}, format: ClubFormat): Promise<void> {
  const { booking, firstName, adminNotes } = data;
  const answerSentence = heldRefundAnsweredSentence(formatCents(data.cents, format), data.answer);
  const html = await renderEmailHtml(() =>
    heldRefundAnsweredTemplate({ firstName, answerSentence, stillOwed: data.answer === "still_owed", adminNotes, checkIn: booking.checkIn, checkOut: booking.checkOut }));
  sendEmail({
    to: data.to,
    subject: `Your refund on hold — ${CLUB_BOOKINGS_NAME}`,
    html,
    bookingContext: { bookingId: booking.id, recipient: { kind: "member", memberId: data.recipientMemberId } },
    templateName: "held-refund-answered",
    templateData: {
      firstName,
      heldRefundAnswer: answerSentence,
      adminNotes: adminNotes ?? "",
      adminNotesLine: composeOptionalEmailLine("Notes", adminNotes),
      checkIn: formatStayDate(booking.checkIn, format),
      checkOut: formatStayDate(booking.checkOut, format),
    },
  }).catch((err) => logger.error({ err, bookingId: booking.id }, "Failed to send the held refund's answer to the member"));
}
