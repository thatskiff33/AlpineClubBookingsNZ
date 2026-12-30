/**
 * #3911 (`INV-PAY-126`): A REFUNDED TOTAL FALLING TO NOTHING ON A
 * BANK-TRANSFER PAYMENT WITH NO PROOF OF CAPTURE.
 *
 * A void of an edit's credit note can take the last refund off a payment whose
 * own records never showed money arriving: a group joiner the organiser paid
 * for (written SUCCEEDED with no receipt of its own, #3854), or a payment with
 * no payment record showing capture. Marking either SUCCEEDED would be a
 * guess, and an Internet Banking joiner's status is its capture evidence
 * (`INV-PAY-137`), so a later cancel could refund or credit cash never
 * received.
 *
 * The outcome is the owner's (decisions 15 Oct and 11 Nov 2026): a joiner is
 * paid only when the organiser's combined payment is recorded as paid;
 * otherwise, and for a payment with no such record, the status is left as it
 * is and an officer is alerted. Leaving it is not neutral: the app goes on
 * treating the booking by the status left, which the alert says. A joiner's
 * refunded status still reads as captured (`paymentShowsCaptureEvidence`):
 * left PARTIALLY_REFUNDED, a cancellation takes the paid path and owes the
 * whole amount back; left REFUNDED, the paid path refuses it
 * (`paymentEligibleForPaidCancelPath`), so a cancellation keeps the status and
 * gives nothing back. A payment with no records reads as never paid.
 *
 * The mechanism is this build's: the shared step (`decideXeroRefundedColumns`)
 * names no status for these two, only the reason, and the recount
 * (`repairRefundedPaymentBusinessState`) decides each here, in one short
 * transaction:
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
 *   for a payment with no record showing capture, the refunded figure alone is
 *   written and the status is left;
 * - ONE ALERT PER EPISODE: the first time a payment is left this way, a
 *   critical `xero` audit row is written in the same transaction, under the
 *   Payment row lock, so two recounts cannot both write it; only then is the
 *   alert returned. The row carries the payment's `updatedAt` as the locks
 *   hold it (after this decision's own write), so a later recount that finds
 *   the payment untouched finds the row and returns none. A held payment does
 *   re-enter this decision on every later recount (its refunded status with
 *   nothing refunded asks for SUCCEEDED again); that only takes the locks and
 *   writes nothing. Once anything writes the payment again (an officer's hand
 *   correction, a later edit note folded in), a later void that leaves it is a
 *   new episode and alerts again.
 *
 * No provider call, no money formatting and no send happens in the
 * transaction: the email is sent after the whole recount
 * (`sendLastDecisionFloorAlerts`).
 */
import { PaymentStatus, type Prisma } from "@prisma/client";
import { createAuditLog } from "@/lib/audit";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { groupSettlementOfOrganiserWhere, organiserHasPaidSettlement } from "@/lib/group-organiser-paid";
import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { notifyXeroSyncError } from "@/lib/xero-error-alert";
import { type UnprovenUnrefund, unrefundedStatus } from "./modification-note-refunds";

/** The alert type of a refunded status left in place because nothing proves the payment was received. */
export const PAID_STATUS_UNCONFIRMED_ERROR_TYPE = "bank-transfer-paid-status-unconfirmed";
/** Its durable record's audit action, one row per payment, reason and episode (`recordPaidStatusUnconfirmedOnce`). */
const PAID_STATUS_UNCONFIRMED_AUDIT_ACTION = "xero.payment.paid-status-unconfirmed";

/** A status left unconfirmed and newly recorded, held until the recount's transactions have committed (`sendPaidStatusUnconfirmedAlert`). */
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
            await tx.groupBookingSettlement.findFirst({ where: groupSettlementOfOrganiserWhere(parentBookingId), select: { status: true } }),
          )
        : false;

    const data: { refundedAmountCents?: number; status?: PaymentStatus } = {};
    if (asRead.refundedAmountCents !== input.refundedAmountCents) data.refundedAmountCents = input.refundedAmountCents;
    if (organiserPaid && asRead.status !== PaymentStatus.SUCCEEDED) data.status = PaymentStatus.SUCCEEDED;
    let outcome: "updated" | "unchanged" = "unchanged";
    if (Object.keys(data).length > 0) {
      if ((await tx.payment.updateMany({ where: asRead, data })).count !== 1) return wroteNothing("lost");
      outcome = "updated";
    }
    if (organiserPaid) return { outcome, alert: null };
    // Only after the claim held, so a lost decision records nothing.
    const left: PaidStatusUnconfirmedAlert = {
      paymentId: asRead.id, bookingId: now.bookingId, creditNoteId: input.creditNoteId, creditNoteNumber: input.creditNoteNumber, reason: input.reason, statusLeft: asRead.status,
    };
    return { outcome, alert: (await recordPaidStatusUnconfirmedOnce(tx, left)) ? left : null };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

/**
 * The durable record, as #3792's refused allocation change keeps one: the email
 * is limited to one an hour across every Xero error type (`notifyXeroSyncError`),
 * so an unrelated alert can suppress it, and this critical `xero` audit row is
 * what an officer can always find (the audit log, filtered to `xero`). One row
 * per episode, whichever note left it: an episode is the payment, the reason,
 * the status left and the payment's `updatedAt` as this transaction holds it.
 * A replay or a recount with no note of its own writes nothing, so it finds
 * the same `updatedAt` and the row; any write of the payment since (an
 * officer's correction, a later note folded in) starts a new episode. The
 * stamp is matched exactly, never compared with the row's `createdAt`, so no
 * two clocks are compared. Written only here, under the Payment row lock this
 * transaction holds, so the read and the write cannot race. True when this
 * call wrote it.
 */
async function recordPaidStatusUnconfirmedOnce(tx: Prisma.TransactionClient, alert: PaidStatusUnconfirmedAlert): Promise<boolean> {
  // Read after this decision's own write, so the stamp is the one a replay will find.
  const { updatedAt } = await tx.payment.findUniqueOrThrow({ where: { id: alert.paymentId }, select: { updatedAt: true } });
  const heldSince = updatedAt.toISOString();
  const recorded = await tx.auditLog.findFirst({
    where: {
      action: PAID_STATUS_UNCONFIRMED_AUDIT_ACTION,
      entityId: alert.paymentId,
      AND: [
        { metadata: { path: ["reason"], equals: alert.reason } },
        { metadata: { path: ["statusLeft"], equals: alert.statusLeft } },
        { metadata: { path: ["heldSince"], equals: heldSince } },
      ],
    },
    select: { id: true },
  });
  if (recorded) return false;
  await createAuditLog(
    {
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
      details: paidStatusUnconfirmedMessage(alert),
      metadata: { source: "xero-inbound-credit-note", xeroCreditNoteId: alert.creditNoteId ?? "", reason: alert.reason, statusLeft: alert.statusLeft, heldSince },
    },
    tx,
  );
  return true;
}

/** Why nothing shows the money arrived, and what to look for in the bank. */
const UNCONFIRMED_REASON: Record<UnprovenUnrefund, { why: string; check: string }> = {
  "organiser-settled-child": {
    why: "The booking was paid for by its group organiser, and the organiser's combined payment for the group is not recorded as paid, so nothing shows the money was received.",
    check: "Check the bank for the group organiser's transfer for this group, then correct the payment.",
  },
  "no-payment-records": {
    why: "The payment has no payment record showing its money was received.",
    check: "Check the bank for this booking's transfer, then correct the payment.",
  },
};

/**
 * How the app treats the booking until an officer corrects it, by the reason
 * and the status left. A joiner's refunded status reads as captured
 * (`paymentShowsCaptureEvidence`), but the paid cancel path admits only
 * SUCCEEDED and PARTIALLY_REFUNDED (`paymentEligibleForPaidCancelPath`): left
 * REFUNDED, a cancellation keeps the status and gives nothing back. A payment
 * with no records reads as never paid whichever refunded status it keeps.
 */
function unconfirmedMeanwhile(reason: UnprovenUnrefund, statusLeft: PaymentStatus): string {
  if (reason === "no-payment-records") {
    return "Until it is corrected, the app treats this booking as never paid: a cancellation will treat it as unpaid and give nothing back.";
  }
  if (statusLeft === PaymentStatus.PARTIALLY_REFUNDED) {
    return "Until it is corrected, the app treats this booking as fully paid: a cancellation will count the full amount as paid and owe it back, so do not cancel or refund it before checking the bank.";
  }
  return "Until it is corrected, the app treats this booking as paid and already refunded: a cancellation will keep that status and give nothing back, so do not refund it by hand before checking the bank.";
}

/** The alert, in plain English: the payment and booking, what happened, what was left, how the app treats it, and what to check in the bank. */
export function paidStatusUnconfirmedMessage(alert: PaidStatusUnconfirmedAlert): string {
  const found = alert.creditNoteNumber ? ` when credit note ${alert.creditNoteNumber} changed in Xero` : "";
  const { why, check } = UNCONFIRMED_REASON[alert.reason];
  const meanwhile = unconfirmedMeanwhile(alert.reason, alert.statusLeft);
  return `Bank-transfer payment ${alert.paymentId} on booking ${alert.bookingId}: the refunds Xero accounts for on it fell to nothing${found}. ${why} Its status was left as ${alert.statusLeft}, with nothing refunded. ${meanwhile} ${check}`;
}

/** Sent outside any transaction, once per recorded row; the email is one an hour across every Xero sync error (`notifyXeroSyncError`), which never throws. */
export async function sendPaidStatusUnconfirmedAlert(alert: PaidStatusUnconfirmedAlert): Promise<void> {
  await notifyXeroSyncError({
    errorType: PAID_STATUS_UNCONFIRMED_ERROR_TYPE,
    operation: `inbound-credit-note-repair:${alert.creditNoteId ?? `recount:${alert.paymentId}`}`,
    errorMessage: paidStatusUnconfirmedMessage(alert),
  });
}
