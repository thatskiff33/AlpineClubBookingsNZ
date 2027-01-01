/**
 * A refund the app put on hold (ALP-1230, `INV-PAY-196`): the credit notes it
 * cannot place, what to check, and the two answers. It is not the member's
 * appeal, so it never uses that word. The page's own dialog confirms the answer
 * and sends it. Beside the page so the page shell stays under its size ceiling.
 */
import type { ReactNode } from "react"
import Link from "next/link"
import { useClubTime } from "@/components/club-time-provider"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { RefundsOnRecord } from "@/components/admin/refunds-on-record"
import { heldRefundNotePhrase, heldRefundNotesSentence } from "@/lib/bank-refund-held-note"
import type { ClubFormat } from "@/lib/club-format"
import { formatStayDateOrNull } from "@/lib/club-time"
import { HELD_REFUND_CLOSED_DETAIL, HELD_REFUND_PAID_DETAIL, HELD_REFUND_SECOND_LABEL, HELD_REFUND_TITLE, HELD_REFUND_WAITS_FOR_STRIPE, heldRefundPayableCents, heldRefundSameLabel } from "@/lib/held-refund-request"
import { type RefundOnRecord, SECOND_REFUND_QUESTION } from "@/lib/refunds-on-record-words"
import { formatCents } from "@/lib/utils"
import { RefundAppealHeaderActions, type RefundAppealHeaderInput } from "./_appeal-header-actions"

/** The list route's `heldRefund` on a held request. */
export interface HeldRefundQuestion {
  refundRaisedAt: string | null
  notes: Array<{ creditNoteId: string; creditNoteNumber: string | null; cents: number; recordedAt: string | null; stillInXero: boolean }>
  /** Every refund the app has on record, which the officer compares with the bank. */
  onRecord: RefundOnRecord[]
}

export interface HeldRefundCardRequest extends RefundAppealHeaderInput {
  id: string
  requestedAmountCents: number | null
  approvedAmountCents: number | null
  adminNotes: string | null
  heldRefund?: HeldRefundQuestion | null
  /** A Stripe refund nobody has answered for decides how much is left. */
  stripeRefundToAnswer?: boolean
  booking: RefundAppealHeaderInput["booking"] & { checkOut: string; status: string; appealCeilingCents: number }
}

export function HeldRefundCard({ req, format, answerButton }: {
  req: HeldRefundCardRequest
  format: ClubFormat
  /** The page's own button for one answer, beside the view-only banner that explains a disabled one. */
  answerButton: (status: "APPROVED" | "REJECTED", label: string, variant: "default" | "outline") => ReactNode
}) {
  const clubTime = useClubTime()
  const day = (value: string | null | undefined) => (value ? clubTime.instantDate(new Date(value)) : null)
  const amount = formatCents(req.requestedAmountCents ?? 0, format)
  const payableCents = heldRefundPayableCents(req.requestedAmountCents ?? 0, req.booking.appealCeilingCents)
  const payable = formatCents(payableCents, format)
  const short = payableCents < (req.requestedAmountCents ?? 0)
  const canPay = payableCents > 0 && !(short && req.stripeRefundToAnswer)
  const wordsOf = (note: HeldRefundQuestion["notes"][number]) => ({ number: note.creditNoteNumber, amount: formatCents(note.cents, format), recordedOn: day(note.recordedAt) })
  const notes = req.heldRefund?.notes ?? []
  const gone = notes.filter((note) => !note.stillInXero)
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <CardTitle headingLevel={3} className="text-lg">
            {req.member.firstName} {req.member.lastName}: {HELD_REFUND_TITLE.toLowerCase()}
          </CardTitle>
          <RefundAppealHeaderActions req={req} format={format} />
        </div>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <div><span className="text-muted-foreground">On hold:</span> <strong>{amount}</strong></div>
          <div><span className="text-muted-foreground">Check-in:</span> {formatStayDateOrNull(req.booking.checkIn, format) ?? "—"}</div>
          <div><span className="text-muted-foreground">Check-out:</span> {formatStayDateOrNull(req.booking.checkOut, format) ?? "—"}</div>
          <div><Link href={`/bookings/${req.booking.id}`} className="text-info-11 hover:underline">Open booking</Link></div>
        </div>
        {notes.length > 0 && (
          <p className="rounded-md bg-muted p-3">
            {heldRefundNotesSentence({ notes: notes.map(wordsOf), refundRaisedOn: day(req.heldRefund?.refundRaisedAt) })}
          </p>
        )}
        {req.status === "PENDING" && gone.length > 0 && (
          <p className="text-warning-11">
            No longer in Xero: {gone.map((note) => heldRefundNotePhrase(wordsOf(note))).join("; ")}. A voided note records no refund, so check whether this money is still owed.
          </p>
        )}
        {req.status === "PENDING" ? (
          <>
            <RefundsOnRecord refunds={req.heldRefund?.onRecord ?? []} format={format} />
            {short && (
              <p role="alert" className="text-warning-11">
                {payableCents > 0 ? `Only ${payable} of the ${amount} on hold can be refunded now` : `None of the ${amount} on hold can be refunded now`}: another refund on this booking has changed since it was held.{" "}
                {req.stripeRefundToAnswer ? HELD_REFUND_WAITS_FOR_STRIPE : "Check the refunds on the booking before you answer."}
              </p>
            )}
            <ul className="list-disc space-y-1 pl-5">
              {canPay && <li>No: choose {heldRefundSameLabel(payable)}. It goes on the refund list to pay.</li>}
              <li>Yes: choose {HELD_REFUND_SECOND_LABEL}.</li>
            </ul>
            <div className="flex flex-wrap gap-2 pt-2">
              {canPay && answerButton("APPROVED", heldRefundSameLabel(payable), "default")}
              {answerButton("REJECTED", HELD_REFUND_SECOND_LABEL, "outline")}
            </div>
          </>
        ) : (
          <p className="border-t pt-3">{req.status === "APPROVED" ? HELD_REFUND_PAID_DETAIL : HELD_REFUND_CLOSED_DETAIL}{req.adminNotes ? ` ${req.adminNotes}` : ""}</p>
        )}
      </CardContent>
    </Card>
  )
}

/** The confirmation's words for each answer: neither can be undone in the app. */
export function heldRefundConfirmation(status: "APPROVED" | "REJECTED", amount: string): { title: string; description: string; withEmail: string; withoutEmail: string } {
  return status === "APPROVED"
    ? { title: `Pay ${amount}?`, description: `${SECOND_REFUND_QUESTION} You are answering no, so ${amount} is still owed. It goes on the refund list for the club to pay by bank transfer. You can't undo this in the app: dismissing the refund later still leaves the credit note answered as the same refund.`, withEmail: "Pay and email member", withoutEmail: "Pay without emailing" }
    : { title: "Close this as a second refund?", description: `${SECOND_REFUND_QUESTION} You are answering yes, so nothing is paid, and the credit note is counted as a refund the member already has. You can't undo this in the app.`, withEmail: "Close and email member", withoutEmail: "Close without emailing" }
}
