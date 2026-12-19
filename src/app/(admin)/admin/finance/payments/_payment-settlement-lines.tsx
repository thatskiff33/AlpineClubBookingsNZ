/**
 * WHAT A PAYMENTS-LIST ROW'S CANCELLATION SETTLED (ALP-1010): the lines under
 * the row's Settlement chip. Every figure comes from the payments service;
 * nothing is recomputed here. Kept beside the page so the page shell stays
 * under its size ceiling.
 *
 * The lines never count a cent twice. The first two split the payment's
 * refunded total (`refundedReturnedCents`): money returned the way it came
 * (ALP-1009's wording), and money held as account credit. The last two split
 * the account credit applied to the booking: what the cancellation restored,
 * and what it did not return (`keptAppliedCreditCents`), which is never part
 * of the refunded total.
 */
import type { ClubFormat } from "@/lib/club-format";
import { refundMethodWording, type getCancellationSettlementBreakdown } from "@/lib/payment-status-display";
import type { PaymentSource } from "@prisma/client";
import { formatCents } from "@/lib/utils";

export function PaymentSettlementLines({
  payment,
  format,
}: {
  payment: {
    source: PaymentSource;
    refundedReturnedCents: number;
    keptAppliedCreditCents: number;
    cancellationSettlement: ReturnType<typeof getCancellationSettlementBreakdown>;
  };
  format: ClubFormat;
}) {
  const settlement = payment.cancellationSettlement;
  const kept = payment.keptAppliedCreditCents;
  if (payment.refundedReturnedCents <= 0 && settlement.restoredAppliedCreditCents <= 0 && kept <= 0) return null;
  return (
    <div className="space-y-1 text-xs text-muted-foreground">
      {settlement.refundToOriginalMethodCents > 0 && (
        <p className="tabular-nums">{refundMethodWording(payment.source).line}: {formatCents(settlement.refundToOriginalMethodCents, format)}</p>
      )}
      {settlement.accountCreditCents > 0 && (
        <p className="tabular-nums">Account credit: {formatCents(settlement.accountCreditCents, format)}</p>
      )}
      {settlement.restoredAppliedCreditCents > 0 && (
        <p className="tabular-nums">Restored credit: {formatCents(settlement.restoredAppliedCreditCents, format)}</p>
      )}
      {kept > 0 && <p className="tabular-nums">Applied credit not returned: {formatCents(kept, format)}</p>}
    </div>
  );
}
