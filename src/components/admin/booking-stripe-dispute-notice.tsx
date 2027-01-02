import type { ShownDispute } from "@/lib/group-payment-disputes";
import { STRIPE_DISPUTE_STATUS_LABEL, disputeHoldsCapture } from "@/lib/stripe-dispute-note";

/** ALP-1455: which payment the dispute is on, when it is not simply this booking's own. */
const paymentLabel: Record<ShownDispute["on"], string> = {
  "this-booking": "",
  "earlier-group-payment": ", on an earlier card payment for this group",
  "organiser-payment": ", on the group organiser's card payment that paid for this booking",
};

/** What an open or lost dispute on that payment holds back. */
const holdNote: Record<ShownDispute["on"], string> = {
  "this-booking": "No card refund or account credit is issued for this payment while a dispute is open or lost; a cancellation is handed to the treasurer.",
  "earlier-group-payment": "No card refund is made out of that earlier payment while its dispute is open or lost. It does not hold back refunds from the payment the group is on now.",
  "organiser-payment": "No card refund is made out of that payment while a dispute is open or lost. A refund still owed for this booking goes to the treasurer.",
};

/**
 * #4911 (`INV-PAY-154`): the booking page's officer-only line that the booking's
 * card payment is disputed by the cardholder, and how each dispute stands, read
 * from the `StripeDispute` record. While one is open or lost the app issues no
 * card refund or account credit for the payment; the line says so, so the
 * booking officer does not read a paid booking as paid.
 */
export function BookingStripeDisputeNotice({
  disputes,
}: {
  disputes: readonly ShownDispute[];
}) {
  const holds = new Set(disputes.filter((dispute) => disputeHoldsCapture(dispute.status)).map((dispute) => dispute.on));
  return (
    <div
      role="status"
      data-testid="booking-stripe-dispute-notice"
      className={`mb-4 rounded-md border p-4 text-sm ${holds.size ? "border-warning-6 bg-warning-3" : "border-border bg-muted"}`}
    >
      <ul className="space-y-1">
        {disputes.map((dispute) => (
          <li key={dispute.stripeDisputeId} className="font-medium">
            {`Disputed by cardholder - ${STRIPE_DISPUTE_STATUS_LABEL[dispute.status]} (Stripe dispute ${dispute.stripeDisputeId})${paymentLabel[dispute.on]}`}
          </li>
        ))}
      </ul>
      {[...holds].map((on) => <p key={on} className="mt-1 text-muted-foreground">{holdNote[on]}</p>)}
    </div>
  );
}
