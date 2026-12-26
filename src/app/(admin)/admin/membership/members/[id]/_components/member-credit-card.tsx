"use client"

import { useEffect, useState } from "react"
import { OwnMoneyGrantDocuments } from "@/components/admin/own-money-grant-documents"
import { OverlapMarkDetails } from "@/components/admin/overlap-mark-details"
import type { OwnMoneyDocumentNotice, OwnMoneyGrantConfirmation } from "@/lib/admin-credit-grant-account"
import { useSession } from "next-auth/react"
import { formatStayDateOrNull } from "@/lib/club-time"
import { ViewOnlyActionButton } from "@/components/admin/view-only-action"
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { FieldHint, useFieldHint } from "@/components/ui/field-hint"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { MoneyInput } from "@/components/ui/money-input"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  adjustmentApprovalBlock,
  adjustmentIsOverlapMark,
  adjustmentSourceLabel,
  ownMoneyConfirmationForNotice,
  OWN_MONEY_RECEIPT_STATUS_LABEL,
  type AdminCreditGrantAccount,
  type OwnMoneyReceiptAccount,
} from "@/lib/admin-credit-grant-account"
import { formatAdminName } from "@/lib/admin-member-detail-helpers"
import { amountFieldLabel } from "@/lib/amount-field-copy"
import { parseSignedDecimalDollarsToCents } from "@/lib/money-input"
import { useClubTime } from "@/components/club-time-provider"
import { formatPayloadInstantDate } from "../../../../_lib/payload-instant"
import { formatCents, formatSignedCents } from "@/lib/utils"
import { useClubFormat } from "@/components/club-format-provider"
import type {
  CreditHistoryItem,
  OwnMoneyReceiptAccountCodes,
  PendingCreditAdjustmentItem,
  PendingCreditDeductionCorrectionItem,
} from "../_types"
import { PendingCreditCorrections } from "./pending-credit-corrections"
import { GrantAccountChoice, OwnMoneyReceiptChoice } from "./credit-grant-account-choice"

interface MemberCreditCardProps {
  creditBalance: number
  creditHistory: CreditHistoryItem[]
  creditLoading: boolean
  creditError: string
  pendingAdjustmentRequests: PendingCreditAdjustmentItem[]
  pendingCorrections: PendingCreditDeductionCorrectionItem[]
  /** #5527: each receipt account's Xero code, or null while unmapped. */
  ownMoneyReceiptAccounts: OwnMoneyReceiptAccountCodes
  ownMoneyDocumentNotice?: OwnMoneyDocumentNotice | null
  cancellingCorrectionId: string | null
  onCancelCorrection: (correctionId: string) => void
  reviewingAdjustmentId: string | null
  showAdjustmentForm: boolean
  adjustmentError: string
  adjustmentAmount: string
  adjustmentDescription: string
  adjustmentSaving: boolean
  onToggleAdjustmentForm: () => void
  onChangeAdjustmentAmount: (value: string) => void
  onChangeAdjustmentDescription: (value: string) => void
  onSubmitAdjustment: (grantAccount: AdminCreditGrantAccount | null, ownMoneyReceiptAccount: OwnMoneyReceiptAccount | null) => void
  onReviewAdjustment: (requestId: string, decision: "APPROVE" | "REJECT", confirmation?: OwnMoneyGrantConfirmation) => void
  className?: string
}

export function MemberCreditCard({
  creditBalance,
  creditHistory,
  creditLoading,
  creditError,
  pendingAdjustmentRequests,
  pendingCorrections,
  ownMoneyReceiptAccounts,
  ownMoneyDocumentNotice,
  cancellingCorrectionId,
  onCancelCorrection,
  reviewingAdjustmentId,
  showAdjustmentForm,
  adjustmentError,
  adjustmentAmount,
  adjustmentDescription,
  adjustmentSaving,
  onToggleAdjustmentForm,
  onChangeAdjustmentAmount,
  onChangeAdjustmentDescription,
  onSubmitAdjustment,
  onReviewAdjustment,
  className,
}: MemberCreditCardProps) {
  const format = useClubFormat()
  const { data: session } = useSession()
  // Two kinds of date on this card and they are NOT interchangeable: the ledger
  // stamps (`createdAt`, `reviewedAt`) are real instants and are read in the
  // club's persisted zone, while a linked booking's `checkIn`/`checkOut` are
  // `@db.Date` lodge nights that carry no zone at all. Projecting a lodge night
  // through a zone is `INV-DATE-019` and names the night before for a club
  // behind UTC — which on a credit row is the stay the member is looking at.
  const clubTime = useClubTime()
  // #2257 — the example moved out of the placeholder and folded into the
  // sign-convention note that was already here, so ONE properly associated hint
  // describes the field instead of a grey pseudo-value plus an orphan <p>.
  const adjustmentAmountHint = useFieldHint()
  const currentAdminId = session?.user?.id
  // Credit adjustments write the finance-remapped members/[id]/credits route; a
  // view-only finance admin sees the balance but cannot request/approve (#1997).
  const canEditFinance = useAdminAreaEditAccess("finance")
  const [grantAccount, setGrantAccount] = useState<AdminCreditGrantAccount | null>(null)
  // #5527: where a member's own money arrived; the app records the Xero receipt there on approval.
  const [receiptAccount, setReceiptAccount] = useState<OwnMoneyReceiptAccount | null>(null)
  const [confirmations, setConfirmations] = useState<Record<string, OwnMoneyGrantConfirmation>>({})
  const adjustmentCents = parseSignedDecimalDollarsToCents(adjustmentAmount)
  const asksForAccount = adjustmentCents !== null && adjustmentCents > 0
  const asksForReceipt = asksForAccount && grantAccount === "MEMBER_OWN_MONEY"
  useEffect(() => {
    if (!showAdjustmentForm || !asksForAccount) setGrantAccount(null)
  }, [showAdjustmentForm, asksForAccount])
  useEffect(() => {
    if (!asksForReceipt) setReceiptAccount(null)
  }, [asksForReceipt])

  return (
    <Card id="account-credit" className={className}>
      <CardHeader className="flex flex-col gap-2 space-y-0 pb-2 sm:flex-row sm:items-center sm:justify-between">
        <CardTitle headingLevel={3} className="text-base font-medium">Account Credit</CardTitle>
        <div className="flex items-center gap-3">
          <span
            className={`text-lg font-semibold ${
              creditBalance > 0 ? "text-success-11" : creditBalance < 0 ? "text-danger-11" : "text-muted-foreground"
            }`}
          >{formatCents(creditBalance, format)}</span>
          <ViewOnlyActionButton canEdit={canEditFinance} size="sm" variant="outline" onClick={onToggleAdjustmentForm}>
            {showAdjustmentForm ? "Cancel" : "Request Adjustment"}
          </ViewOnlyActionButton>
        </div>
      </CardHeader>
      <CardContent>
        {adjustmentError && (
          // `role="alert"` (#2685 review): a refused credit-adjustment amount was
          // shown but never announced, so a screen-reader user pressing Submit
          // got silence and a form that had not saved.
          <div
            role="alert"
            className="mb-4 p-2 bg-danger-3 border border-danger-6 text-danger-11 rounded text-sm"
          >
            {adjustmentError}
          </div>
        )}
        {showAdjustmentForm && (
          <div className="mb-4 p-4 border border-border rounded-md bg-muted space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label htmlFor="adj-amount">{amountFieldLabel("Amount", format)}</Label>
                <MoneyInput
                  id="adj-amount"
                  value={adjustmentAmount}
                  onValueChange={onChangeAdjustmentAmount}
                  allowNegative
                  {...adjustmentAmountHint.fieldProps}
                />
                <FieldHint {...adjustmentAmountHint.hintProps}>
                  Positive = add credit, negative = deduct. Example: 25.00 or -10.00
                </FieldHint>
              </div>
              <div className="space-y-1">
                <Label htmlFor="adj-desc">Description *</Label>
                <Input
                  id="adj-desc"
                  placeholder="Reason for adjustment"
                  value={adjustmentDescription}
                  onChange={(e) => onChangeAdjustmentDescription(e.target.value)}
                  maxLength={500}
                />
              </div>
            </div>
            {asksForAccount && <GrantAccountChoice value={grantAccount} onChange={setGrantAccount} />}
            {asksForReceipt && (
              <OwnMoneyReceiptChoice value={receiptAccount} onChange={setReceiptAccount} accountCodes={ownMoneyReceiptAccounts} />
            )}
            {asksForReceipt && <OwnMoneyGrantDocuments notice={ownMoneyDocumentNotice} />}
            <p className="text-xs text-muted-foreground">
              A different admin must approve this request before the member&apos;s credit balance changes.
            </p>
            <ViewOnlyActionButton
              canEdit={canEditFinance}
              size="sm"
              onClick={() => onSubmitAdjustment(asksForAccount ? grantAccount : null, asksForReceipt ? receiptAccount : null)}
              disabled={adjustmentSaving || (asksForAccount && grantAccount === null) || (asksForReceipt && receiptAccount === null)}
            >
              {adjustmentSaving ? "Saving..." : "Submit for Approval"}
            </ViewOnlyActionButton>
          </div>
        )}
        {creditLoading ? (
          <p className="text-sm text-muted-foreground">Loading credit history...</p>
        ) : creditError ? (
          <p className="text-sm text-danger-11">{creditError}</p>
        ) : (
          <>
            <PendingCreditCorrections corrections={pendingCorrections} cancellingCorrectionId={cancellingCorrectionId} canEdit={canEditFinance} onCancel={onCancelCorrection} />
            {pendingAdjustmentRequests.length > 0 && (
              <div className="mb-4 rounded-md border border-warning-6 bg-warning-3 p-4">
                <div className="mb-3">
                  <p className="text-sm font-medium text-warning-11">Pending manual adjustments</p>
                  <p className="text-xs text-warning-11">
                    Each request needs approval from a different admin before it takes effect.
                  </p>
                </div>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Requested</TableHead>
                      <TableHead>Amount</TableHead>
                      <TableHead>Description</TableHead>
                      <TableHead>Account</TableHead>
                      <TableHead>Requested By</TableHead>
                      <TableHead className="text-right">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {pendingAdjustmentRequests.map((item) => {
                      const isOwnRequest = currentAdminId === item.requestedBy.id
                      const isReviewing = reviewingAdjustmentId === item.id
                      // #5527: a request from before receipts, or one with no account, can only be rejected.
                      const approvalBlock = adjustmentApprovalBlock(item)
                      // #5682: a mark that an overlap was sorted in Xero adds no credit.
                      const isMark = adjustmentIsOverlapMark(item)
                      return (
                        <TableRow key={item.id}>
                          <TableCell className="text-sm">{formatPayloadInstantDate(clubTime, item.createdAt)}</TableCell>
                          <TableCell
                            className={`font-medium ${
                              isMark ? "" : item.amountCents > 0 ? "text-success-11" : "text-danger-11"
                            }`}
                          >{isMark ? formatCents(item.amountCents, format) : formatSignedCents(item.amountCents, format)}</TableCell>
                          <TableCell className="text-sm text-muted-foreground max-w-[260px] truncate">{item.description}</TableCell>
                          <TableCell className="text-sm max-w-[220px]">
                            {adjustmentSourceLabel(item) ?? "—"}
                            <OverlapMarkDetails request={item} />
                            {approvalBlock && approvalBlock !== adjustmentSourceLabel(item) ? (
                              <span className="block text-xs text-warning-11">{approvalBlock}</span>
                            ) : null}
                          </TableCell>
                          <TableCell className="text-sm">{formatAdminName(item.requestedBy)}</TableCell>
                          <TableCell className="text-right">
                            {item.ownMoneyReceiptAccount && (
                              <OwnMoneyGrantDocuments
                                notice={ownMoneyDocumentNotice}
                                confirmation={confirmations[item.id]}
                                onConfirm={isOwnRequest ? undefined : (confirmation) => setConfirmations((current) => ({ ...current, [item.id]: confirmation }))}
                                disabled={!canEditFinance || isReviewing}
                              />
                            )}
                            {isOwnRequest ? (
                              <span className="text-xs text-warning-11">Needs another admin</span>
                            ) : (
                              <div className="flex items-center justify-end gap-2">
                                {!approvalBlock && (
                                  <ViewOnlyActionButton
                                    canEdit={canEditFinance}
                                    size="sm"
                                    variant="outline"
                                    disabled={isReviewing}
                                    onClick={() => ownMoneyDocumentNotice && item.ownMoneyReceiptAccount
                                      ? onReviewAdjustment(item.id, "APPROVE", ownMoneyConfirmationForNotice(ownMoneyDocumentNotice, confirmations[item.id]))
                                      : onReviewAdjustment(item.id, "APPROVE")}
                                  >
                                    {isReviewing ? "Working..." : "Approve"}
                                  </ViewOnlyActionButton>
                                )}
                                <ViewOnlyActionButton
                                  canEdit={canEditFinance}
                                  size="sm"
                                  variant="ghost"
                                  disabled={isReviewing}
                                  onClick={() => onReviewAdjustment(item.id, "REJECT")}
                                >
                                  Reject
                                </ViewOnlyActionButton>
                              </div>
                            )}
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
            {creditHistory.length === 0 ? (
              <p className="text-sm text-muted-foreground">No credit transactions</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Date</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Amount</TableHead>
                    <TableHead>Description</TableHead>
                    <TableHead>Approval</TableHead>
                    <TableHead>Booking Ref</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {creditHistory.map((item) => (
                    <TableRow key={item.id}>
                      <TableCell className="text-sm">{formatPayloadInstantDate(clubTime, item.createdAt)}</TableCell>
                      <TableCell>
                        <CreditHistoryBadge type={item.type} />
                      </TableCell>
                      <TableCell
                        className={`font-medium ${item.amountCents > 0 ? "text-success-11" : "text-danger-11"}`}
                      >{formatSignedCents(item.amountCents, format)}</TableCell>
                      <TableCell className="text-sm text-muted-foreground max-w-[200px]">
                        <span className="block truncate">{item.description}</span>
                        {item.receiptStatus ? (
                          <span className={`block text-xs ${item.receiptStatus === "NEEDS_FINANCE" ? "text-danger-11" : item.receiptStatus === "WAITING" ? "text-warning-11" : "text-muted-foreground"}`}>
                            {OWN_MONEY_RECEIPT_STATUS_LABEL[item.receiptStatus]}
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {item.type === "ADMIN_ADJUSTMENT" && (item.requestedBy || item.approvedBy) ? (
                          <div className="space-y-1">
                            {item.requestedBy && <p>Requested by {formatAdminName(item.requestedBy)}</p>}
                            {item.approvedBy && (
                              <p>
                                Approved by {formatAdminName(item.approvedBy)}
                                {item.approvalRequest?.reviewedAt
                                  ? ` on ${formatPayloadInstantDate(clubTime, item.approvalRequest.reviewedAt)}`
                                  : ""}
                              </p>
                            )}
                          </div>
                        ) : (
                          <span className="text-muted-foreground">-</span>
                        )}
                      </TableCell>
                      <TableCell className="text-sm">
                        {item.sourceBooking ? (
                          <span className="text-info-11">
                            {formatStayDateOrNull(item.sourceBooking.checkIn, format) ?? "—"} -{" "}
                            {formatStayDateOrNull(item.sourceBooking.checkOut, format) ?? "—"}
                          </span>
                        ) : item.appliedToBooking ? (
                          <span className="text-cat1-11">
                            {formatStayDateOrNull(item.appliedToBooking.checkIn, format) ?? "—"} -{" "}
                            {formatStayDateOrNull(item.appliedToBooking.checkOut, format) ?? "—"}
                          </span>
                        ) : (
                          "-"
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </>
        )}
      </CardContent>
    </Card>
  )
}

function CreditHistoryBadge({ type }: Pick<CreditHistoryItem, "type">) {
  return (
    <Badge
      variant="secondary"
      className={
        type === "CANCELLATION_REFUND" || type === "BOOKING_MODIFICATION_REFUND"
          ? "bg-warning-3 text-warning-11 border-warning-6"
          : type === "ADMIN_ADJUSTMENT"
            ? "bg-info-3 text-info-11 border-info-6"
            : "bg-cat1-3 text-cat1-11 border-cat1-6"
      }
    >
      {type === "BOOKING_MODIFICATION_REFUND"
        ? "BOOKING CHANGE CREDIT"
        : type.replace(/_/g, " ")}
    </Badge>
  )
}
