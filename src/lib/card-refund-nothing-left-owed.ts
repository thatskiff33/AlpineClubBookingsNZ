/**
 * `INV-SSOT`: a card refund closed with nothing left owed (`INV-PAY-149`, `INV-PAY-190`), as its row and the audit log keep it, whether an
 * officer closed it by hand (`closeCardRefundNothingLeftOwed`) or their answer about a Stripe refund did (`settleAnsweredRows`). Each
 * caller claims the row itself, under its locks.
 */
import { PaymentRecoveryOperationStatus, type Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { bookingOwner } from "@/lib/booking-owner";
import { NOTHING_LEFT_OWED_MARKER } from "@/lib/card-refund-repair-copy";

/** What the close writes on the row. `lastError` is the marker, alone or with the hold it had before (`closedAfterHold`). */
export function nothingLeftOwedData(closedAt: Date, lastError: string = NOTHING_LEFT_OWED_MARKER) {
  return { status: PaymentRecoveryOperationStatus.SUCCEEDED, succeededAt: closedAt, nextRetryAt: null, processingStartedAt: null, lastError };
}

export async function auditNothingLeftOwed(
  tx: Prisma.TransactionClient,
  { row, booking, actingMemberId, summary, metadata }: {
    row: { id: string; bookingId: string; paymentId: string };
    booking: { memberId: string | null };
    actingMemberId: string;
    summary: string;
    metadata: Prisma.InputJsonObject;
  },
): Promise<void> {
  await createAuditLog(
    {
      action: "booking-payment.card-refund.nothing-left-owed",
      memberId: actingMemberId,
      actorMemberId: actingMemberId,
      subjectMemberId: bookingOwner(booking).memberId,
      targetId: row.bookingId,
      entityType: "PaymentRecoveryOperation",
      entityId: row.id,
      category: "payment",
      severity: "important",
      outcome: "success",
      summary,
      metadata: { operationId: row.id, bookingId: row.bookingId, paymentId: row.paymentId, ...metadata },
    },
    tx,
  );
}
