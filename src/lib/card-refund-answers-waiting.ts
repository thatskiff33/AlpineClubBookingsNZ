/**
 * ALP-1203 (`INV-PAY-190`): THE CARD REFUNDS AN OFFICER'S ANSWER PUT BACK IN THE QUEUE, NOT ASKED FOR YET. The rest of a card refund waits
 * out the time a worker could still be sending the whole, and meanwhile is on no other Stuck States list: this one says what goes and
 * when, and is where the answer can be undone first. Reads only.
 */
import { sendAtForScreen } from "@/lib/card-refund-answer-options";
import { liveAnswersOnPayments } from "@/lib/card-refund-dashboard-answer-store";
import { reArmWouldSendCents } from "@/lib/card-refund-dead-row";
import { RELEASED_BY_ANSWERS, releasedByAnswersIn } from "@/lib/card-refund-hold-refunds";
import { formatBookingReference } from "@/lib/booking-reference";
import { CARD_REFUND_OPERATION_WHERE } from "@/lib/open-card-refund-owed";
import { PAYMENT_RECOVERY_OPERATION_NOT_TRIED } from "@/lib/payment-recovery-constants";
import { prisma } from "@/lib/prisma";

export interface AnsweredRefundWaiting {
  operationId: string;
  bookingId: string;
  bookingReference: string;
  sendCents: number;
  /** An ISO instant, or null where it is due now. */
  sendAt: string | null;
  /** The officer's answers that released it, each of which an Undo takes back. */
  answers: { answerId: string; stripeRefundId: string; amountCents: number }[];
}

export async function listAnsweredRefundsWaiting(now: Date = new Date()): Promise<AnsweredRefundWaiting[]> {
  const operations = await prisma.paymentRecoveryOperation.findMany({
    where: { AND: [CARD_REFUND_OPERATION_WHERE, { ...PAYMENT_RECOVERY_OPERATION_NOT_TRIED, lastError: { startsWith: RELEASED_BY_ANSWERS } }] },
    include: { paymentTransaction: true },
    orderBy: [{ nextRetryAt: "asc" }, { id: "asc" }],
  });
  if (operations.length === 0) return [];
  const live = (await liveAnswersOnPayments([...new Set(operations.map((operation) => operation.paymentId))])) ?? [];
  return operations.map((operation) => {
    const names = releasedByAnswersIn(operation.lastError);
    return {
      operationId: operation.id,
      bookingId: operation.bookingId,
      bookingReference: formatBookingReference(operation.bookingId),
      sendCents: reArmWouldSendCents(operation) ?? operation.amountCents,
      sendAt: sendAtForScreen(operation.nextRetryAt, now),
      answers: live
        .filter((answer) => answer.answered && answer.source === "officer" && answer.paymentId === operation.paymentId && names.includes(answer.stripeRefundId))
        .map((answer) => ({ answerId: answer.id, stripeRefundId: answer.stripeRefundId, amountCents: answer.amountCents })),
    };
  });
}
