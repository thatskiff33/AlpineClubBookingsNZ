"use client"

import { useState, useEffect, useRef } from "react"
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
import { heldRefundSentence } from "@/lib/booking-modified-email-copy"
import { HELD_REFUND_CLOSED_TITLE, HELD_REFUND_TITLE, heldRefundApproved, isHeldRefundRequestId } from "@/lib/held-refund-request"
import { ORGANISER_CARD_APPEAL_CEILING_NOTE } from "@/lib/group-organiser-paid"
import {
  appealCardRefundOwedMemberNote,
  memberAppealLines,
  type MemberAppealOutcome,
} from "@/lib/refund-request-card-refund-copy"

/** The page tells its reader to look here for an appeal, so a list that did not load must not read as none. */
const APPEALS_NOT_LOADED = "We could not load the refund appeals already made for this booking."

/** ALP-1230: how the list words a refund the app held. */
const heldBadge = (status: "PENDING" | "APPROVED" | "REJECTED", approvedCents: number | null) =>
  status === "APPROVED" ? heldRefundApproved(approvedCents).title : status === "PENDING" ? HELD_REFUND_TITLE : HELD_REFUND_CLOSED_TITLE

/** The appeal form's card-refund line (one form per page). */
const CARD_REFUND_NOTE_ID = "refund-appeal-card-refund-note"

interface RefundAppealButtonProps {
  bookingId: string
  /** Who reads a refusal (#5347): the member, or a Full Admin acting for them. */
  audience: RefusalAudience
  /** The most a new appeal may ask for. ALP-1201: at zero no new appeal is offered, and the appeals already made still show. */
  maxRefundableCents: number
  description?: string
  /** #3956: the ceiling is what the group organiser's card payment can still return. */
  organiserCardRefund?: boolean
  /** #4124: a card refund not yet made that the maximum nets; shown to the owner only (0 hides it). */
  cardRefundOwedCents?: number
  /** ALP-1201: the appeals as the page last read them. The list is read again when they are, and one waiting is known here if that fails. */
  pageAppeals?: readonly { status: string }[]
}

/** The outcome figures are absent on a request just sent, whose answer does not carry them. */
interface RefundRequestData extends Partial<MemberAppealOutcome> {
  id: string
  status: "PENDING" | "APPROVED" | "REJECTED"
  reason: string
  requestedAmountCents: number | null
  approvedAmountCents: number | null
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

/**
 * The appeals already made on a cancelled booking, and the form for a new one.
 * ALP-1201: the list does not wait on the form, so a member can still read what
 * became of each appeal once nothing more can be refunded.
 */
export function RefundAppealButton({
  bookingId,
  audience,
  maxRefundableCents,
  organiserCardRefund = false,
  cardRefundOwedCents = 0,
  pageAppeals,
  description = "If you believe you are entitled to a larger refund, you can submit an appeal for review.",
}: RefundAppealButtonProps) {
  const format = useClubFormat()
  const formatAppealStamp = useAppealStampFormatter()
  const [showForm, setShowForm] = useState(false)
  const [reason, setReason] = useState("")
  const [requestedAmount, setRequestedAmount] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState("")
  const [listFailed, setListFailed] = useState(false)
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

  // ALP-1201: read again when the page refreshes in place, or an appeal since decided stays "pending" beside a page that
  // says otherwise. What was read stays up until the answer comes; an answer overtaken by a later read is dropped.
  const dropReadUnderWay = useRef(() => {})
  useEffect(() => {
    let overtaken = false
    const drop = () => {
      overtaken = true
    }
    dropReadUnderWay.current = drop
    const show = (requests: RefundRequestData[] | null) => {
      if (overtaken) return
      setExistingRequests(requests ?? [])
      setListFailed(requests === null)
      setLoading(false)
    }
    fetch(`/api/bookings/${bookingId}/refund-request`)
      .then((res) => res.json())
      // A refusal is an object, and only a list is the server's own answer.
      .then((data) => show(Array.isArray(data) ? data : null))
      .catch(() => show(null))
    return drop
  }, [bookingId, maxRefundableCents, cardRefundOwedCents, pageAppeals])

  // The page takes the control away when nothing is left to refund and no appeal was made, even while one is being sent.
  const onPage = useRef(true)
  useEffect(() => {
    onPage.current = true
    return () => {
      onPage.current = false
    }
  }, [])

  const isPending = (request: { status: string }) => request.status === "PENDING"
  const hasPending = existingRequests.some(isPending) || (listFailed && Boolean(pageAppeals?.some(isPending)))
  // ALP-1230 (`INV-PAY-196`): the app's own request, which the member never made, waits on the club.
  const heldPending = existingRequests.find((request) => isPending(request) && isHeldRefundRequestId(request.id))
  const canAppeal = maxRefundableCents > 0
  // The maximum can reach zero while the form is open: the form and its error close, and stay closed if it rises again.
  // Only as it changes, so the answer to an appeal sent just before is still shown.
  const [couldAppeal, setCouldAppeal] = useState(canAppeal)
  if (couldAppeal !== canAppeal) {
    setCouldAppeal(canAppeal)
    setShowForm(false)
    setError("")
  }
  // The form also closes by itself, and takes the focus with it: a keyboard or screen-reader user is put on the heading,
  // not back at the top of the page. Never taken from somewhere else they have gone.
  const formOpen = showForm && !hasPending
  const heading = useRef<HTMLDivElement>(null)
  const focusWasInForm = useRef(false)
  useEffect(() => {
    if (formOpen) return
    if (focusWasInForm.current && document.activeElement === document.body) heading.current?.focus()
    focusWasInForm.current = false
  }, [formOpen])
  const listNotLoaded = `${APPEALS_NOT_LOADED} ${canAppeal && !hasPending ? "Reload the page before sending a new one." : "Reload the page to see them."}`
  const cardRefundNote = appealCardRefundOwedMemberNote(cardRefundOwedCents, existingRequests, !canAppeal, (cents) => formatCents(cents, format))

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
      if (onPage.current) setError(reply.message)
      else toast.error(reply.message)
      return
    }
    const sent = reply.body as unknown as RefundRequestData
    // A refresh during the send can have read it already, or have a read under way from before it was saved.
    dropReadUnderWay.current()
    setExistingRequests((prev) => [sent, ...prev.filter((request) => request.id !== sent.id)])
    toast.success("Your refund appeal has been submitted. We'll review it and get back to you.")
    setShowForm(false)
    setReason("")
    setRequestedAmount("")
  }

  if (loading) return null
  const onlyHeld = existingRequests.length > 0 && existingRequests.every((request) => isHeldRefundRequestId(request.id))

  return (
    <Card>
      <CardHeader>
        <CardTitle ref={heading} tabIndex={-1} headingLevel={2}>{onlyHeld ? "Refund" : "Refund Appeal"}</CardTitle>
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
                    {isHeldRefundRequestId(req.id) ? heldBadge(req.status, req.approvedAmountCents) : humanizeStatus(req.status)}
                  </Badge>
                  <span className="text-xs text-muted-foreground">
                    {formatAppealStamp(req.createdAt)}
                  </span>
                </div>
                <p className="text-muted-foreground">{req.reason}</p>
                {/* ALP-1192: what has gone back, never what was approved. */}
                {req.approvedAmountCents != null && req.approvedAmountCents > 0 && req.refundedAmountCents !== undefined && (
                  <p>
                    Refunded:{" "}
                    <strong>{formatCents(req.refundedAmountCents, format)}</strong>
                  </p>
                )}
                {Object.values(memberAppealLines(req, (cents) => formatCents(cents, format))).flat().map((line) => (
                  <p key={line} className="text-muted-foreground">{line}</p>
                ))}
                {req.adminNotes && (
                  <p className="text-muted-foreground italic">{req.adminNotes}</p>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Both are said: a refusal must not take away that the list was never read. */}
        {[listFailed && listNotLoaded, error].filter(Boolean).map((message) => (
          // `role="alert"` (#2685 review): this banner carries the refusal for a
          // refund amount a member typed, and without it a screen-reader user
          // pressing Submit heard nothing at all — the message was drawn and
          // never announced.
          <div
            key={String(message)}
            role="alert"
            className="bg-destructive/10 text-destructive px-3 py-2 rounded-md text-sm"
          >
            {message}
          </div>
        ))}

        {!showForm && !hasPending && canAppeal && (
          <div>
            <p className="text-sm text-muted-foreground mb-3">
              {description}
            </p>
            <Button variant="outline" onClick={() => setShowForm(true)}>
              Request Refund Appeal
            </Button>
          </div>
        )}

        {/* #4124: why no appeal is offered. A list that did not load names no refund, so the note gives the whole figure. */}
        {!canAppeal && !hasPending && cardRefundOwedCents > 0 && (
          <p className="text-sm text-muted-foreground">{cardRefundNote}</p>
        )}

        {heldPending && (
          <p className="text-sm text-muted-foreground">{heldRefundSentence(formatCents(heldPending.requestedAmountCents ?? 0, format), audience === "admin" ? "the member" : "you")}</p>
        )}
        {hasPending && !heldPending && (
          <p className="text-sm text-muted-foreground">
            Your refund appeal is pending review. We&apos;ll notify you once it&apos;s been processed.
          </p>
        )}

        {formOpen && (
          <div
            className="space-y-3 border-t pt-4"
            onFocus={() => (focusWasInForm.current = true)}
            onBlur={() => (focusWasInForm.current = false)}
          >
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
                <p id={CARD_REFUND_NOTE_ID} className="text-xs text-muted-foreground">{cardRefundNote}</p>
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
