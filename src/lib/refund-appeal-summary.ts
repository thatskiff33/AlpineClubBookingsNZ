import { isHeldRefundRequestId } from "@/lib/held-refund-request";

/**
 * What ANYONE who can open a cancelled booking may read of its latest refund
 * appeal (ALP-1239, `INV-SSOT`): its result, the amount asked for and the amount
 * approved. The Cancellation Outcome card shows this to every viewer, and a
 * linked guest's Transaction History shows these amounts and no others.
 *
 * The owner's reason and the officer's note are not in the result, so a reader
 * of it cannot show them (owner decision, 28 Dec 2026, #4480).
 */
interface RefundAppealSummary {
  id: string;
  status: "PENDING" | "APPROVED" | "REJECTED";
  /** Null when no amount was asked for. */
  requestedAmountCents: number | null;
  /** Null until an amount above zero is approved. */
  approvedAmountCents: number | null;
}

/** `refundRequests` is newest first, as the booking page loads it. A refund the app held is nobody's appeal (ALP-1230). */
export function latestRefundAppealSummary(refundRequests: readonly RefundAppealSummary[]): RefundAppealSummary | null {
  const latest = refundRequests.find((request) => !isHeldRefundRequestId(request.id));
  if (!latest) return null;
  return {
    id: latest.id,
    status: latest.status,
    requestedAmountCents: latest.requestedAmountCents || null,
    approvedAmountCents: latest.approvedAmountCents || null,
  };
}

/** ALP-1230 (`INV-PAY-196`): the refund on hold on this booking and where its answer stands, for the same readers; null with none. */
export function heldRefundSummary(refundRequests: readonly RefundAppealSummary[]): { status: RefundAppealSummary["status"]; cents: number } | null {
  const held = refundRequests.find((request) => isHeldRefundRequestId(request.id));
  return held ? { status: held.status, cents: (held.status === "APPROVED" ? held.approvedAmountCents : null) ?? held.requestedAmountCents ?? 0 } : null;
}
