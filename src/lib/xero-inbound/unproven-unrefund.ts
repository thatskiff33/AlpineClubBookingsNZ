/**
 * #3911 (`INV-PAY-126`; owner decisions 15 Oct and 11 Nov 2026): A REFUNDED
 * TOTAL FALLING TO NOTHING ON A BANK-TRANSFER PAYMENT WITH NO PROOF OF CAPTURE.
 *
 * A void of an edit's credit note can take the last refund off a payment whose
 * own records never showed money arriving: a group joiner the organiser paid
 * for (written SUCCEEDED with no receipt of its own, #3854), or a payment with
 * no payment records. Marking either SUCCEEDED would be a guess, and an
 * Internet Banking joiner's status is its capture evidence (`INV-PAY-137`), so
 * a later cancel could refund or credit cash never received.
 *
 * The shared step (`decideXeroRefundedColumns`) names no status for these two,
 * only the reason. The recount (`repairRefundedPaymentBusinessState`) then
 * decides each here, in one short transaction:
 *
 * - global `lock(1)` first, then the Payment row (`INV-LOCK-002`), so a group
 *   settle, hand-back, cancel or capture cannot commit between the reads and
 *   the write;
 * - the payment re-read as the recount read it (the claim): changed, nothing
 *   is written and the recount decides it once more from scratch ("lost");
 * - the capture rule asked again under the locks (`unrefundedStatus`): a
 *   different answer is "lost" too;
 * - a joiner is SUCCEEDED only when its organiser's combined settlement, read
 *   under the locks, is paid (`organiserHasPaidSettlement`). Otherwise, and
 *   for a payment with no records, the refunded figure alone is written, the
 *   status is left, and the alert for an officer is returned.
 *
 * No provider call, no formatting and no send happens in the transaction: the
 * alert is sent after the whole recount (`sendLastDecisionFloorAlerts`).
 */
import { PaymentStatus, type Prisma } from "@prisma/client";
import { createAuditLog } from "@/lib/audit";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import logger from "@/lib/logger";
import { organiserHasPaidSettlement } from "@/lib/group-organiser-paid";
import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { notifyXeroSyncError } from "@/lib/xero-error-alert";
import { type UnprovenUnrefund, unrefundedStatus } from "./modification-note-refunds";

/** The alert type of a refunded status left in place because nothing proves the payment was received. */
export const PAID_STATUS_UNCONFIRMED_ERROR_TYPE = "bank-transfer-paid-status-unconfirmed";
/** Its durable record's audit action (`recordPaidStatusUnconfirmed`). */
const PAID_STATUS_UNCONFIRMED_AUDIT_ACTION = "xero.payment.paid-status-unconfirmed";

/** A status left unconfirmed, held until the recount's transactions have committed (`sendPaidStatusUnconfirmedAlert`). */
export type PaidStatusUnconfirmedAlert = {
  paymentId: string;
  bookingId: string;
  creditNoteId: string | null;
  creditNoteNumber: string | null;
  reason: UnprovenUnrefund;
  statusLeft: PaymentStatus;
};

/** The Payment row as the recount read it: the claim every write of it is made through (#3979). */
type PaymentAsRead = { id: string; status: PaymentStatus; refundedAmountCents: number; amountCents: number; updatedAt: Date };

type UnprovenUnrefundDecision = { outcome: "updated" | "unchanged" | "lost" | "recount"; alert: PaidStatusUnconfirmedAlert | null };

const wroteNothing = (outcome: "lost" | "recount"): UnprovenUnrefundDecision => ({ outcome, alert: null });

/**
 * Decide one such payment under lock(1) then its Payment row. `noteStoppedCounting`
 * is the recount's re-read of the synced note's own rows on the payment (#4288),
 * run under the same locks; true writes nothing ("recount").
 */
export async function decideUnprovenUnrefund(input: {
  asRead: PaymentAsRead;
  /** Why the lock-free decision could name no status. */
  reason: UnprovenUnrefund;
  /** The refunded figure the shared step decided, within the bank-transfer floor. */
  refundedAmountCents: number;
  creditNoteId: string | null;
  creditNoteNumber: string | null;
  noteStoppedCounting?: (tx: Prisma.TransactionClient) => Promise<boolean>;
}): Promise<UnprovenUnrefundDecision> {
  const { asRead } = input;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await lockPaymentForRefundedTotal(tx, asRead.id);
    if (await input.noteStoppedCounting?.(tx)) return wroteNothing("recount");

    // The claim, and the booking's group link as it is now.
    const now = await tx.payment.findFirst({
      where: asRead,
      select: { bookingId: true, booking: { select: { organiserSettled: true, parentBookingId: true } } },
    });
    if (!now) return wroteNothing("lost");
    // The capture rule again, on what the locks hold still: a receipt captured meanwhile is the ordinary rule's to decide.
    const proof = await unrefundedStatus({ id: asRead.id, booking: now.booking }, tx);
    if (proof.unprovenUnrefund !== input.reason) return wroteNothing("lost");

    // Only the organiser's combined payment, recorded as paid, vouches for a joiner. Nothing vouches for a payment with no records.
    const { parentBookingId } = now.booking;
    const organiserPaid =
      input.reason === "organiser-settled-child" && parentBookingId !== null
        ? organiserHasPaidSettlement(
            await tx.groupBookingSettlement.findFirst({ where: { groupBooking: { organiserBookingId: parentBookingId } }, select: { status: true } }),
          )
        : false;

    const data: { refundedAmountCents?: number; status?: PaymentStatus } = {};
    if (asRead.refundedAmountCents !== input.refundedAmountCents) data.refundedAmountCents = input.refundedAmountCents;
    if (organiserPaid && asRead.status !== PaymentStatus.SUCCEEDED) data.status = PaymentStatus.SUCCEEDED;
    const alert: PaidStatusUnconfirmedAlert | null = organiserPaid
      ? null
      : { paymentId: asRead.id, bookingId: now.bookingId, creditNoteId: input.creditNoteId, creditNoteNumber: input.creditNoteNumber, reason: input.reason, statusLeft: asRead.status };
    if (Object.keys(data).length === 0) return { outcome: "unchanged", alert };
    return (await tx.payment.updateMany({ where: asRead, data })).count === 1 ? { outcome: "updated", alert } : wroteNothing("lost");
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

/** Why nothing shows the money arrived, and what to look for in the bank. */
const UNCONFIRMED_REASON: Record<UnprovenUnrefund, { why: string; check: string }> = {
  "organiser-settled-child": {
    why: "The booking was paid for by its group organiser, and the organiser's combined payment for the group is not recorded as paid, so nothing shows the money was received.",
    check: "Check the bank for the group organiser's transfer for this group before treating the booking as paid.",
  },
  "no-payment-records": {
    why: "The payment has no payment records showing whether its money was received.",
    check: "Check the bank for this booking's transfer before treating the booking as paid or as unpaid.",
  },
};

/** The alert, in plain English: the payment and booking, what happened, what was left, and what to check in the bank. */
export function paidStatusUnconfirmedMessage(alert: PaidStatusUnconfirmedAlert): string {
  const found = alert.creditNoteNumber ? ` when credit note ${alert.creditNoteNumber} changed in Xero` : "";
  const { why, check } = UNCONFIRMED_REASON[alert.reason];
  return `Bank-transfer payment ${alert.paymentId} on booking ${alert.bookingId}: the refunds Xero accounts for on it fell to nothing${found}. ${why} The payment was left as ${alert.statusLeft} with nothing refunded; it was not marked paid or unpaid. ${check}`;
}

/**
 * The durable record, as #3792's refused allocation change keeps one: the email
 * is limited to one an hour across every Xero error type (`notifyXeroSyncError`),
 * so an unrelated alert can suppress it, and this critical `xero` audit row is
 * what an officer can always find (the audit log, filtered to `xero`). One row
 * per payment, note and reason, so a replayed sync adds none. Best-effort: a
 * failed write is logged and never undoes the decision.
 */
async function recordPaidStatusUnconfirmed(alert: PaidStatusUnconfirmedAlert, errorMessage: string): Promise<void> {
  try {
    const recorded = await prisma.auditLog.findFirst({
      where: {
        action: PAID_STATUS_UNCONFIRMED_AUDIT_ACTION,
        entityId: alert.paymentId,
        AND: [
          { metadata: { path: ["xeroCreditNoteId"], equals: alert.creditNoteId ?? "" } },
          { metadata: { path: ["reason"], equals: alert.reason } },
        ],
      },
      select: { id: true },
    });
    if (recorded) return;
    await createAuditLog({
      action: PAID_STATUS_UNCONFIRMED_AUDIT_ACTION,
      targetId: alert.bookingId,
      // No subject member: the row is for officers, and a subject would put
      // its summary on the member's own timeline (INV-PRIV-018).
      entityType: "Payment",
      entityId: alert.paymentId,
      category: "xero",
      severity: "critical",
      outcome: "failure",
      summary: "Bank-transfer payment's paid status left unconfirmed after a Xero credit note change",
      details: errorMessage,
      metadata: {
        source: "xero-inbound-credit-note",
        xeroCreditNoteId: alert.creditNoteId ?? "",
        reason: alert.reason,
        statusLeft: alert.statusLeft,
      },
    });
  } catch (err) {
    logger.error({ err, paymentId: alert.paymentId, creditNoteId: alert.creditNoteId }, "Failed to record a bank-transfer paid status left unconfirmed (#3911)");
  }
}

/** Recorded, then sent, outside any transaction; the email is one an hour across every Xero sync error (`notifyXeroSyncError`), which never throws. */
export async function sendPaidStatusUnconfirmedAlert(alert: PaidStatusUnconfirmedAlert): Promise<void> {
  const errorMessage = paidStatusUnconfirmedMessage(alert);
  await recordPaidStatusUnconfirmed(alert, errorMessage);
  await notifyXeroSyncError({
    errorType: PAID_STATUS_UNCONFIRMED_ERROR_TYPE,
    operation: `inbound-credit-note-repair:${alert.creditNoteId ?? `recount:${alert.paymentId}`}`,
    errorMessage,
  });
}
