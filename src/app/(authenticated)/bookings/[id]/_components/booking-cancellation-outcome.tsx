import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import type { BoundClubFormat } from "@/lib/club-format-bound";
import { humanizeStatus, paymentStatusClass } from "@/lib/status-colors";
import type { BookingDetailRecord } from "../_lib/load-booking-detail";
import type { BookingDetailPayment } from "../_lib/booking-detail-payment";

/**
 * WHAT CANCELLATION RETURNED (#2958): the cancellation outcome card — display
 * status, what went back to the original method, what became account credit,
 * what was retained, restored credit, change fees and the latest refund appeal.
 * Figures come from the payment projection; nothing is recomputed here. Moved
 * verbatim from `page.tsx`.
 *
 * #3991: for a viewer `canSeeOwnerCredit` excludes (a linked guest) the
 * projection hides the two account-credit lines (`showCancellationCreditLines`)
 * and the hand-back note, and gives a neutral badge; what was paid, returned to
 * the card and retained stays, which still lets the credit be worked out.
 *
 * ALP-1001: the restored-credit line does not wait on a captured payment. A
 * booking paid wholly by account credit took no payment, and its cancellation
 * still gives the credit back.
 *
 * ALP-1010: nor does the line for the applied credit it did not return. That
 * line is account credit only; "Returned to original payment method" is card
 * or bank money, so no cent is on both.
 */
export function BookingCancellationOutcome({
  booking,
  money,
  payment,
}: {
  booking: BookingDetailRecord;
  money: BoundClubFormat;
  payment: BookingDetailPayment;
}) {
  const {
    paymentDisplay,
    noPaymentRowDetail,
    originalPaymentCaptured,
    cancellationSettlement,
    restoredAppliedCreditCents,
    keptAppliedCreditCents,
    retainedAfterCancellationCents,
    handBackOwedAfterCancellationCents,
    showHandBackOwedNote,
    showCancellationCreditLines,
    latestRefundAppeal,
  } = payment;
  return (
    <>
      {booking.status === "CANCELLED" && (
        <Card id="cancellation" className="scroll-mt-20">
          <CardHeader>
            <CardTitle headingLevel={2}>Cancellation Outcome</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Badge
                className={
                  paymentDisplay
                    ? paymentStatusClass(paymentDisplay.toneStatus)
                    : "bg-muted text-muted-foreground"
                }
              >
                {paymentDisplay?.label ?? "Cancelled Before Payment"}
              </Badge>
              <p className="text-sm text-muted-foreground">
                {paymentDisplay?.detail ?? noPaymentRowDetail}
              </p>
            </div>

            <div className="grid gap-3 text-sm sm:grid-cols-2">
              <div>
                <span className="text-muted-foreground">Original payment:</span>{" "}
                {originalPaymentCaptured && booking.payment
                  ? money.cents(booking.payment.amountCents)
                  : "No original payment captured"}
              </div>

              {originalPaymentCaptured && cancellationSettlement && (
                <>
                  <div>
                    <span className="text-muted-foreground">
                      Returned to original payment method:
                    </span>{" "}
                    {money.cents(
                      cancellationSettlement.refundToOriginalMethodCents
                    )}
                  </div>

                  {/* #3991: the owner's credit, not a linked guest's to read. */}
                  {showCancellationCreditLines && (
                    <div>
                      <span className="text-muted-foreground">Held as account credit:</span>{" "}
                      {money.cents(cancellationSettlement.accountCreditCents)}
                    </div>
                  )}

                  <div>
                    <span className="text-muted-foreground">
                      Non-refundable amount retained:
                    </span>{" "}
                    {money.cents(retainedAfterCancellationCents)}
                    {showHandBackOwedNote && (
                      <span className="text-muted-foreground">
                        {" "}
                        (after{" "}
                        {money.cents(handBackOwedAfterCancellationCents)} still
                        being paid back by hand)
                      </span>
                    )}
                  </div>
                </>
              )}

              {/* ALP-1001: shown whether or not a payment was captured. */}
              {showCancellationCreditLines && restoredAppliedCreditCents > 0 && (
                <div>
                  <span className="text-muted-foreground">
                    Previously applied credit restored (per the cancellation
                    policy):
                  </span>{" "}
                  {money.cents(restoredAppliedCreditCents)}
                </div>
              )}

              {/* ALP-1010: "not returned", not "under the policy": an officer
                  can keep more, and an orphaned pre-#1547 booking had no
                  restore at all. */}
              {showCancellationCreditLines && keptAppliedCreditCents > 0 && (
                <div>
                  <span className="text-muted-foreground">
                    Previously applied credit not returned:
                  </span>{" "}
                  {money.cents(keptAppliedCreditCents)}
                </div>
              )}

              {originalPaymentCaptured && booking.payment?.changeFeeCents
                ? (
                <div>
                  <span className="text-muted-foreground">
                    Included non-refundable change fees:
                  </span>{" "}
                  {money.cents(booking.payment.changeFeeCents)}
                </div>
                  )
                : null}

              {latestRefundAppeal && (
                <div>
                  <span className="text-muted-foreground">Latest refund appeal:</span>{" "}
                  <Badge
                    variant={
                      latestRefundAppeal.status === "PENDING"
                        ? "outline"
                        : latestRefundAppeal.status === "APPROVED"
                          ? "default"
                          : "destructive"
                    }
                    className="align-middle"
                  >
                    {humanizeStatus(latestRefundAppeal.status)}
                  </Badge>
                  {latestRefundAppeal.requestedAmountCents ? (
                    <span className="ml-2 text-muted-foreground">
                      Requested {money.cents(latestRefundAppeal.requestedAmountCents)}
                    </span>
                  ) : null}
                  {latestRefundAppeal.approvedAmountCents ? (
                    <span className="ml-2 text-muted-foreground">
                      Approved {money.cents(latestRefundAppeal.approvedAmountCents)}
                    </span>
                  ) : null}
                </div>
              )}
            </div>
          </CardContent>
        </Card>
      )}
    </>
  );
}
