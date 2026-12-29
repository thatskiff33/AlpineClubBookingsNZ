"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useSearchParams } from "next/navigation"
import { replaceOwnSearch } from "@/hooks/own-address"
import { AlertTriangle, CheckCircle2, Hourglass } from "lucide-react"
import { useConfirm } from "@/components/confirm-dialog"
import { FocusedActionError } from "@/components/focused-action-error"
import { Button } from "@/components/ui/button"
import { DatasetResetButton } from "@/components/admin/dataset-reset-button"
import {
  AdminViewOnlySectionBanner,
  ViewOnlyActionButton,
} from "@/components/admin/view-only-action"
import { useActionFailure } from "@/hooks/use-action-failure"
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access"
import { FieldHint, useFieldHint } from "@/components/ui/field-hint"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { AWAITS_REFUND_NOTE_ANSWER_LABEL } from "@/lib/bank-refund-void-follow-up-copy"
import { redactSensitiveText } from "@/lib/redact-sensitive-json"
import { summarizeXeroOperation } from "@/lib/xero-operation-summaries"
import { extraInvoiceFailureOf } from "@/lib/xero-supplementary-invoice-attempts"
import { failureStateAfterStatusChange, isResolvedInXero, resolutionLabel } from "@/lib/xero-operation-resolution"
import { REPLACE_REVERSAL_LABEL, resolvedReversalActionLabel, reversalReplacedByLabel } from "@/lib/xero-resolve-reversal-copy"
import { CREDIT_NOTE_SPENT_OUTSIDE_APP_CODE } from "@/lib/xero-credit-note-spent-outside-app"
import { resetXeroOperationsDatasetSearchParams } from "@/lib/admin-dataset-reset-state"
import { useClubTime } from "@/components/club-time-provider"
import { requireInstant } from "@/lib/club-time"
import { fetchJson, postJson } from "./api"
import {
  FailureStateChip,
  FilterSelect,
  OperationStatusChip,
  SectionCard,
  shortId,
  ToneChip,
  type ToggleSection,
} from "./shared"
import { FAILURE_FILTER_LABELS, FailedViewNotice } from "./failed-view-notice"
import { xeroSectionId } from "./types"
import { useAutoLoadOncePerOpening } from "./use-auto-load-once-per-opening"
import { xeroListQuery } from "./xero-list-query"
import type { SkippedOperation, XeroOperation } from "./types"
import { useClubFormat } from "@/components/club-format-provider"
import { XeroFailureExplanation } from "@/components/admin/xero-failure-explanation"
import { XeroWaitingShareNotice } from "@/components/admin/xero-waiting-share-notice"
import { ResolvedCreditNoteQuestion, ResolvedReversalQuestion, VoidedReversalNotice } from "./resolved-reversal-question"
import { useResolveOperation } from "./use-resolve-operation"
import {
  ADMIN_LIST_DEFAULT_PAGE_SIZE,
  formatAdminListRange,
  parseAdminListPageParam,
  setAdminListPageParam,
} from "@/lib/admin-list-page"
import { operationRecoveryActions } from "./operation-recovery-actions"
import { RawPayloads } from "./raw-payloads"
import { readOwnMoneyOverpaymentPayload } from "@/lib/own-money-overpayment-payload"

export function OperationsPanel({
  connected,
  open,
  onToggle,
  onMessage,
  onRefreshDiagnostics,
  refreshToken,
}: {
  connected: boolean
  open: boolean
  onToggle: ToggleSection
  onMessage: (message: string, skipped?: SkippedOperation[]) => void
  onRefreshDiagnostics: () => void
  refreshToken: number
}) {
  const { prompt, confirmDialog } = useConfirm()
  // Retry/reset/mark-non-replayable/resolve all write finance-area Xero
  // operations routes; a view-only finance admin browses but cannot act (#1997).
  const canEdit = useAdminAreaEditAccess("finance")
  // #2264 — the example operation type moves under the box; inside it, grey text
  // read as a filter already applied.
  const operationTypeHint = useFieldHint()
  const searchParams = useSearchParams()
  // Hold the latest searchParams in a ref so syncUrl can preserve the *other*
  // panel's params without taking searchParams as a reactive dependency. If it
  // did, the sibling InboundEventsPanel rewriting the URL would re-trigger this
  // panel's sync (and vice versa), causing the section param to ping-pong
  // forever. Keyed off our own filter state only, the loop cannot form.
  const searchParamsRef = useRef(searchParams)
  useEffect(() => {
    searchParamsRef.current = searchParams
  }, [searchParams])
  const hasOperationsUrlState =
    searchParams.get("section") === "operations" ||
    [
      "opStatus",
      "opEntityType",
      "opLocalModel",
      "opLocalId",
      "opOperationType",
      "opFailureState",
      "opResourceId",
      "opCreatedFrom",
      "opCreatedTo",
      "opPage",
    ].some((key) => searchParams.has(key))
  const [operations, setOperations] = useState<XeroOperation[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState("")
  const { error: actionError, attentionKey, fail: failAction, clear: clearActionError } = useActionFailure()
  const [statusFilter, setStatusFilter] = useState(searchParams.get("opStatus") || "all")
  const [entityFilter, setEntityFilter] = useState(searchParams.get("opEntityType") || "all")
  const [localModelFilter, setLocalModelFilter] = useState(searchParams.get("opLocalModel") || "all")
  const [localIdFilter, setLocalIdFilter] = useState(searchParams.get("opLocalId") || "")
  const [operationTypeFilter, setOperationTypeFilter] = useState(searchParams.get("opOperationType") || "all")
  const [failureStateFilter, setFailureStateFilter] = useState(searchParams.get("opFailureState") || "all")
  const [resourceIdFilter, setResourceIdFilter] = useState(searchParams.get("opResourceId") || "")
  const [createdFrom, setCreatedFrom] = useState(searchParams.get("opCreatedFrom") || "")
  const [createdTo, setCreatedTo] = useState(searchParams.get("opCreatedTo") || "")
  const [page, setPage] = useState(() => parseAdminListPageParam(searchParams.get("opPage")))
  const [total, setTotal] = useState(0)
  const [hiddenFailedCount, setHiddenFailedCount] = useState(0)
  // #4220: set by "Show them"; see FailedViewNotice.
  const [revealedHiddenCount, setRevealedHiddenCount] = useState<number | null>(null)
  const noticeRegionRef = useRef<HTMLDivElement>(null)
  const [urlSyncEnabled, setUrlSyncEnabled] = useState(hasOperationsUrlState)
  const [retryingOperationId, setRetryingOperationId] = useState<string | null>(null)
  const [markingNonReplayableOperationId, setMarkingNonReplayableOperationId] = useState<string | null>(null)
  const [resolvingOperationId, setResolvingOperationId] = useState<string | null>(null)
  const [markingFailedOperationId, setMarkingFailedOperationId] = useState<string | null>(null)
  const [retryingAllFailed, setRetryingAllFailed] = useState(false)
  const [resettingStale, setResettingStale] = useState(false)

  const syncUrl = useCallback(() => {
    if (!urlSyncEnabled) return

    const params = new URLSearchParams(searchParamsRef.current.toString())
    params.set("section", "operations")

    const setOrDelete = (key: string, value: string, defaultValue = "") => {
      if (value && value !== defaultValue) params.set(key, value)
      else params.delete(key)
    }

    setOrDelete("opStatus", statusFilter, "all")
    setOrDelete("opEntityType", entityFilter, "all")
    setOrDelete("opLocalModel", localModelFilter, "all")
    setOrDelete("opLocalId", localIdFilter)
    setOrDelete("opOperationType", operationTypeFilter, "all")
    setOrDelete("opFailureState", failureStateFilter, "all")
    setOrDelete("opResourceId", resourceIdFilter)
    setOrDelete("opCreatedFrom", createdFrom)
    setOrDelete("opCreatedTo", createdTo)
    setAdminListPageParam(params, page, "opPage")

    replaceOwnSearch(params)
  }, [
    createdFrom,
    createdTo,
    entityFilter,
    failureStateFilter,
    localIdFilter,
    localModelFilter,
    operationTypeFilter,
    page,
    resourceIdFilter,
    statusFilter,
    urlSyncEnabled,
  ])

  useEffect(() => {
    syncUrl()
  }, [syncUrl])

  const resetPage = () => {
    setUrlSyncEnabled(true)
    setPage(1)
    setRevealedHiddenCount(null)
  }

  const isDatasetDefault =
    statusFilter === "all" &&
    entityFilter === "all" &&
    localModelFilter === "all" &&
    localIdFilter === "" &&
    operationTypeFilter === "all" &&
    failureStateFilter === "all" &&
    resourceIdFilter === "" &&
    createdFrom === "" &&
    createdTo === "" &&
    page === 1

  const resetDataset = () => {
    const params = resetXeroOperationsDatasetSearchParams(
      searchParamsRef.current.toString(),
    )
    replaceOwnSearch(params)
    setUrlSyncEnabled(true)
    setStatusFilter("all")
    setEntityFilter("all")
    setLocalModelFilter("all")
    setLocalIdFilter("")
    setOperationTypeFilter("all")
    setFailureStateFilter("all")
    setResourceIdFilter("")
    setRevealedHiddenCount(null)
    setCreatedFrom("")
    setCreatedTo("")
    setPage(1)
  }

  // The list request's query string: what the filters and page ask for.
  const operationsQuery = xeroListQuery({
    status: statusFilter,
    entityType: entityFilter,
    direction: "all",
    localModel: localModelFilter,
    localId: localIdFilter,
    operationType: operationTypeFilter,
    failureState: failureStateFilter,
    resourceId: resourceIdFilter,
  }, page, createdFrom, createdTo)

  // A press of the header's Refresh is an action, so its failure takes focus
  // in the alert above the card (which stays mounted while it is collapsed)
  // and the press clears the previous action's failure. A load the panel runs
  // itself (opening, a filter, the page's refresh token, after an action)
  // stays a passive notice (#4975).
  const fetchOperations = useCallback(async (options?: { pressed?: boolean }) => {
    setLoading(true)
    if (options?.pressed) clearActionError()
    else setLoadError("")
    try {
      const data = await fetchJson<{ data?: XeroOperation[]; total?: number; hiddenFailedCount?: number }>(`/api/admin/xero/operations?${operationsQuery}`, undefined, "Failed to fetch Xero operations")
      setOperations(data.data ?? [])
      setTotal(data.total ?? 0)
      setHiddenFailedCount(data.hiddenFailedCount ?? 0)
      setLoadError("")
      setLoaded(true)
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to load Xero operation history"
      if (options?.pressed) failAction(message)
      else setLoadError(message)
      setHiddenFailedCount(0)
      setLoaded(false)
    } finally {
      setLoading(false)
    }
  }, [clearActionError, failAction, operationsQuery])

  const { resolveOperation, recordReplacement, resolveDialogs } = useResolveOperation({
    prompt, failAction, clearActionError, onMessage, setResolvingOperationId, fetchOperations, onRefreshDiagnostics,
  })

  // One automatic load per opening, and again when the page's refresh token
  // or the filters have changed since the last one (#5723). A failed read
  // loads again on the next opening; a successful one stands until something
  // changes or the admin presses Refresh.
  useAutoLoadOncePerOpening({
    active: connected && open,
    needed: !loaded,
    busy: loading,
    load: fetchOperations,
    refreshToken,
    queryKey: operationsQuery,
  })

  const retryOperation = async (operationId: string) => {
    setRetryingOperationId(operationId)
    clearActionError()
    onMessage("")
    try {
      const data = await postJson<{ message?: string }>(`/api/admin/xero/operations/${operationId}/retry`, undefined, "Failed to retry Xero operation")
      onMessage(data.message || "Xero operation queued for background retry.")
      await fetchOperations()
      onRefreshDiagnostics()
    } catch (err) {
      failAction(err instanceof Error ? err.message : "Failed to retry Xero operation")
    } finally {
      setRetryingOperationId(null)
    }
  }

  const { recoverReceipt, markNonReplayable } = operationRecoveryActions({
    prompt, failAction, clearActionError, onMessage, setRetryingOperationId,
    setMarkingNonReplayableOperationId, fetchOperations, onRefreshDiagnostics,
  })

  const retryAllFailed = async () => {
    setRetryingAllFailed(true)
    clearActionError()
    onMessage("")
    try {
      const data = await postJson<{ message?: string; skippedOperations?: SkippedOperation[] }>("/api/admin/xero/operations/retry-all", undefined, "Failed to queue failed Xero operations")
      onMessage(data.message || "Queued failed Xero operations for retry.", data.skippedOperations)
      await fetchOperations()
      onRefreshDiagnostics()
    } catch (err) {
      failAction(err instanceof Error ? err.message : "Failed to queue failed Xero operations")
    } finally {
      setRetryingAllFailed(false)
    }
  }

  const markFailed = async (operationId: string) => {
    const reason = await prompt({
      title: "Mark this stuck Xero operation failed?",
      description:
        "It has been running far longer than any Xero call takes, so it is stuck rather than in progress. Marking it failed lets you fix the cause and retry it. Check Xero first if it may have created a document.",
      inputLabel: "Reason",
      defaultValue: "Stuck running; marked failed from the Xero operations dashboard",
      confirmLabel: "Mark failed",
    })
    if (reason === null) return
    setMarkingFailedOperationId(operationId)
    clearActionError()
    onMessage("")
    try {
      const data = await postJson<{ message?: string }>(
        `/api/admin/xero/operations/${operationId}/mark-failed`,
        { reason },
        "Failed to mark Xero operation failed"
      )
      onMessage(data.message || "Xero operation marked failed.")
      await fetchOperations()
      onRefreshDiagnostics()
    } catch (err) {
      failAction(err instanceof Error ? err.message : "Failed to mark Xero operation failed")
    } finally {
      setMarkingFailedOperationId(null)
    }
  }

  const resetStaleRunning = async () => {
    setResettingStale(true)
    clearActionError()
    onMessage("")
    try {
      const data = await postJson<{ message?: string }>("/api/admin/xero/operations/reset-stale-running", undefined, "Failed to reset stale running Xero operations")
      onMessage(data.message || "Reset stale running Xero operations.")
      await fetchOperations()
      onRefreshDiagnostics()
    } catch (err) {
      failAction(err instanceof Error ? err.message : "Failed to reset stale running Xero operations")
    } finally {
      setResettingStale(false)
    }
  }

  /*
    #2160: the view-only explanation lives here, once, at the top of the section —
    announced on arrival and ahead of the controls it explains — instead of on
    each disabled button below. The `role="status"` wrapper is permanently
    mounted so the live region is registered in the accessibility tree before its
    content appears; a region injected already-populated is silently dropped by
    some screen-reader/browser pairings. It sits OUTSIDE the `space-y-*` stack —
    and outside `SectionCard`, whose children are unmounted while the section is
    collapsed but whose `actions` buttons stay on screen — so the empty wrapper
    an edit-capable admin gets costs no layout.
  */
  const viewOnlyBanner = (
    <AdminViewOnlySectionBanner canEdit={canEdit} className="mb-4">
      Your admin role can view Xero operations but cannot retry, reset, mark
      failed, or resolve them.
    </AdminViewOnlySectionBanner>
  )

  return (
    <div>
      {viewOnlyBanner}
      {/* Outside the card's body, which unmounts while the section is collapsed:
          Retry Active Failed, Reset stale running and Refresh sit in its
          always-visible header, so their failure needs somewhere to land. */}
      <FocusedActionError id="xero-operations-action-error" className="mb-4" error={actionError} attentionKey={attentionKey} />
    <SectionCard
      id={xeroSectionId("operations")}
      title="Xero Operations"
      description="Recent outbound sync attempts and replayable failures."
      open={open}
      onToggle={(nextOpen) => onToggle("operations", nextOpen)}
      actions={
        <>
          <ViewOnlyActionButton canEdit={canEdit} describeReason={false} size="sm" onClick={() => void retryAllFailed()} disabled={retryingAllFailed}>
            {retryingAllFailed ? "Queueing..." : "Retry Active Failed"}
          </ViewOnlyActionButton>
          <ViewOnlyActionButton canEdit={canEdit} describeReason={false} variant="outline" size="sm" onClick={() => void resetStaleRunning()} disabled={resettingStale}>
            {resettingStale ? "Resetting..." : "Reset stale running"}
          </ViewOnlyActionButton>
          <Button variant="outline" size="sm" onClick={() => { onMessage(""); void fetchOperations({ pressed: true }) }} disabled={loading}>
            {loading ? "Refreshing..." : "Refresh"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {confirmDialog}
        {resolveDialogs}
        {loadError ? <p className="text-sm text-danger">{loadError}</p> : null}
        <details className="rounded-md border bg-muted p-3 text-xs text-muted-foreground">
          <summary className="cursor-pointer font-medium text-foreground">What do these statuses mean?</summary>
          <ul className="mt-2 space-y-1">
            <li><span className="font-medium">PENDING</span> — queued, waiting for the next sync run. No action needed.</li>
            <li><span className="font-medium">RUNNING</span> — being sent to Xero now. If it stays running for a long time it is stale — use &ldquo;Mark failed&rdquo; on the row, or &ldquo;Reset stale running&rdquo; above for all of them.</li>
            <li><span className="font-medium">WAITING_PAYMENT</span> — paused until the related payment settles. No action needed.</li>
            <li><span className="font-medium">SUCCEEDED</span> — completed in Xero. No action needed.</li>
            <li><span className="font-medium">PARTIAL</span> — some steps succeeded; retry to finish the rest.</li>
            <li><span className="font-medium">FAILED</span> — could not complete. Open the row for the error, fix the cause if needed, then Retry. Use &ldquo;Retry Active Failed&rdquo; to requeue all replayable failures. Choosing Failed also picks &ldquo;Active only&rdquo; under Failure, so rows already repaired, superseded or marked resolved stay out of the way, except a failed card refund&apos;s reversal nobody has said was made in Xero; &ldquo;Show them&rdquo; brings them back.</li>
          </ul>
        </details>
        <div className="flex flex-col gap-3 md:flex-row md:items-center">
          <FilterSelect label="Status" plural="statuses" value={statusFilter} onValueChange={(value) => { setFailureStateFilter(failureStateAfterStatusChange({ previousStatus: statusFilter, nextStatus: value, failureState: failureStateFilter })); setStatusFilter(value); resetPage() }} values={["all", "FAILED", "PENDING", "PARTIAL", "RUNNING", "WAITING_PAYMENT", "SUCCEEDED"]} />
          <FilterSelect label="Entity" plural="entities" value={entityFilter} onValueChange={(value) => { setEntityFilter(value); resetPage() }} values={["all", "CONTACT", "CONTACT_GROUP", "INVOICE", "PAYMENT", "CREDIT_NOTE", "ALLOCATION", "SUBSCRIPTION"]} />
          <FilterSelect label="Local Model" plural="local models" value={localModelFilter} onValueChange={(value) => { setLocalModelFilter(value); resetPage() }} values={["all", "Member", "Booking", "Payment", "BookingModification", "ManualRefundTask", "MemberSubscription"]} />
          <FilterSelect label="Failure" plural="failures" value={failureStateFilter} onValueChange={(value) => { setFailureStateFilter(value); resetPage() }} values={["all", "ACTIVE", "REPAIRED", "SUPERSEDED"]} labels={FAILURE_FILTER_LABELS} />
          <DatasetResetButton disabled={isDatasetDefault} onReset={resetDataset} />
        </div>
        <div className="grid gap-3 md:grid-cols-5">
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground" htmlFor="xero-op-local-id">Local ID</Label>
            <Input id="xero-op-local-id" value={localIdFilter} onChange={(event) => { setLocalIdFilter(event.target.value); resetPage() }} />
          </div>
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground" htmlFor="xero-op-operation-type">Operation</Label>
            <Input id="xero-op-operation-type" value={operationTypeFilter === "all" ? "" : operationTypeFilter} onChange={(event) => { setOperationTypeFilter(event.target.value || "all"); resetPage() }} {...operationTypeHint.fieldProps} />
            <FieldHint {...operationTypeHint.hintProps}>Example: CREATE</FieldHint>
          </div>
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground" htmlFor="xero-op-resource-id">Resource ID</Label>
            <Input id="xero-op-resource-id" value={resourceIdFilter} onChange={(event) => { setResourceIdFilter(event.target.value); resetPage() }} />
          </div>
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground" htmlFor="xero-op-created-from">Created From</Label>
            <Input id="xero-op-created-from" type="date" value={createdFrom} onChange={(event) => { setCreatedFrom(event.target.value); resetPage() }} />
          </div>
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground" htmlFor="xero-op-created-to">Created To</Label>
            <Input id="xero-op-created-to" type="date" value={createdTo} onChange={(event) => { setCreatedTo(event.target.value); resetPage() }} />
          </div>
        </div>
        <FailedViewNotice
          failureStateFilter={failureStateFilter}
          loading={loading}
          hiddenCount={hiddenFailedCount}
          revealedCount={revealedHiddenCount}
          regionRef={noticeRegionRef}
          onShow={() => {
            setFailureStateFilter("all")
            resetPage()
            setRevealedHiddenCount(hiddenFailedCount)
            noticeRegionRef.current?.focus()
          }}
        />
        {loading ? (
          <p className="text-sm text-muted-foreground">Loading recent operations...</p>
        ) : operations.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {failureStateFilter === "ACTIVE" ? "No active failures." : "No Xero operations recorded yet."}
          </p>
        ) : (
          <div className="space-y-3">
            {operations.map((operation) => (
              <OperationItem
                key={operation.id}
                operation={operation}
                canEdit={canEdit}
                retrying={retryingOperationId === operation.id}
                markingNonReplayable={markingNonReplayableOperationId === operation.id}
                resolving={resolvingOperationId === operation.id}
                markingFailed={markingFailedOperationId === operation.id}
                onRetry={() => void retryOperation(operation.id)}
                onMarkNonReplayable={() => void markNonReplayable(operation.id)}
                onResolve={() => void resolveOperation(operation)}
                onRecordReplacement={() => recordReplacement(operation)}
                onMarkFailed={() => void markFailed(operation.id)}
                onRecordReceiptAgain={() => void recoverReceipt(operation.id, "record-again")}
                onWithdrawCredit={() => void recoverReceipt(operation.id, "withdraw")}
              />
            ))}
          </div>
        )}
        {total > ADMIN_LIST_DEFAULT_PAGE_SIZE ? (
          <div className="flex items-center justify-between">
            <p className="text-sm text-muted-foreground">
              {formatAdminListRange({ page, pageSize: ADMIN_LIST_DEFAULT_PAGE_SIZE, total })}
            </p>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => { setUrlSyncEnabled(true); setPage((value) => value - 1) }}>Previous</Button>
              <Button variant="outline" size="sm" disabled={page * ADMIN_LIST_DEFAULT_PAGE_SIZE >= total} onClick={() => { setUrlSyncEnabled(true); setPage((value) => value + 1) }}>Next</Button>
            </div>
          </div>
        ) : null}
      </div>
    </SectionCard>
    </div>
  )
}

export function OperationItem({
  operation,
  canEdit,
  retrying,
  markingNonReplayable,
  resolving,
  markingFailed,
  onRetry,
  onMarkNonReplayable,
  onResolve,
  onMarkFailed,
  onRecordReplacement,
  onRecordReceiptAgain,
  onWithdrawCredit,
}: {
  operation: XeroOperation
  /** Whether the actor may act on the operation (finance edit, #1997). */
  // Tri-state (#2065): `undefined` while the session resolves (neutral disabled).
  canEdit: boolean | undefined
  retrying: boolean
  markingNonReplayable: boolean
  resolving: boolean
  markingFailed: boolean
  onRetry: () => void
  onMarkNonReplayable: () => void
  onResolve: () => void
  onMarkFailed: () => void
  onRecordReplacement: () => void
  onRecordReceiptAgain?: () => void
  onWithdrawCredit?: () => void
}) {
  const format = useClubFormat()
  // `createdAt` is a real INSTANT: shown in the club's persisted zone, so the
  // same operation reads identically wherever the admin is (CT-4, #2870).
  const clubTime = useClubTime()
  const resolved = isResolvedInXero(operation)
  const isFailedOrPartial = operation.status === "FAILED" || operation.status === "PARTIAL"
  const ownMoneyReceipt = readOwnMoneyOverpaymentPayload(operation.requestPayload) !== null
  // #4220: a credit spent in Xero is normally closed by the app itself (#4251); one still
  // Active here is a case it declined to close, so say so and where the amount is chased.
  const creditSpentStillActive =
    operation.status === "FAILED" &&
    !resolved &&
    operation.failureState === "ACTIVE" &&
    operation.lastErrorCode === CREDIT_NOTE_SPENT_OUTSIDE_APP_CODE
  const [showRaw, setShowRaw] = useState(false)
  const summary = summarizeXeroOperation({
    entityType: operation.entityType,
    operationType: operation.operationType,
    requestPayload: operation.requestPayload,
    responsePayload: operation.responsePayload,
  }, format)
  return (
    <div className="space-y-2 rounded-md border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <OperationStatusChip status={operation.status} />
        {resolved ? (
          <ToneChip tone="success" icon={CheckCircle2}>{resolutionLabel(operation.manuallyResolvedReason)}</ToneChip>
        ) : operation.awaitsRefundNoteAnswer ? (
          <ToneChip tone="warning" icon={Hourglass}>{AWAITS_REFUND_NOTE_ANSWER_LABEL}</ToneChip>
        ) : operation.failureState ? (
          <FailureStateChip state={operation.failureState} />
        ) : null}
        {creditSpentStillActive ? (
          <ToneChip tone="warning" icon={AlertTriangle}>Credit used outside the app</ToneChip>
        ) : null}
        <span className="text-sm font-medium">{operation.entityType} {operation.operationType}</span>
        <span className="text-xs text-muted-foreground">{clubTime.instantDateTime(requireInstant(operation.createdAt))}</span>
      </div>
      <div className="flex flex-wrap gap-4 text-xs text-muted-foreground">
        {/* In full: a refused retry names the other operation by its whole id. */}
        <span className="select-text break-all">Operation: {operation.id}</span>
        <span>Direction: {operation.direction}</span>
        <span>Attempt: {operation.attemptCount}</span>
        {operation.localModel ? (
          <span>
            Local:{" "}
            {operation.localUrl ? (
              <a href={operation.localUrl} className="text-primary hover:underline">{operation.localModel} {shortId(operation.localId)}</a>
            ) : (
              `${operation.localModel} ${shortId(operation.localId)}`
            )}
          </span>
        ) : null}
        {operation.xeroObjectId ? (
          <span>
            Xero:{" "}
            {operation.xeroObjectUrl ? (
              <a href={operation.xeroObjectUrl} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">
                {operation.xeroObjectNumber || shortId(operation.xeroObjectId)}
              </a>
            ) : (
              operation.xeroObjectNumber || shortId(operation.xeroObjectId)
            )}
          </span>
        ) : null}
        {operation.reversalReplacedByInvoiceNumber ? <span>{reversalReplacedByLabel(operation.reversalReplacedByInvoiceNumber)}</span> : null}
      </div>
      {/* #4049: a SUCCEEDED row's leftover wait or error code describes an attempt that is over. */}
      {operation.lastErrorMessage && operation.status !== "SUCCEEDED" ? (
        <XeroFailureExplanation code={operation.lastErrorCode} message={redactSensitiveText(operation.lastErrorMessage)} operation={operation} extraInvoice={extraInvoiceFailureOf(operation)} />
      ) : null}
      <XeroWaitingShareNotice operation={operation} />
      {creditSpentStillActive ? (
        <p className="text-xs text-muted-foreground">
          The app could not close this itself, for example the spend is unexplained or the credit note is shared. Check the credit note in Xero; any amount still owed is chased from Xero.
        </p>
      ) : null}
      {operation.failureStateReason && operation.status === "FAILED" && !resolved ? <p className="text-xs text-muted-foreground">{operation.failureStateReason}</p> : null}
      {resolved ? (
        <>
          <p className="text-xs text-success">
            {resolutionLabel(operation.manuallyResolvedReason)}{operation.manuallyResolvedReason ? `: ${operation.manuallyResolvedReason}` : ""}
          </p>
          <ResolvedReversalQuestion operation={operation}>
            <ViewOnlyActionButton canEdit={canEdit} describeReason={false} variant="outline" size="sm" onClick={onResolve} disabled={resolving}>
              {resolving ? "Recording..." : resolvedReversalActionLabel(operation.reversalSaidNoneMade)}
            </ViewOnlyActionButton>
          </ResolvedReversalQuestion>
          <ResolvedCreditNoteQuestion operation={operation}>
            <ViewOnlyActionButton canEdit={canEdit} describeReason={false} variant="outline" size="sm" onClick={onResolve} disabled={resolving}>
              {resolving ? "Recording..." : "Give its credit note number"}
            </ViewOnlyActionButton>
          </ResolvedCreditNoteQuestion>
        </>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {operation.supported && operation.failureState !== "REPAIRED" && operation.failureState !== "SUPERSEDED" ? (
            <ViewOnlyActionButton canEdit={canEdit} describeReason={false} variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
              {retrying ? "Queueing..." : "Retry in background"}
            </ViewOnlyActionButton>
          ) : operation.reason && (isFailedOrPartial || operation.awaitsRefundNoteAnswer) ? (
            <p className="text-xs text-muted-foreground">{operation.reason}</p>
          ) : null}
          {ownMoneyReceipt && isFailedOrPartial ? (
            <>
              <ViewOnlyActionButton canEdit={canEdit} describeReason={false} variant="outline" size="sm" onClick={onRecordReceiptAgain} disabled={retrying || !onRecordReceiptAgain}>
                Record the receipt again
              </ViewOnlyActionButton>
              <ViewOnlyActionButton canEdit={canEdit} describeReason={false} variant="outline" size="sm" onClick={onWithdrawCredit} disabled={retrying || !onWithdrawCredit}>
                Withdraw this credit
              </ViewOnlyActionButton>
            </>
          ) : null}
          {operation.replayable && isFailedOrPartial && !ownMoneyReceipt ? (
            <ViewOnlyActionButton canEdit={canEdit} describeReason={false} variant="outline" size="sm" onClick={onMarkNonReplayable} disabled={markingNonReplayable}>
              {markingNonReplayable ? "Archiving..." : "Mark non-replayable"}
            </ViewOnlyActionButton>
          ) : null}
          {isFailedOrPartial && !ownMoneyReceipt ? (
            <ViewOnlyActionButton canEdit={canEdit} describeReason={false} variant="outline" size="sm" onClick={onResolve} disabled={resolving}>
              {resolving ? "Resolving..." : "Resolve (fixed in Xero)"}
            </ViewOnlyActionButton>
          ) : null}
          {operation.staleRunning ? (
            <>
              <p className="text-xs text-muted-foreground">Stuck running: nothing will finish it. Mark it failed, fix the cause, then retry it.</p>
              <ViewOnlyActionButton canEdit={canEdit} describeReason={false} variant="outline" size="sm" onClick={onMarkFailed} disabled={markingFailed}>
                {markingFailed ? "Marking..." : "Mark failed"}
              </ViewOnlyActionButton>
            </>
          ) : null}
        </div>
      )}
      <VoidedReversalNotice operation={operation}>
        <ViewOnlyActionButton canEdit={canEdit} describeReason={false} variant="outline" size="sm" onClick={onRecordReplacement} disabled={resolving}>
          {resolving ? "Recording..." : REPLACE_REVERSAL_LABEL}
        </ViewOnlyActionButton>
      </VoidedReversalNotice>
      {summary ? (
        <div className="rounded-md bg-muted p-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium text-foreground">{summary.title}</p>
            <button
              type="button"
              onClick={() => setShowRaw((value) => !value)}
              className="rounded-sm text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-expanded={showRaw}
            >
              {showRaw ? "Hide raw JSON" : "Show raw JSON"}
            </button>
          </div>
          {summary.facts.length > 0 ? (
            <dl className="mt-2 grid gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
              {summary.facts.map((fact, index) => (
                <div key={`${fact.label}-${index}`} className="flex gap-1">
                  <dt className="shrink-0 text-muted-foreground">{fact.label}:</dt>
                  <dd className="min-w-0 break-words font-medium text-foreground">{fact.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {showRaw ? <RawPayloads operation={operation} className="mt-3" /> : null}
        </div>
      ) : (
        <details className="rounded-md bg-muted p-2">
          <summary className="cursor-pointer text-xs font-medium text-foreground">View request / response payloads</summary>
          <RawPayloads operation={operation} className="mt-2" />
        </details>
      )}
    </div>
  )
}
