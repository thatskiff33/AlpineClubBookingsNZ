import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import type { BoundClubFormat } from "@/lib/club-format-bound";
import { heldRefundSentence } from "@/lib/booking-modified-email-copy";
import { refundMethodWording } from "@/lib/payment-status-display";
import { memberAppealLines } from "@/lib/refund-request-card-refund-copy";
import { humanizeStatus, paymentStatusClass } from "@/lib/status-colors";
import type { BookingDetailHistory } from "../_lib/booking-detail-history";
import type { BookingDetailRecord } from "../_lib/load-booking-detail";
import type { BookingDetailPayment } from "../_lib/booking-detail-payment";

/**
 * WHAT CANCELLATION RETURNED (#2958): the cancellation outcome card — display
 * status, what was refunded, what became account credit,
 * what was retained, restored credit, change fees and the latest refund appeal.
 * Figures come from the payment projection; nothing is recomputed here. Moved
 * verbatim from `page.tsx`.
 *
 * #3991: for a viewer `canSeeOwnerCredit` excludes (a linked guest) the
 * projection hides the two account-credit lines (`showCancellationCreditLines`)
 * and the hand-back note, and gives a neutral badge; what was paid, refunded
 * and retained stays, which still lets the credit be worked out. ALP-1192: what
 * the latest appeal has refunded, still owes or has no refund recorded for is
 * hidden from a linked guest by the same gate; what of it was closed unpaid or
 * declined is shown to everyone.
 *
 * ALP-1001: the restored-credit line does not wait on a captured payment. A
 * booking paid wholly by account credit took no payment, and its cancellation
 * still gives the credit back.
 *
 * ALP-1010: nor does the line for the applied credit it did not return. That
 * line is account credit only; the refund remainder line is the payment's own
 * refund, less cancellation credit, so no cent is on both.
 *
 * ALP-1016: that remainder line says "Returned to original payment method"
 * only for a card payment; any other reads "Refund or credit", because it may
 * be a bank or cash hand-back, an edit's account credit or a Xero credit note
 * (`refundMethodWording`).
 */
export function BookingCancellationOutcome({
  booking,
  money,
  payment,
  history,
}: {
  /** ALP-1239: these two fields only. The whole booking carries each appeal's reason and note, and a linked guest reads this card. */
  booking: Pick<BookingDetailRecord, "status" | "payment">;
  money: BoundClubFormat;
  payment: BookingDetailPayment;
  /** ALP-1192: what has become of the latest appeal (`loadBookingDetailHistory`). */
  history: Pick<BookingDetailHistory, "latestAppealOutcome">;
}) {
  const {
    paymentDisplay,
    noPaymentRowDetail,
    originalPaymentCaptured,
    cancellationSettlement,
    restoredAppliedCreditCents,
    keptAppliedCreditCents,
    retainedAfterCancellationCents,
    refundOnHoldCents,
    refundOnHoldTo,
    handBackOwedAfterCancellationCents,
    showHandBackOwedNote,
    showCancellationCreditLines,
    latestRefundAppeal,
  } = payment;
  const appealLines = memberAppealLines(history.latestAppealOutcome ?? {}, money.cents);
  // #3991: money still being handed back, or with no refund recorded, is the owner's, so it is hidden from a linked guest.
  const appealOutcomeLines = [...(showCancellationCreditLines ? appealLines.stillToPay : []), ...appealLines.notRefunded];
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

            {/* ALP-1230: said to the owner, or to an officer about them; a linked guest reads the amount alone, below. */}
            {refundOnHoldCents > 0 && showCancellationCreditLines && (
              <p className="text-sm text-info-11">{heldRefundSentence(money.cents(refundOnHoldCents), refundOnHoldTo)}</p>
            )}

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
                    {/* ALP-1016: names the original method only for a card payment. */}
                    <span className="text-muted-foreground">
                      {refundMethodWording(booking.payment?.source ?? null).cancellationLine}:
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

                  {refundOnHoldCents > 0 && (
                    <div>
                      <span className="text-muted-foreground">On hold while the club checks:</span>{" "}
                      {money.cents(refundOnHoldCents)}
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
                  {latestRefundAppeal.approvedAmountCents && showCancellationCreditLines && history.latestAppealOutcome ? (
                    <span className="ml-2 text-muted-foreground">
                      Refunded {money.cents(history.latestAppealOutcome.refundedAmountCents)}
                    </span>
                  ) : null}
                  {latestRefundAppeal.approvedAmountCents
                    ? appealOutcomeLines.map((line) => (
                        <p key={line} className="mt-1 text-muted-foreground">{line}</p>
                      ))
                    : null}
                </div>
              )}
            </div>
          </CardContent>
        </Card>
      )}
    </>
  );
}
