"use client"

import { useState, useEffect } from "react"
import { toast } from "sonner"
import { humanizeStatus } from "@/lib/status-colors"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { FieldHint, useFieldHint } from "@/components/ui/field-hint"
import { Label } from "@/components/ui/label"
import { MoneyInput } from "@/components/ui/money-input"
import { Badge } from "@/components/ui/badge"
import { bookingWrite } from "@/components/booking-control-refusals"
import { sendWrite, type RefusalAudience } from "@/hooks/refused-write"
import { useClubTime } from "@/components/club-time-provider";
import { amountFieldLabel, invalidAmountMessage } from "@/lib/amount-field-copy"
import { parseDecimalDollarsToCents } from "@/lib/money-input"
import { formatCents } from "@/lib/utils"
import { useClubFormat } from "@/components/club-format-provider"
import { ORGANISER_CARD_APPEAL_CEILING_NOTE } from "@/lib/group-organiser-paid"
import { appealCardRefundOwedMemberNote, declinedAppealRefundLine, memberAppealRefundedCents } from "@/lib/refund-request-card-refund-copy"

/** The page tells its reader to look here for an appeal, so a list that did not load must not read as none. */
const APPEALS_NOT_LOADED =
  "We could not load the refund appeals already made for this booking. Reload the page before sending a new one."

/** The appeal form's card-refund line (one form per page). */
const CARD_REFUND_NOTE_ID = "refund-appeal-card-refund-note"

interface RefundAppealButtonProps {
  bookingId: string
  /** Who reads a refusal (#5347): the member, or a Full Admin acting for them. */
  audience: RefusalAudience
  maxRefundableCents: number
  description?: string
  /** #3956: the ceiling is what the group organiser's card payment can still return. */
  organiserCardRefund?: boolean
  /** #4124: a card refund not yet made that the maximum nets; shown to the owner only (0 hides it). */
  cardRefundOwedCents?: number
}

interface RefundRequestData {
  id: string
  status: "PENDING" | "APPROVED" | "REJECTED"
  reason: string
  requestedAmountCents: number | null
  approvedAmountCents: number | null
  /** #5740: what of it was declined. Absent on a request just sent, whose answer does not carry it. */
  declinedAmountCents?: number
  adminNotes: string | null
  createdAt: string
  reviewedAt: string | null
}

/**
 * When the member raised the refund appeal.
 *
 * A real INSTANT, projected through the club's PERSISTED timezone (CT-4, #2870;
 * INV-CONFIG-002) rather than the container's `TZ`. `instantDate` keeps the
 * medium "16 Apr 2026" shape this line has always shown; only the zone's
 * AUTHORITY moved. The zone reaches this browser as data through
 * `ClubTimeProvider` - never from the viewer's own clock.
 */
function useAppealStampFormatter() {
  const clubTime = useClubTime();
  return (value: string) => clubTime.instantDate(new Date(value));
}

export function RefundAppealButton({
  bookingId,
  audience,
  maxRefundableCents,
  organiserCardRefund = false,
  cardRefundOwedCents = 0,
  description = "If you believe you are entitled to a larger refund, you can submit an appeal for review.",
}: RefundAppealButtonProps) {
  const format = useClubFormat()
  const formatAppealStamp = useAppealStampFormatter()
  const [showForm, setShowForm] = useState(false)
  const [reason, setReason] = useState("")
  const [requestedAmount, setRequestedAmount] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState("")
  const [existingRequests, setExistingRequests] = useState<RefundRequestData[]>([])
  const [loading, setLoading] = useState(true)
  /*
    #2264: the amount box carried a "0.00" placeholder — grey text inside the
    control that reads as an amount already requested, and that vanishes on the
    first keystroke. The format example now lives in the SAME paragraph that
    already stated the maximum, rather than as a second line saying much the
    same thing, and that paragraph is wired to the input with aria-describedby
    so it is announced on focus instead of being invisible to a screen reader.
  */
  // #4124: the card refund line, when shown, also describes the amount box.
  const amountHint = useFieldHint(cardRefundOwedCents > 0 ? CARD_REFUND_NOTE_ID : undefined)

  useEffect(() => {
    fetch(`/api/bookings/${bookingId}/refund-request`)
      .then((res) => res.json())
      .then((data) => {
        // A refusal is an object, and only a list is the server's own answer.
        if (Array.isArray(data)) setExistingRequests(data)
        else setError(APPEALS_NOT_LOADED)
      })
      .catch(() => setError(APPEALS_NOT_LOADED))
      .finally(() => setLoading(false))
  }, [bookingId])

  const hasPending = existingRequests.some((r) => r.status === "PENDING")

  async function handleSubmit() {
    setError("")
    const body: Record<string, unknown> = { reason }
    if (requestedAmount.trim()) {
      /*
        #2685: an amount this parser refuses is now REFUSED. It used to become
        `NaN`, and `JSON.stringify` writes `NaN` as `null` — so a mistyped
        amount was silently dropped from the request and the appeal was filed
        as though no amount had been asked for at all.
      */
      const cents = parseDecimalDollarsToCents(requestedAmount)
      if (cents === null) {
        setError(invalidAmountMessage(format, { exampleCents: 4_500 }))
        return
      }
      /*
        The box is `type="text"` now (#2685), so the browser no longer refuses
        an over-cap amount on its own — a `max` attribute only constrains a
        number input. That constraint was worth keeping, so it is stated here
        instead, where it can also say what the cap actually is.
      */
      if (cents > maxRefundableCents) {
        setError(
          `That is more than can be refunded on this booking. The most you can ask for is ${formatCents(maxRefundableCents, format)}.`,
        )
        return
      }
      body.requestedAmountCents = cents
    }

    setSubmitting(true)
    const reply = await sendWrite(
      () =>
        fetch(`/api/bookings/${bookingId}/refund-request`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      bookingWrite(audience, "refundAppeal"),
    )
    setSubmitting(false)
    if (!reply.ok) {
      setError(reply.message)
      return
    }
    setExistingRequests((prev) => [reply.body as unknown as RefundRequestData, ...prev])
    toast.success("Your refund appeal has been submitted. We'll review it and get back to you.")
    setShowForm(false)
    setReason("")
    setRequestedAmount("")
  }

  if (loading) return null

  return (
    <Card>
      <CardHeader>
        <CardTitle headingLevel={2}>Refund Appeal</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {existingRequests.length > 0 && (
          <div className="space-y-2">
            {existingRequests.map((req) => (
              <div key={req.id} className="bg-card rounded-md p-3 text-sm space-y-1">
                <div className="flex items-center justify-between">
                  <Badge
                    variant={
                      req.status === "PENDING"
                        ? "outline"
                        : req.status === "APPROVED"
                        ? "default"
                        : "destructive"
                    }
                  >
                    {humanizeStatus(req.status)}
                  </Badge>
                  <span className="text-xs text-muted-foreground">
                    {formatAppealStamp(req.createdAt)}
                  </span>
                </div>
                <p className="text-muted-foreground">{req.reason}</p>
                {req.approvedAmountCents != null && req.approvedAmountCents > 0 && (
                  <p>
                    Refunded:{" "}
                    <strong>
                      {formatCents(memberAppealRefundedCents(req.approvedAmountCents, req.declinedAmountCents), format)}
                    </strong>
                  </p>
                )}
                {req.declinedAmountCents ? (
                  <p className="text-muted-foreground">
                    {declinedAppealRefundLine(req.declinedAmountCents, (cents) => formatCents(cents, format))}
                  </p>
                ) : null}
                {req.adminNotes && (
                  <p className="text-muted-foreground italic">{req.adminNotes}</p>
                )}
              </div>
            ))}
          </div>
        )}

        {error && (
          // `role="alert"` (#2685 review): this banner carries the refusal for a
          // refund amount a member typed, and without it a screen-reader user
          // pressing Submit heard nothing at all — the message was drawn and
          // never announced.
          <div
            role="alert"
            className="bg-destructive/10 text-destructive px-3 py-2 rounded-md text-sm"
          >
            {error}
          </div>
        )}

        {!showForm && !hasPending && maxRefundableCents > 0 && (
          <div>
            <p className="text-sm text-muted-foreground mb-3">
              {description}
            </p>
            <Button variant="outline" onClick={() => setShowForm(true)}>
              Request Refund Appeal
            </Button>
          </div>
        )}

        {hasPending && (
          <p className="text-sm text-muted-foreground">
            Your refund appeal is pending review. We&apos;ll notify you once it&apos;s been processed.
          </p>
        )}

        {showForm && (
          <div className="space-y-3 border-t pt-4">
            <div className="space-y-2">
              <Label htmlFor="reason">Reason for appeal</Label>
              <textarea
                id="reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm min-h-[100px]"
                placeholder="Please explain why you believe you deserve an additional refund..."
                maxLength={2000}
              />
              <p className="text-xs text-muted-foreground">{reason.length}/2000</p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="amount">{amountFieldLabel("Requested amount", format, "optional")}</Label>
              <MoneyInput
                id="amount"
                value={requestedAmount}
                onValueChange={setRequestedAmount}
                className="w-32"
                {...amountHint.fieldProps}
              />
              <FieldHint {...amountHint.hintProps}>
                Example: 0.00 — maximum {formatCents(maxRefundableCents, format)}
              </FieldHint>
              {organiserCardRefund && (
                <p className="text-xs text-muted-foreground">{ORGANISER_CARD_APPEAL_CEILING_NOTE}</p>
              )}
              {cardRefundOwedCents > 0 && (
                <p id={CARD_REFUND_NOTE_ID} className="text-xs text-muted-foreground">
                  {appealCardRefundOwedMemberNote(formatCents(cardRefundOwedCents, format), false)}
                </p>
              )}
            </div>

            <div className="flex gap-2">
              <Button
                onClick={handleSubmit}
                disabled={submitting || reason.length < 10}
              >
                {submitting ? "Submitting..." : "Submit Appeal"}
              </Button>
              <Button variant="outline" onClick={() => setShowForm(false)}>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
