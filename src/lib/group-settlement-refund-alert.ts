/**
 * What the admins are told when a group's card payment was refunded: it settled
 * nothing, or (ALP-1126) it settled the group as it was being refunded. Split
 * from `stripe-webhook-service.ts` (ALP-1113), its only caller.
 */
import { GroupBookingStatus } from "@prisma/client";
import type Stripe from "stripe";
import { sendReplayableAdminAlertOnceEver } from "@/lib/admin-alert-once-replayable";
import { logAudit } from "@/lib/audit";
import type { ClubFormat } from "@/lib/club-format";
import { sendAdminPaymentFailureAlert } from "@/lib/email";
import type { GroupSettlementRefundMark } from "@/lib/group-settlement";
import { organiserBookingPaidByIntent } from "@/lib/group-settlement-children";
import logger from "@/lib/logger";
import { isRefusedRefundStatus } from "@/lib/payment-transaction-status";
import { prisma } from "@/lib/prisma";
import { listRefundsForPaymentIntent } from "@/lib/stripe";
import { formatCents } from "@/lib/utils";

/** What the webhook's refund of a group payment that settled nothing says of itself in Stripe. */
export const SUPERSEDED_REFUND_REASON = "group_settlement_superseded";

/** The app's own refund of such a payment, by the reason it stamps: never a joiner's refund from the same payment, nor one staff made in Stripe. */
export const isAppSupersededGroupRefund = ({ metadata }: Pick<Stripe.Refund, "metadata">) => metadata?.reason === SUPERSEDED_REFUND_REASON;

/** The app's own refund of such a payment, which Stripe has not refused: money it already sent back. */
export const isLiveSupersededGroupRefund = (refund: Pick<Stripe.Refund, "status" | "metadata">) =>
  isAppSupersededGroupRefund(refund) && !isRefusedRefundStatus(refund.status);

/**
 * ALP-1126: a refund the apply found already made in Stripe, by what its mark
 * did. Silent when there was nothing to record: another delivery has told them.
 */
export async function alertGroupSettlementFoundRefunded(
  paymentIntent: Stripe.PaymentIntent,
  mark: GroupSettlementRefundMark | undefined,
  format: ClubFormat,
) {
  if (mark?.outcome === "recorded") await alertGroupSettlementRefundFoundInStripe(paymentIntent, format);
  if (mark?.outcome === "group_paid") await alertPaidGroupSettlementRefundedOnce(paymentIntent, mark.organiserBookingId, format);
}

/**
 * ALP-1126: a delivery that finds its group already paid by this payment. An
 * earlier one may have refunded it as the organiser's other window settled the
 * group, and stopped before it could say so. Asks Stripe for that refund, by its
 * own reason: a joiner's reduction or a cancellation refunds this payment too. A
 * failed read throws, so Stripe delivers again.
 */
export async function alertPaidGroupIfAlreadyRefunded(paymentIntent: Stripe.PaymentIntent, format: ClubFormat) {
  const organiserBookingId = await organiserBookingPaidByIntent(prisma, paymentIntent.id);
  if (!organiserBookingId) return;
  const refunded = (await listRefundsForPaymentIntent(paymentIntent.id)).some(isLiveSupersededGroupRefund);
  if (refunded) await alertPaidGroupSettlementRefundedOnce(paymentIntent, organiserBookingId, format);
}

/**
 * ALP-1126: a payment was refunded and marked the group paid, both at once. Once
 * per payment, whichever delivery finds it. No screen can undo either half, so the officers are told what stands
 * and what not to do.
 */
export async function alertPaidGroupSettlementRefundedOnce(
  paymentIntent: Stripe.PaymentIntent,
  organiserBookingId: string,
  format: ClubFormat,
) {
  await sendReplayableAdminAlertOnceEver({
    key: `group-settlement-paid-but-refunded:${paymentIntent.id}`,
    label: "alert for a paid group whose payment was refunded",
    context: { paymentIntentId: paymentIntent.id, organiserBookingId },
    alert: {
      kind: "payment-recovery",
      bookingId: organiserBookingId,
      amountCents: paymentIntent.amount,
      paymentIntentId: paymentIntent.id,
      errorMessage: `This group is marked paid, but its payment ${paymentIntent.id} of ${formatCents(paymentIntent.amount, format)} was refunded: the group changed while the refund was being made, and both went through. The organiser has the money back, and the joiners' bookings still read as paid. Check in Stripe that the refund has completed. If they are still coming, arrange for the organiser to pay the club directly and keep your own note of it, because the app cannot take this payment again. If the group is later cancelled, the app may try to refund this payment again and Stripe will refuse: nothing more is owed on it.`,
    },
    format,
  });
}

/**
 * ALP-1113: a group's payment the apply found already refunded in Stripe, and has
 * just recorded so. The app may not have made that refund: staff may have, or a
 * delivery that stopped before it recorded its own, and nobody has been told. Run
 * only by the delivery that recorded it, so a replay is silent.
 */
async function alertGroupSettlementRefundFoundInStripe(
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
