/**
 * What the admins are told when a group's card payment settled nothing. Split
 * from `stripe-webhook-service.ts` (ALP-1113), its only caller.
 */
import { GroupBookingStatus } from "@prisma/client";
import type Stripe from "stripe";
import { logAudit } from "@/lib/audit";
import type { ClubFormat } from "@/lib/club-format";
import { sendAdminPaymentFailureAlert } from "@/lib/email";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/utils";

/**
 * ALP-1113: a group's payment the apply found already refunded in Stripe, and has
 * just recorded so. The app may not have made that refund: staff may have, or a
 * delivery that stopped before it recorded its own, and nobody has been told. Run
 * only by the delivery that recorded it, so a replay is silent.
 */
export async function alertGroupSettlementRefundFoundInStripe(
  paymentIntent: Stripe.PaymentIntent,
  format: ClubFormat,
) {
  const groupBookingId = paymentIntent.metadata?.groupBookingId ?? null;
  logAudit({
    action: "group.settlement.refund_found_in_stripe",
    category: "payment",
    entityType: "GroupBooking",
    entityId: groupBookingId ?? undefined,
    targetId: groupBookingId ?? paymentIntent.id,
    details: JSON.stringify({
      paymentIntentId: paymentIntent.id,
      amountCents: paymentIntent.amount,
    }),
  });

  const refunded = `Group settlement payment ${paymentIntent.id} of ${formatCents(paymentIntent.amount, format)} was already refunded in Stripe`;
  await alertSupersededGroupSettlementIntent(
    paymentIntent,
    groupBookingId,
    (groupStatus) =>
      groupStatus === GroupBookingStatus.CANCELLED
        ? `${refunded}. The group is cancelled, so it was not counted. Check in Stripe that the refund has completed.`
        : `${refunded}, so it was not counted and the group is not paid. Check in Stripe that the refund has completed, then ask the organiser to pay again or cancel their booking. If nobody pays, any bed still held for a joiner is released at the group's usual payment deadline.`,
    format
  );
}

/** Best-effort admin alert for a group-settlement capture that settled nothing; never throws. */
export async function alertSupersededGroupSettlementIntent(
  paymentIntent: Stripe.PaymentIntent,
  groupBookingId: string | null,
  message: string | ((groupStatus: GroupBookingStatus | null) => string),
  format: ClubFormat,
) {
  try {
    const group = groupBookingId
      ? await prisma.groupBooking.findUnique({
          where: { id: groupBookingId },
          select: {
            status: true,
            organiserMember: { select: { firstName: true, lastName: true } },
            organiserBooking: { select: { checkIn: true, checkOut: true } },
          },
        })
      : null;

    await sendAdminPaymentFailureAlert({
      memberName: group
        ? `${group.organiserMember.firstName} ${group.organiserMember.lastName}`
        : "Unknown group organiser",
      checkIn: group?.organiserBooking.checkIn ?? null,
      checkOut: group?.organiserBooking.checkOut ?? null,
      amountCents: paymentIntent.amount,
      errorMessage: typeof message === "string" ? message : message(group?.status ?? null),
      paymentIntentId: paymentIntent.id,
    }, format);
  } catch (err) {
    logger.error(
      { err, paymentIntentId: paymentIntent.id, groupBookingId },
      "Failed to send admin alert for superseded group settlement PaymentIntent"
    );
  }
}
