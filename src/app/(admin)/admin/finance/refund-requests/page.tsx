"use client"

import { OwnMoneyGrantConfirmationRecord, OwnMoneyGrantDocuments } from "@/components/admin/own-money-grant-documents"
import { OWN_MONEY_CREDIT_WITHDRAWN_DESCRIPTION, ownMoneyConfirmationForNotice, type OwnMoneyDocumentNotice, type OwnMoneyGrantConfirmation } from "@/lib/admin-credit-grant-account"
import { fetchWithRecentAuth } from "@/components/confirm-its-you"

import Link from "next/link"
import { useCallback, useEffect, useState } from "react"
import { useSession } from "next-auth/react"
import { useSearchParams } from "next/navigation"
import { useAdminListUrlSync } from "@/hooks/use-admin-list-url-sync"
import { AdjustmentRequestAmount, OverlapMarkDetails, OverlapMarkWithdrawnNote, type OverlapMarkDetailFields } from "@/components/admin/overlap-mark-details"
import {
  adjustmentApprovalBlock,
  adjustmentSourceLabel,
  OWN_MONEY_RECEIPT_STATUS_LABEL,
  type OwnMoneyReceiptAccount,
  type OwnMoneyReceiptStatus,
} from "@/lib/admin-credit-grant-account"
import { Badge } from "@/components/ui/badge"
import { RefundAppealHeaderActions } from "./_appeal-header-actions"
import { HeldRefundCard, heldRefundConfirmation, type HeldRefundQuestion } from "./_held-refund-card"
import { HELD_REFUND_SAME_NOTHING_LABEL, HELD_REFUND_SECOND_LABEL, heldRefundPayableCents, isHeldRefundRequestId } from "@/lib/held-refund-request"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { FocusedActionError } from "@/components/focused-action-error"
import { useActionFailure } from "@/hooks/use-action-failure"
import { saveErrorMessage, saveRefusalFromBody } from "@/hooks/use-section-edit-state"
import { DatasetResetButton } from "@/components/admin/dataset-reset-button"
import { OpeningCreditBatchesCard } from "@/components/admin/opening-credit-batches-card"
import { AdminLoadError } from "@/components/admin/admin-load-error"
import { Pagination } from "@/components/admin/admin-pagination"
import { useAdminQueuePage } from "@/components/admin/use-admin-queue-page"
import { parseAdminListPageParam, setAdminListPageParam } from "@/lib/admin-list-page"
import {
  AdminViewOnlySectionBanner,
  ViewOnlyActionButton,
} from "@/components/admin/view-only-action"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { NotifyChoiceDialog } from "@/components/admin/notify-choice-dialog"
import { Label } from "@/components/ui/label"
import {
  ADMIN_VIEW_ONLY_ACTION_REASON,
  useAdminAreaEditAccess,
} from "@/hooks/use-admin-area-edit-access"
import { BookingNoEmailsNotice } from "@/components/booking-no-emails-notice"
import { getCancellationSettlementBreakdown, refundMethodWording, type CancellationCreditEntry } from "@/lib/payment-status-display"
import type { PaymentSource } from "@prisma/client"
import { buildHrefWithReturnTo } from "@/lib/internal-return-path"
import { adminHref, getAdminPage } from "@/lib/admin-hubs"
import { amountFieldLabel } from "@/lib/amount-field-copy"
import { useClubTime } from "@/components/club-time-provider"
import { parseInstant, type BoundClubTime, formatStayDateOrNull } from "@/lib/club-time"
import { MoneyInput } from "@/components/ui/money-input"
import { parseDecimalDollarsToCents } from "@/lib/money-input"
import { formatCents, formatCentsPlain } from "@/lib/utils"
import {
  appealCardRefundOwedOfficerNote,
  refundAppealApprovedNotice,
  refundAppealOutstandingLines,
  approvedAppealRefundedCents,
  type ApprovedAppealOutcome,
} from "@/lib/refund-request-card-refund-copy"
import { useClubFormat } from "@/components/club-format-provider"
import {
  ORGANISER_CARD_APPEAL_CEILING_NOTE,
  ORGANISER_CARD_APPEAL_PENDING_ADMIN_NOTE,
} from "@/lib/group-organiser-paid"
import { notifyAdminQueueChanged } from "@/lib/admin-queue-events"

/** Where this page is served under the switch: its own address, as officers see it. */
const REFUND_REQUESTS_HREF = adminHref("refund-requests")
// What a refused review says (#5347): both writes need Finance edit access, so a bare 403 is the shared save reason.
const REVIEW_FALLBACK = "Failed to process"
const CREDIT_REVIEW_FALLBACK = "Failed to review credit adjustment"

type ReviewFilter = "PENDING" | "APPROVED" | "REJECTED" | "ALL"
const reviewFilters = new Set<ReviewFilter>(["PENDING", "APPROVED", "REJECTED", "ALL"])

function isReviewFilter(value: string | null): value is ReviewFilter {
  return reviewFilters.has(value as ReviewFilter)
}

// #4117: what an approved appeal has still to give back (`readApprovedAppealOutcomes`).
interface RefundRequestData extends Partial<ApprovedAppealOutcome> {
  id: string
  bookingId: string
  memberId: string
  reason: string
  requestedAmountCents: number | null
  status: "PENDING" | "APPROVED" | "REJECTED"
  adminNotes: string | null
  approvedAmountCents: number | null
  reviewedAt: string | null
  createdAt: string
  stripeRefundToAnswer?: boolean
  heldRefund?: HeldRefundQuestion | null // ALP-1230: the app's own request, and the credit notes it asks about
  booking: {
    id: string
    checkIn: string
    checkOut: string
    finalPriceCents: number
    status: string
    // #2259: the per-booking "No emails" switch. A refund outcome email
    // (`refund-request-approved` / `refund-request-declined`) is booking-scoped,
    // so the mailer withholds it while the switch is on — the notify prompt
    // stops offering the choice.
    noEmails: boolean
    creditsFromCancellation: Array<CancellationCreditEntry & { description: string | null }>
    payment: {
      source: PaymentSource
      status: string
      amountCents: number
      refundedAmountCents: number
      stripePaymentIntentId: string | null
    } | null
    appealCeilingCents: number // #4124: the list route's `refundAppealCeilingParts`, card debts netted
    appealCardRefundOwedCents: number // ...and the card refund still owed it netted (0: none, or not why)
    // #3956 (`INV-PAY-123`): on a pending appeal for a booking the group
    // organiser paid for by card, the server's `organiserCardAppealCap` - the
    // most the organiser's combined payment can still return. Null otherwise.
    organiserCardMaxRefundableCents?: number | null
    // ...and whether that zero is only a wait: the group cancellation's own
    // refund to the organiser's card is not made yet.
    organiserCardCombinedRefundPending?: boolean
  }
  member: {
    id: string
    firstName: string
    lastName: string
    email: string
  }
}

/**
 * The figure the approve route caps an appeal at: the organiser-card cap the
 * server read for a booking the group organiser paid for by card (#3956), and
 * otherwise `refundAppealCeilingParts` (#3827).
 */
function appealCeiling(req: RefundRequestData): number {
  return req.booking.organiserCardMaxRefundableCents ?? req.booking.appealCeilingCents
}

interface AdminActor {
  id: string
  firstName: string
  lastName: string
}

interface CreditApprovalRequestData extends OverlapMarkDetailFields {
  ownMoneyDocumentNotice?: OwnMoneyDocumentNotice | null
  id: string
  memberId: string
  amountCents: number
  description: string
  grantAccount: "MEMBER_OWN_MONEY" | "GOODWILL" | null
  /** #5204: set when the request converts a Xero overpayment or prepayment. */
  xeroCashCredit?: { kind: "OVERPAYMENT" | "PREPAYMENT" } | null
  /** #5527: where a member's own money arrived, for a credit recorded as a Xero receipt. */
  ownMoneyReceiptAccount?: OwnMoneyReceiptAccount | null
  /** #5527: the approver's stored different-money confirmation, shown on a decided request. */
  ownMoneyGrantConfirmation?: unknown
  /** #5527: finance withdrew the approved receipt credit (the money never arrived). */
  receiptWithdrawn?: boolean
  status: "PENDING" | "APPROVED" | "REJECTED"
  createdAt: string
  reviewedAt: string | null
  member: {
    id: string
    firstName: string
    lastName: string
    email: string
  }
  requestedBy: AdminActor
  reviewedBy: AdminActor | null
  approvedCredit: {
    id: string
    createdAt: string
    /** #5527: where the credit's Xero receipt stands; null for any other credit. */
    receiptStatus?: OwnMoneyReceiptStatus | null
  } | null
}

function formatAdminName(admin: AdminActor | null | undefined) {
  return admin ? `${admin.firstName} ${admin.lastName}` : "Unknown admin"
}

// Submission, review and credit stamps are real INSTANTS, projected through
// the club's persisted zone (CT-4, #2870; INV-CONFIG-002).
function formatDateTime(clubTime: BoundClubTime, value: string | null) {
  const instant = value === null ? null : parseInstant(value)
  if (instant === null) {
    return null
  }

  return clubTime.instantDateTime(instant)
}

export default function RefundRequestsPage() {
  const format = useClubFormat()
  const clubTime = useClubTime()
  const searchParams = useSearchParams()
  const initialFilter = searchParams.get("status")
  const { data: session } = useSession()
  const canEditFinance = useAdminAreaEditAccess("finance")
  const [refundRequests, setRefundRequests] = useState<RefundRequestData[]>([])
  const [creditApprovals, setCreditApprovals] = useState<CreditApprovalRequestData[]>([])
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<ReviewFilter>(
    isReviewFilter(initialFilter) ? initialFilter : "PENDING"
  )
  // INV-OPS-020: refund appeals are capped per page; credit approvals are not.
  const refundPage = useAdminQueuePage({
    filterKey: filter,
    initialPage: parseAdminListPageParam(searchParams.get("page")),
  })
  const { page, setPage, receive, fail, beginLoad, loadError } = refundPage
  const [reviewingRefundId, setReviewingRefundId] = useState<string | null>(null)
  const [reviewingCreditId, setReviewingCreditId] = useState<string | null>(null)
  const [creditConfirmations, setCreditConfirmations] = useState<Record<string, OwnMoneyGrantConfirmation>>({})
  const [adminNotes, setAdminNotes] = useState("")
  const [approvedAmount, setApprovedAmount] = useState("")
  const [processingRefund, setProcessingRefund] = useState(false)
  // A refused approve, reject or credit review is the officer's own action,
  // so it takes focus and is re-announced when the same refusal repeats
  // (#4975). A failed queue load stays a passive box, held by the paging hook.
  const actionFailure = useActionFailure()
  const { fail: failAction, clear: clearActionFailure } = actionFailure
  // #1792: the pending approve/reject action waiting on the admin's notify-or-not
  // choice, plus whether the choice dialog is open. A refund appellant always has
  // an email on file, so the dialog is shown for every approve and reject — the
  // #1769a honesty rule ("only ask when an email would send") is satisfied here
  // by the fact that an email always would.
  const [notifyChoice, setNotifyChoice] = useState<
    { id: string; status: "APPROVED" | "REJECTED"; noEmails: boolean; heldAmountCents?: number } | null
  >(null)
  const [notifyDialogOpen, setNotifyDialogOpen] = useState(false)
  const approvedAmountCents = parseDecimalDollarsToCents(approvedAmount)
  const rejectingAppeal = notifyChoice?.status === "REJECTED"
  // ALP-1230 (`INV-PAY-196`): a refund the app held has its own answers and words, never an appeal's.
  const heldWords = notifyChoice?.heldAmountCents !== undefined
    ? heldRefundConfirmation(notifyChoice.status, notifyChoice.heldAmountCents, format)
    : null
  const currentParams = new URLSearchParams(searchParams.toString())
  currentParams.delete("status")
  if (filter !== "PENDING") currentParams.set("status", filter)
  setAdminListPageParam(currentParams, page)
  const currentQuery = currentParams.toString()
  const currentRefundRequestsPath = currentQuery
    ? `${REFUND_REQUESTS_HREF}?${currentQuery}`
    : REFUND_REQUESTS_HREF

  useAdminListUrlSync(currentRefundRequestsPath)

  const fetchRequests = useCallback(async () => {
    // A slower read for a page or filter the officer has left never replaces
    // the list now shown, nor its error or loading end (INV-OPS-020).
    const isCurrent = beginLoad()
    setLoading(true)
    clearActionFailure()

    try {
      const [refundRes, creditRes] = await Promise.all([
        fetch(`/api/admin/refund-requests?status=${filter}&page=${page}`),
        fetch(`/api/admin/credit-approvals?status=${filter}`),
      ])

      if (!refundRes.ok || !creditRes.ok) {
        throw new Error("Failed to fetch")
      }

      const [refundData, creditData] = await Promise.all([
        refundRes.json(),
        creditRes.json(),
      ])
      if (!isCurrent()) return

      const refundRows: RefundRequestData[] = Array.isArray(refundData)
        ? refundData
        : Array.isArray(refundData?.data)
          ? refundData.data
          : []
      setRefundRequests(refundRows)
      receive(refundData, refundRows.length)
      setCreditApprovals(Array.isArray(creditData) ? creditData : [])
    } catch {
      if (isCurrent()) fail("Failed to load review queue")
    } finally {
      if (isCurrent()) setLoading(false)
    }
    // setState functions are referentially stable; they are listed so the
    // manual dependencies match what the React Compiler infers.
  }, [beginLoad, clearActionFailure, fail, filter, page, receive, setCreditApprovals, setLoading, setRefundRequests])

  useEffect(() => {
    fetchRequests()
  }, [fetchRequests])

  // #1792: open the notify-choice dialog for an approve/reject action. Approve
  // validates the amount up front so the admin never gets the dialog then an
  // error; reject has nothing to pre-validate.
  function startRefundNotifyChoice(id: string, status: "APPROVED" | "REJECTED", heldAmountCents?: number) {
    clearActionFailure()
    if (heldAmountCents !== undefined) {
      // ALP-1230: answered for exactly what is on hold, so there is no amount to type.
      setReviewingRefundId(null)
      setAdminNotes("")
      setApprovedAmount(formatCentsPlain(heldAmountCents))
    } else if (status === "APPROVED") {
      // #2685: the exact parser, so "50x" is refused instead of approving $50.
      const cents = parseDecimalDollarsToCents(approvedAmount)
      if (cents === null || cents <= 0) {
        failAction("Please enter a valid refund amount")
        return
      }
    }
    // #2259: carry the appeal's booking-level "No emails" state into the choice
    // so the dialog can drop an email option the mailer will not honour. Read
    // off the already-loaded queue row — no extra fetch per action.
    setNotifyChoice({
      id,
      status, heldAmountCents,
      noEmails:
        refundRequests.find((request) => request.id === id)?.booking
          .noEmails === true,
    })
    setNotifyDialogOpen(true)
  }

  // #1792: dispatch the pending notify choice. Close the dialog without clearing
  // the choice so the copy keeps its wording while the dialog fades out.
  function confirmNotify(notifyMember: boolean) {
    const choice = notifyChoice
    setNotifyDialogOpen(false)
    if (!choice) return
    void handleRefundReview(choice.id, choice.status, notifyMember)
  }

  /**
   * #2259 H1: dispatch the silenced path with NO notify choice at all.
   *
   * `notifyMember: false` makes the route skip the send outright, so the
   * mailer's gate never runs and no `SKIPPED_NO_EMAILS` row is recorded — the
   * booking's withheld-list banner would then omit the refund outcome the
   * member was never told about. Omitting the flag lets the send be ATTEMPTED
   * and withheld, which records the row and leaves the audit trail honestly
   * showing that no officer choice was made, because none was offered.
   */
  function confirmSilenced() {
    const choice = notifyChoice
    setNotifyDialogOpen(false)
    if (!choice) return
    void handleRefundReview(choice.id, choice.status, undefined, true)
  }

  async function handleRefundReview(
    id: string,
    status: "APPROVED" | "REJECTED",
    notifyMember: boolean | undefined,
    noEmails = false
  ) {
    setProcessingRefund(true)
    clearActionFailure()

    try {
      const body: Record<string, unknown> = {
        status,
        adminNotes: adminNotes || undefined,
        // #1792: absent = notify (default), false = suppress the outcome email.
        // #2259: the silenced path deliberately sends ABSENT, so the mailer's
        // gate withholds AND records rather than the route skipping the send.
        ...(notifyMember !== undefined ? { notifyMember } : {}),
        ...(status === "REJECTED" && isHeldRefundRequestId(id) ? { heldAmountCents: approvedAmountCents } : {}), // ALP-1230: the amount this answers
      }

      if (status === "APPROVED") {
        const cents = parseDecimalDollarsToCents(approvedAmount)
        if (cents === null || (cents <= 0 && !isHeldRefundRequestId(id))) {
          failAction("Please enter a valid refund amount")
          setProcessingRefund(false)
          return
        }
        body.approvedAmountCents = cents
      }

      const res = await fetchWithRecentAuth(`/api/admin/refund-requests/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })

      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw saveRefusalFromBody(res.status, data, REVIEW_FALLBACK)
      }

      setReviewingRefundId(null)
      setAdminNotes("")
      setApprovedAmount("")
      toast.success(
        (body.approvedAmountCents === 0 ? `Closed. ${HELD_REFUND_SAME_NOTHING_LABEL}.` : status === "APPROVED"
          ? refundAppealApprovedNotice(
              {
                cardRefundOwedCents: data.cardRefundOwedCents ?? 0,
                cardRefundQueued: data.cardRefundQueued !== false,
                refusedCents: data.cardRefundRefusedCents ?? 0,
                unansweredCents: data.cardRefundUnansweredCents ?? 0,
              },
              (cents: number) => formatCents(cents, format),
            )
          : isHeldRefundRequestId(id) ? `Closed. ${HELD_REFUND_SECOND_LABEL}.` : "Appeal rejected") +
          (noEmails
            ? " Emails are off for this booking, so nothing was sent — the withheld message is listed on the booking."
            : notifyMember === false
              ? " The member was not emailed."
              : "")
      )
      notifyAdminQueueChanged()
      await fetchRequests()
    } catch (err) {
      failAction(saveErrorMessage(err, REVIEW_FALLBACK))
    } finally {
      setProcessingRefund(false)
    }
  }

  async function handleCreditReview(
    request: CreditApprovalRequestData,
    decision: "APPROVE" | "REJECT"
  ) {
    setReviewingCreditId(request.id)
    clearActionFailure()

    try {
      const res = await fetch(
        `/api/admin/members/${request.member.id}/credits/${request.id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision, ...(decision === "APPROVE" && request.ownMoneyReceiptAccount && request.ownMoneyDocumentNotice ? {
            ownMoneyConfirmation: ownMoneyConfirmationForNotice(request.ownMoneyDocumentNotice, creditConfirmations[request.id]),
          } : {}) }),
        }
      )

      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw saveRefusalFromBody(res.status, data, CREDIT_REVIEW_FALLBACK)

      toast.success(
        data.message ||
          (decision === "APPROVE"
            ? "Credit adjustment approved and applied"
            : "Credit adjustment rejected")
      )
      notifyAdminQueueChanged()
      await fetchRequests()
    } catch (err) {
      failAction(saveErrorMessage(err, CREDIT_REVIEW_FALLBACK))
    } finally {
      setReviewingCreditId(null)
    }
  }

  function startRefundReview(req: RefundRequestData) {
    setReviewingRefundId(req.id)
    setAdminNotes("")

    // #2932: compare in integer cents, render ONCE through the canonical plain
    // formatter. This divided both amounts by 100 and compared the resulting
    // doubles - float money arithmetic into a money box (`INV-MONEY-003`).
    // The ceiling is the figure the approve route decides by - since #3827 net
    // of the hand-backs still promised back and the late-cash credit
    // (`INV-PAY-118`) - and there is
    // an ELSE: a request whose booking has no captured payment used to leave
    // the amount prefilled for the request viewed before it (#2932 review).
    const max = appealCeiling(req)
    const requested = req.requestedAmountCents
    setApprovedAmount(max > 0 ? formatCentsPlain(Math.min(requested || max, max)) : "")
  }

  const queue = refundPage.rowsFor({ refundRequests, creditApprovals })

  /*
    #2160: the view-only explanation lives here, once, at the top of the section —
    announced on arrival and ahead of the controls it explains — instead of on
    each disabled button below. The `role="status"` wrapper is permanently
    mounted so the live region is registered in the accessibility tree before its
    content appears; a region injected already-populated is silently dropped by
    some screen-reader/browser pairings. It sits OUTSIDE the `space-y-*` stack so
    the empty wrapper an edit-capable admin gets costs no layout.
  */
  const viewOnlyBanner = (
    <AdminViewOnlySectionBanner canEdit={canEditFinance} className="mb-6">
      Your admin role can view refund appeals, credit approvals and opening
      credits but cannot approve, reject, process, import or reverse them.
    </AdminViewOnlySectionBanner>
  )

  return (
    <div>
      {viewOnlyBanner}
      <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold">{getAdminPage("refund-requests").label}</h1>
        <p className="text-muted-foreground mt-1">
          Review refund appeals and manual credit approvals from one queue
        </p>
      </div>

      <FocusedActionError
        id="refund-review-action-error"
        error={actionFailure.error}
        attentionKey={actionFailure.attentionKey}
        action={
          <Button
            type="button"
            variant="link"
            onClick={clearActionFailure}
            className="h-auto p-0 text-inherit underline"
          >
            Dismiss
          </Button>
        }
      />


      <div className="flex gap-2">
        {(["PENDING", "APPROVED", "REJECTED", "ALL"] as const).map((status) => (
          <Button
            key={status}
            variant={filter === status ? "default" : "outline"}
            size="sm"
            onClick={() => setFilter(status)}
          >
            {status === "ALL" ? "All" : status.charAt(0) + status.slice(1).toLowerCase()}
          </Button>
        ))}
        <DatasetResetButton
          disabled={filter === "PENDING" && page === 1}
          onReset={() => { setFilter("PENDING"); setPage(1); }}
        />
      </div>

      {/* One wrapper in every state keeps the appeals pager at the same place
          through a load, so a keyboard user's focus survives a page change
          (INV-OPS-020). */}
      <div className="space-y-8">
        {/* #5361: a failed read is said in place of the rows, with Try again. */}
        {loadError ? (
          <AdminLoadError
            title="Refund requests could not be loaded"
            message={loadError}
            onRetry={() => fetchRequests()}
            data-testid="refund-requests-load-error"
          />
        ) : loading ? (
          <div className="text-center py-8">Loading...</div>
        ) : queue === null ? null : queue.refundRequests.length + queue.creditApprovals.length === 0 ? (
          <div className="text-center py-8 text-muted-foreground">
            No {filter === "ALL" ? "" : filter.toLowerCase() + " "}refund appeals or credit approvals found.
          </div>
        ) : null}

        {!loading && queue && queue.refundRequests.length > 0 && (
          <section className="space-y-4">
            <div className="flex items-center gap-2">
              <h2 className="text-xl font-semibold">{queue.refundRequests.some((request) => isHeldRefundRequestId(request.id)) ? "Refund Requests" : "Refund Appeals"}</h2>
              <Badge variant="secondary">{refundPage.total ?? queue.refundRequests.length}</Badge>
            </div>

            <div className="space-y-4">
              {queue.refundRequests.map((req) => {
                const payment = req.booking.payment
                const settlement = payment
                  ? getCancellationSettlementBreakdown(
                      payment.refundedAmountCents,
                      req.booking.creditsFromCancellation
                    )
                  : null
                const maxRefundable = appealCeiling(req)
                const isReviewing = reviewingRefundId === req.id
                if (isHeldRefundRequestId(req.id)) {
                  return <HeldRefundCard key={req.id} req={req} format={format} answerButton={(status, label, variant) => (
                    <ViewOnlyActionButton canEdit={canEditFinance} describeReason={false} size="sm" variant={variant} disabled={processingRefund} onClick={() => startRefundNotifyChoice(req.id, status, status === "APPROVED" ? heldRefundPayableCents(req.requestedAmountCents ?? 0, req.booking.appealCeilingCents) : req.requestedAmountCents ?? 0)}>{label}</ViewOnlyActionButton>
                  )} />
                }

                return (
                  <Card key={req.id}>
                    <CardHeader>
                      <div className="flex items-center justify-between">
                        <CardTitle headingLevel={3} className="text-lg">
                          {req.member.firstName} {req.member.lastName}
                        </CardTitle>
                        <RefundAppealHeaderActions req={req} format={format} />
                      </div>
                    </CardHeader>
                    <CardContent className="space-y-3">
                      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
                        <div>
                          <span className="text-muted-foreground">Check-in:</span>{" "}
                          {formatStayDateOrNull(req.booking.checkIn, format) ?? "—"}
                        </div>
                        <div>
                          <span className="text-muted-foreground">Check-out:</span>{" "}
                          {formatStayDateOrNull(req.booking.checkOut, format) ?? "—"}
                        </div>
                        {payment && (
                          <>
                            {/* #3372: GROSS - captured before any refund - so
                                the label says so. "Remaining refundable" is
                                `refundAppealCeilingParts` (#3827). */}
                            <div>
                              <span className="text-muted-foreground">Gross paid:</span>{" "}
                              {formatCents(payment.amountCents, format)}
                            </div>
                            <div>
                              <span className="text-muted-foreground">Remaining refundable:</span>{" "}
                              {req.booking.organiserCardCombinedRefundPending
                                ? "Waiting for the group refund"
                                : formatCents(maxRefundable, format)}
                            </div>
                            <div>
                              <span className="text-muted-foreground">{refundMethodWording(payment.source).requestLine}:</span>{" "}
                              {formatCents(settlement?.refundToOriginalMethodCents ?? 0, format)}
                            </div>
                            <div>
                              <span className="text-muted-foreground">As credit:</span>{" "}
                              {formatCents(settlement?.accountCreditCents ?? 0, format)}
                            </div>
                          </>
                        )}
                      </div>

                      {settlement && settlement.restoredAppliedCreditCents > 0 && (
                        <p className="text-sm text-muted-foreground">
                          Restored prior credit:{" "}
                          {formatCents(settlement.restoredAppliedCreditCents, format)}
                        </p>
                      )}

                      {req.requestedAmountCents && (
                        <p className="text-sm">
                          <span className="text-muted-foreground">Requested amount:</span>{" "}
                          <strong>{formatCents(req.requestedAmountCents, format)}</strong>
                        </p>
                      )}

                      <div className="bg-muted rounded-md p-3">
                        <p className="text-sm font-medium mb-1">Reason:</p>
                        <p className="text-sm whitespace-pre-wrap">{req.reason}</p>
                      </div>

                      <p className="text-xs text-muted-foreground">
                        Submitted {formatDateTime(clubTime, req.createdAt)}
                      </p>

                      {req.status !== "PENDING" && (
                        <div className="border-t pt-3 mt-3">
                          {req.approvedAmountCents != null && req.approvedAmountCents > 0 && (
                            <>
                              <p className="text-sm">
                                <span className="text-muted-foreground">Refunded:</span>{" "}
                                <strong>
                                  {formatCents(
                                    approvedAppealRefundedCents(req.approvedAmountCents, req),
                                    format,
                                  )}
                                </strong>
                              </p>
                              {refundAppealOutstandingLines(req, (cents) => formatCents(cents, format)).map((line) => (
                                <p key={line} className="text-sm text-muted-foreground">
                                  {line}
                                </p>
                              ))}
                            </>
                          )}
                          {req.adminNotes && (
                            <p className="text-sm mt-1">
                              <span className="text-muted-foreground">Admin notes:</span>{" "}
                              {req.adminNotes}
                            </p>
                          )}
                          {req.reviewedAt && (
                            <p className="text-xs text-muted-foreground mt-1">
                              Reviewed {formatDateTime(clubTime, req.reviewedAt)}
                            </p>
                          )}
                        </div>
                      )}

                      {req.status === "PENDING" && !isReviewing && (
                        <div className="flex gap-2 pt-2">
                          <ViewOnlyActionButton
                            canEdit={canEditFinance}
                            describeReason={false}
                            size="sm"
                            onClick={() => startRefundReview(req)}
                          >
                            Review
                          </ViewOnlyActionButton>
                        </div>
                      )}

                      {isReviewing && (
                        <div className="border-t pt-4 mt-3 space-y-3">
                          <div className="space-y-2">
                            <Label htmlFor="approvedAmount">{amountFieldLabel("Refund Amount", format)}</Label>
                            <MoneyInput
                              id="approvedAmount"
                              value={approvedAmount}
                              onValueChange={setApprovedAmount}
                              disabled={!canEditFinance}
                              title={
                                !canEditFinance
                                  ? ADMIN_VIEW_ONLY_ACTION_REASON
                                  : undefined
                              }
                              className="w-40"
                              aria-describedby="approvedAmountLimits"
                            />
                            {req.booking.organiserCardCombinedRefundPending ? (
                              <p className="text-xs text-muted-foreground">
                                {ORGANISER_CARD_APPEAL_PENDING_ADMIN_NOTE}
                              </p>
                            ) : (
                              <div id="approvedAmountLimits" className="space-y-2">
                                <p className="text-xs text-muted-foreground">
                                  Max refundable: {formatCents(maxRefundable, format)}
                                </p>
                                {req.booking.organiserCardMaxRefundableCents != null && (
                                  <p className="text-xs text-muted-foreground">
                                    {ORGANISER_CARD_APPEAL_CEILING_NOTE}
                                  </p>
                                )}
                                {req.booking.organiserCardMaxRefundableCents == null && req.booking.appealCardRefundOwedCents > 0 && <p className="text-xs text-muted-foreground">{appealCardRefundOwedOfficerNote(formatCents(req.booking.appealCardRefundOwedCents, format))}</p>}
                              </div>
                            )}
                          </div>
                          <div className="space-y-2">
                            <Label htmlFor="adminNotes">Admin Notes (optional)</Label>
                            <textarea
                              id="adminNotes"
                              value={adminNotes}
                              onChange={(e) => setAdminNotes(e.target.value)}
                              disabled={!canEditFinance}
                              title={
                                !canEditFinance
                                  ? ADMIN_VIEW_ONLY_ACTION_REASON
                                  : undefined
                              }
                              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                              rows={3}
                              placeholder="Notes visible to the member..."
                            />
                          </div>
                          <div className="flex gap-2">
                            <ViewOnlyActionButton
                              canEdit={canEditFinance}
                              describeReason={false}
                              size="sm"
                              onClick={() => startRefundNotifyChoice(req.id, "APPROVED")}
                              disabled={processingRefund}
                            >
                              {processingRefund ? "Processing..." : "Approve & Refund"}
                            </ViewOnlyActionButton>
                            <ViewOnlyActionButton
                              canEdit={canEditFinance}
                              describeReason={false}
                              size="sm"
                              variant="destructive"
                              onClick={() => startRefundNotifyChoice(req.id, "REJECTED")}
                              disabled={processingRefund}
                            >
                              Reject
                            </ViewOnlyActionButton>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => setReviewingRefundId(null)}
                              disabled={processingRefund}
                            >
                              Cancel
                            </Button>
                          </div>
                        </div>
                      )}
                    </CardContent>
                  </Card>
                )
              })}
            </div>
          </section>
        )}

        {refundPage.pagination && (refundPage.total ?? 0) > 0 ? (
          <Pagination {...refundPage.pagination} aria-label="Refund appeal pages" />
        ) : null}

        {!loading && queue && queue.creditApprovals.length > 0 && (
          <section className="space-y-4">
            <div className="flex items-center gap-2">
              <h2 className="text-xl font-semibold">Manual Credit Approvals</h2>
              <Badge variant="secondary">{queue.creditApprovals.length}</Badge>
            </div>

            <div className="space-y-4">
              {queue.creditApprovals.map((request) => {
                const isOwnRequest = session?.user?.id === request.requestedBy.id
                const isReviewing = reviewingCreditId === request.id
                // #5527: a request from before receipts, or one with no account, can only be rejected.
                const approvalBlock = adjustmentApprovalBlock(request)
                const creditLedgerHref = buildHrefWithReturnTo(
                  `${adminHref("member-detail", { id: request.member.id })}#account-credit`,
                  currentRefundRequestsPath
                )

                return (
                  <Card key={request.id}>
                    <CardHeader>
                      <div className="flex items-center justify-between gap-3">
                        <div>
                          <CardTitle headingLevel={3} className="text-lg">
                            <Link
                              href={buildHrefWithReturnTo(`${adminHref("member-detail", { id: request.member.id })}`, currentRefundRequestsPath)}
                              className="hover:underline"
                            >
                              {request.member.firstName} {request.member.lastName}
                            </Link>
                          </CardTitle>
                          <p className="text-sm text-muted-foreground mt-1">
                            {request.member.email}
                          </p>
                        </div>
                        <Badge
                          variant={
                            request.status === "PENDING"
                              ? "outline"
                              : request.status === "APPROVED"
                                ? "default"
                                : "destructive"
                          }
                        >
                          {request.status}
                        </Badge>
                      </div>
                    </CardHeader>
                    <CardContent className="space-y-3">
                      <div className="grid grid-cols-1 gap-3 text-sm md:grid-cols-4">
                        <div>
                          <span className="text-muted-foreground">Amount:</span>{" "}
                          <AdjustmentRequestAmount request={request} />
                        </div>
                        <div>
                          <span className="text-muted-foreground">Requested by:</span>{" "}
                          {formatAdminName(request.requestedBy)}
                        </div>
                        <div>
                          <span className="text-muted-foreground">Requested:</span>{" "}
                          {formatDateTime(clubTime, request.createdAt)}
                        </div>
                        <div>
                          <span className="text-muted-foreground">Member:</span>{" "}
                          <Link
                            href={buildHrefWithReturnTo(`${adminHref("member-detail", { id: request.member.id })}`, currentRefundRequestsPath)}
                            className="text-info-11 hover:underline"
                          >
                            Open member
                          </Link>
                        </div>
                      </div>

                      <div className="bg-muted rounded-md p-3">
                        <p className="text-sm font-medium mb-1">Reason:</p>
                        <p className="text-sm whitespace-pre-wrap">
                          {request.description}
                        </p>
                        {request.amountCents > 0 && (
                          <p className="text-sm mt-2">
                            <span className="text-muted-foreground">Xero account: </span>
                            {adjustmentSourceLabel(request)}
                          </p>
                        )}
                        <OverlapMarkDetails request={request} />
                        {request.status === "PENDING" && approvalBlock && approvalBlock !== adjustmentSourceLabel(request) ? (
                          <p className="text-sm mt-2 text-warning-11">{approvalBlock}</p>
                        ) : null}
                      </div>

                      {request.status === "PENDING" && request.ownMoneyReceiptAccount && (
                        <OwnMoneyGrantDocuments
                          notice={request.ownMoneyDocumentNotice}
                          confirmation={creditConfirmations[request.id]}
                          onConfirm={isOwnRequest ? undefined : (confirmation) => setCreditConfirmations((current) => ({ ...current, [request.id]: confirmation }))}
                          disabled={!canEditFinance || isReviewing}
                        />
                      )}
                      {request.status !== "PENDING" && (
                        <div className="border-t pt-3 mt-3 text-sm space-y-1">
                          <p>
                            <span className="text-muted-foreground">Reviewed by:</span>{" "}
                            {formatAdminName(request.reviewedBy)}
                          </p>
                          {request.reviewedAt && (
                            <p>
                              <span className="text-muted-foreground">Reviewed:</span>{" "}
                              {formatDateTime(clubTime, request.reviewedAt)}
                            </p>
                          )}
                          {request.approvedCredit && (
                            <p>
                              <span className="text-muted-foreground">Applied credit:</span>{" "}
                              <Link
                                href={creditLedgerHref}
                                className="text-info-11 hover:underline"
                              >
                                View credit ledger
                              </Link>
                              {request.approvedCredit.createdAt && (
                                <span className="text-muted-foreground">
                                  {" "}
                                  ({formatDateTime(clubTime, request.approvedCredit.createdAt)})
                                </span>
                              )}
                            </p>
                          )}
                          {request.receiptWithdrawn ? (
                            <p className="text-warning-11">{OWN_MONEY_CREDIT_WITHDRAWN_DESCRIPTION}</p>
                          ) : null}
                          <OverlapMarkWithdrawnNote request={request} />
                          <OwnMoneyGrantConfirmationRecord stored={request.ownMoneyGrantConfirmation} />
                          {request.approvedCredit?.receiptStatus ? (
                            <p className={request.approvedCredit.receiptStatus === "NEEDS_FINANCE" ? "text-danger-11" : request.approvedCredit.receiptStatus === "WAITING" ? "text-warning-11" : undefined}>
                              <span className="text-muted-foreground">Xero receipt:</span>{" "}
                              {OWN_MONEY_RECEIPT_STATUS_LABEL[request.approvedCredit.receiptStatus]}
                            </p>
                          ) : null}
                        </div>
                      )}

                      {request.status === "PENDING" && (
                        <div className="border-t pt-3 mt-3 flex flex-wrap items-center gap-2">
                          {isOwnRequest ? (
                            <span className="text-sm text-warning-11">
                              Needs another admin to approve this request.
                            </span>
                          ) : (
                            <>
                              {!approvalBlock && (
                                <ViewOnlyActionButton
                                  canEdit={canEditFinance}
                                  describeReason={false}
                                  size="sm"
                                  variant="outline"
                                  disabled={isReviewing}
                                  onClick={() => handleCreditReview(request, "APPROVE")}
                                >
                                  {isReviewing ? "Working..." : "Approve"}
                                </ViewOnlyActionButton>
                              )}
                              <ViewOnlyActionButton
                                canEdit={canEditFinance}
                                describeReason={false}
                                size="sm"
                                variant="destructive"
                                disabled={isReviewing}
                                onClick={() => handleCreditReview(request, "REJECT")}
                              >
                                Reject
                              </ViewOnlyActionButton>
                            </>
                          )}
                        </div>
                      )}
                    </CardContent>
                  </Card>
                )
              })}
            </div>
          </section>
        )}
      </div>

      {/* #4988: the moving-in club's opening credit balances, gated finance:edit
          and covered by this page's finance banner above. */}
      <OpeningCreditBatchesCard canEdit={canEditFinance} ancestorRendersViewOnlyBanner />

      {/* #1792: per-action member-email choice, mirroring the #1695/#1705/#1769a
          pattern. The refund decision is applied either way; the choice is
          recorded in the audit log. A refund appellant always has an email on
          file, so the dialog is shown for every approve and reject. */}
      <NotifyChoiceDialog
        open={notifyDialogOpen}
        onOpenChange={setNotifyDialogOpen}
        submitting={processingRefund}
        title={
          heldWords ? heldWords.title : notifyChoice?.noEmails
            ? rejectingAppeal ? "Reject this appeal?" : "Process this refund?"
            : rejectingAppeal
              ? "Email the member about this decision?"
              : "Email the member about this refund?"
        }
        description={
          heldWords ? heldWords.description : notifyChoice?.noEmails
            ? rejectingAppeal ? "The appeal will be rejected." : "The refund will be processed."
            : rejectingAppeal
              ? "The appeal is rejected either way. Choose whether the member receives the standard refund-appeal outcome email — your choice is recorded in the audit log."
              : "The refund is processed either way. Choose whether the member receives the standard refund-appeal outcome email — your choice is recorded in the audit log."
        }
        summary={
          // #4966: the only confirmation before the money moves, so repeat the
          // amount — parsed exactly as `handleRefundReview` sends it (#2685),
          // never the raw text, so the figure shown is the figure refunded.
          notifyChoice?.status === "APPROVED" && approvedAmountCents !== null ? (
            <p className="text-sm" data-testid="refund-appeal-confirm-amount">
              Refund amount: <strong>{formatCents(approvedAmountCents, format)}</strong>
            </p>
          ) : null
        }
        // #2259: with the booking's "No emails" switch on the outcome email
        // is withheld whatever is chosen, so the choice is not offered.
        notice={notifyChoice?.noEmails ? <BookingNoEmailsNotice /> : null}
        actions={
          notifyChoice?.noEmails
            ? {
                kind: "single",
                action: {
                  label: heldWords ? (rejectingAppeal ? HELD_REFUND_SECOND_LABEL : heldWords.title.replace("?", "")) : rejectingAppeal ? "Reject appeal" : "Approve refund",
                  variant: "outline",
                  onSelect: confirmSilenced,
                },
              }
            : {
                kind: "choice",
                withoutEmail: {
                  label: heldWords ? heldWords.withoutEmail : rejectingAppeal ? "Reject without emailing" : "Approve without emailing",
                  variant: "outline",
                  onSelect: () => confirmNotify(false),
                },
                withEmail: {
                  label: heldWords ? heldWords.withEmail : rejectingAppeal ? "Reject and email member" : "Approve and email member",
                  onSelect: () => confirmNotify(true),
                },
              }
        }
      />
      </div>
    </div>
  )
}
