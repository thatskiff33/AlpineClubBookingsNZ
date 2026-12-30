import type { PromptOptions } from "@/components/confirm-dialog"
import type { ActionFailure } from "@/hooks/use-action-failure"
import { MARK_STOPS_OTHER_AMOUNTS } from "@/lib/xero-supplementary-invoice-refusals"
import { postJson } from "./api"

export function operationRecoveryActions({ prompt, failAction, clearActionError, onMessage, setRetryingOperationId, setMarkingNonReplayableOperationId, fetchOperations, onRefreshDiagnostics }: {
  prompt: (options: PromptOptions) => Promise<string | null>
  failAction: ActionFailure["fail"]
  clearActionError: ActionFailure["clear"]
  onMessage: (message: string) => void
  setRetryingOperationId: (id: string | null) => void
  setMarkingNonReplayableOperationId: (id: string | null) => void
  fetchOperations: () => Promise<void>
  onRefreshDiagnostics: () => void
}) {
  const recoverReceipt = async (operationId: string, action: "record-again" | "withdraw") => {
    const reason = await prompt({
      title: action === "withdraw" ? "Withdraw this credit?" : "Record the receipt again?",
      description: action === "withdraw"
        ? "Use this only when the money never arrived. Xero must have no live receipt, and the credit must be wholly unspent. Give the reason for withdrawing it."
        : "First remove the wrong receipt in Xero. The app checks Xero again and uses a new reference; it will refuse while any previous receipt is still live.",
      inputLabel: "Reason",
      confirmLabel: action === "withdraw" ? "Withdraw this credit" : "Record the receipt again",
    })
    if (reason === null) return
    setRetryingOperationId(operationId)
    clearActionError()
    onMessage("")
    try {
      const data = await postJson<{ message?: string }>(`/api/admin/xero/operations/${operationId}/receipt-recovery`, { action, reason }, "Receipt recovery failed")
      onMessage(data.message || "Receipt recovery finished.")
      await fetchOperations()
      onRefreshDiagnostics()
    } catch (error) {
      failAction(error instanceof Error ? error.message : "Receipt recovery failed")
    } finally {
      setRetryingOperationId(null)
    }
  }

  const markNonReplayable = async (operationId: string) => {
    const reason = await prompt({
      title: "Mark this Xero operation non-replayable?",
      description: `Why is this operation not safe to replay? The app will not send this one again. If you are about to raise a booking change's extra invoice by hand, mark every failed operation for that change first, then check Xero. An amount settled later on that change is billed on an invoice of its own or left to an officer, never added to the part you marked. ${MARK_STOPS_OTHER_AMOUNTS}`,
      inputLabel: "Reason",
      defaultValue: "Reviewed from Xero operations dashboard",
      confirmLabel: "Mark non-replayable",
    })
    if (reason === null) return
    setMarkingNonReplayableOperationId(operationId)
    clearActionError()
    onMessage("")
    try {
      const data = await postJson<{ message?: string }>(
        `/api/admin/xero/operations/${operationId}/mark-non-replayable`,
        { reason },
        "Failed to mark Xero operation non-replayable"
      )
      onMessage(data.message || "Xero operation marked non-replayable.")
      await fetchOperations()
      onRefreshDiagnostics()
    } catch (err) {
      failAction(err instanceof Error ? err.message : "Failed to mark Xero operation non-replayable")
    } finally {
      setMarkingNonReplayableOperationId(null)
    }
  }

  return { recoverReceipt, markNonReplayable }
}
