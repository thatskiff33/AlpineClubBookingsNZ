/**
 * What an officer is told before saving a booking edit without emailing the
 * member (`INV-LOCKOUT-073`): "Save without emailing" withholds the change
 * email, never the request for what the change leaves owing by Internet
 * Banking (`sendSilentEditPaymentRequest`). One sentence, shown wherever that
 * choice can leave an amount owing, so no screen promises more silence than the
 * booking keeps.
 *
 * Not shown while the booking's "No emails" switch is on: that switch withholds
 * the request too, and `BookingNoEmailsNotice` says so instead.
 */
const SILENT_EDIT_PAYMENT_NOTE =
  "If this change leaves money owing by Internet Banking, the member is still sent a payment request for it.";

export function SilentEditPaymentNotice() {
  return (
    <p
      data-testid="silent-edit-payment-notice"
      className="rounded-md border border-warning-6 bg-warning-3 px-3 py-2 text-sm text-warning-11"
    >
      {SILENT_EDIT_PAYMENT_NOTE}
    </p>
  );
}
