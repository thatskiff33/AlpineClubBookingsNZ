/**
 * The right-hand cell of a refund appeal card's header: the Diagnostics
 * stethoscope beside the appeal's status badge (ALP-947). Kept beside the page
 * so the page shell stays under its size ceiling.
 */
import { DiagnosticsRecordButton } from "@/components/help-widget/diagnostics-record-button"
import { Badge } from "@/components/ui/badge"
import type { ClubFormat } from "@/lib/club-format"
import { formatStayDateOrNull } from "@/lib/club-time"
import { isHeldRefundRequestId } from "@/lib/held-refund-request"

export type RefundAppealStatus = "PENDING" | "APPROVED" | "REJECTED"

/** The slice of an appeal the header cell reads. */
export interface RefundAppealHeaderInput {
  id: string
  status: RefundAppealStatus
  member: { firstName: string; lastName: string }
  booking: { id: string; checkIn: string }
}

/**
 * What the row's stethoscope tells Diagnostics the question is about.
 * `req.member` is the APPELLANT, not necessarily the booking's owner, so the
 * subject says who appealed rather than whose booking it is, and the check-in is
 * the club-formatted date the card shows beside it, never the raw ISO string.
 */
export function refundAppealSubject(
  req: Pick<RefundAppealHeaderInput, "id" | "member" | "booking">,
  format: ClubFormat,
): string {
  const checkIn = formatStayDateOrNull(req.booking.checkIn, format)
  // ALP-1230: the app put this refund on hold; the member appealed nothing.
  return `${isHeldRefundRequestId(req.id) ? "the booking with a refund on hold for" : "the booking appealed by"} ${req.member.firstName} ${req.member.lastName}${
    checkIn === null ? "" : `, checking in ${checkIn}`
  }`
}

export function RefundAppealHeaderActions({
  req,
  format,
}: {
  req: RefundAppealHeaderInput
  format: ClubFormat
}) {
  return (
    <div className="flex items-center gap-2">
      {/* The appeal's booking, beside the status the officer is asking about
          ("why can't I refund this?"). A refund appeal names a booking, so the
          kind is the booking. Renders nothing unless the widget says Diagnostics
          is available to this admin. */}
      <DiagnosticsRecordButton
        recordId={req.booking.id}
        subject={refundAppealSubject(req, format)}
      />
      <Badge
        variant={
          req.status === "PENDING"
            ? "outline"
            : req.status === "APPROVED"
              ? "default"
              : "destructive"
        }
      >
        {req.status}
      </Badge>
    </div>
  )
}
