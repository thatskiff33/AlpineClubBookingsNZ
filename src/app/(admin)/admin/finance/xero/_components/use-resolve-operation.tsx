"use client"

import type { ReactNode } from "react"
import type { PromptOptions } from "@/components/confirm-dialog"
import type { ActionFailure } from "@/hooks/use-action-failure"
import { useClubFormat } from "@/components/club-format-provider"
import { formatCents } from "@/lib/utils"
import { RESOLVE_EXTRA_INVOICE_ANSWERS, resolveInvoiceNumberHelp, resolveInvoiceQuestionContext } from "@/lib/xero-resolve-invoice-copy"
import { postJson } from "./api"
import { resolveDialogDescription } from "./resolve-dialog-copy"
import { useResolveWithInvoiceDialog } from "./resolve-with-invoice-dialog"
import { useResolveWithNoteDialog } from "./resolve-with-note-dialog"
import { useResolveWithReversalDialog, type ResolveWithReversalAnswer, type ResolveWithReversalRequest } from "./resolve-with-reversal-dialog"
import type { XeroOperation } from "./types"

/**
 * The Xero operations panel's "Resolve (fixed in Xero)" action (#3635), with
 * #4421's refund credit note branch: a row the route will refuse says why
 * before anything is typed; a refund credit note the app never raised is
 * resolved with the number of the note made in Xero, through a dialog that
 * stays open while the route checks it; a failed card refund's reversal asks
 * whether its invoice was made (ALP-1102); an invoice Xero never answered for
 * asks which it is (ALP-1198); every other row asks only for a
 * reason. "Record its replacement" gives the number of the invoice made in
 * place of a voided reversal (ALP-1160). Its own module so the panel stays within its file-size budget.
 */
export function useResolveOperation(input: {
  prompt: (options: PromptOptions) => Promise<string | null>
  failAction: ActionFailure["fail"]
  clearActionError: ActionFailure["clear"]
  onMessage: (message: string) => void
  setResolvingOperationId: (operationId: string | null) => void
  fetchOperations: () => Promise<void>
  onRefreshDiagnostics: () => void
}): { resolveOperation: (operation: XeroOperation) => Promise<void>; recordReplacement: (operation: XeroOperation) => void; resolveDialogs: ReactNode } {
  const { prompt, failAction, clearActionError, onMessage, setResolvingOperationId, fetchOperations, onRefreshDiagnostics } = input
  const { openResolveWithNote, resolveWithNoteDialog } = useResolveWithNoteDialog()
  const { openResolveWithReversal, resolveWithReversalDialog } = useResolveWithReversalDialog()
  const { openResolveWithInvoice, resolveWithInvoiceDialog } = useResolveWithInvoiceDialog()
  const clubFormat = useClubFormat()

  /** Sends one resolve; resolves to the route's refusal, or null once it is marked. */
  const send = async (operationId: string, body: { reason: string; creditNoteNumber?: string } | { reason: string; invoiceNumber: string } | { reason: string; billedAnotherWay: true } | (ResolveWithReversalAnswer & { operationUpdatedAt: string })): Promise<string | null> => {
    setResolvingOperationId(operationId)
    clearActionError()
    onMessage("")
    try {
      const data = await postJson<{ message?: string }>(
        `/api/admin/xero/operations/${operationId}/resolve`,
        body,
        "Failed to resolve Xero operation"
      )
      onMessage(data.message || "Xero operation marked resolved.")
      await fetchOperations()
      onRefreshDiagnostics()
      return null
    } catch (err) {
      return err instanceof Error ? err.message : "Failed to resolve Xero operation"
    } finally {
      setResolvingOperationId(null)
    }
  }

  const openReversal = (operation: XeroOperation, amountCents: number, asks: ResolveWithReversalRequest["asks"]) =>
    openResolveWithReversal({
      amountLabel: formatCents(amountCents, clubFormat),
      asks,
      submit: (answer) => send(operation.id, { ...answer, operationUpdatedAt: operation.updatedAt }),
    })

  /** Its own way in, on finished rows too: what refuses a resolve does not refuse this. */
  const recordReplacement = (operation: XeroOperation) => {
    if (operation.replaceReversalInvoiceAmountCents !== null) openReversal(operation, operation.replaceReversalInvoiceAmountCents, "replacement")
  }

  const resolveOperation = async (operation: XeroOperation) => {
    // #4421: a row the route will refuse says why before anything is typed.
    if (operation.resolveRefusal) {
      onMessage("")
      failAction(operation.resolveRefusal)
      return
    }
    // #4421: the route checks and records the note while the dialog stays
    // open, and a refusal is shown in the dialog.
    if (operation.resolveAsksCreditNoteNumber) {
      openResolveWithNote({
        amountLabel: operation.resolveCreditNoteAmountCents === null ? null : formatCents(operation.resolveCreditNoteAmountCents, clubFormat),
        backsCredit: operation.resolveCreditNoteBacksCredit,
        submit: (answer) => send(operation.id, answer),
      })
      return
    }
    if (operation.resolveReversalInvoiceAmountCents !== null) {
      openReversal(operation, operation.resolveReversalInvoiceAmountCents, operation.reversalSaidNoneMade ? "found-since" : "whether-made")
      return
    }
    // ALP-1198: which invoice this is, checked and linked by the route.
    const ask = operation.resolveInvoiceAsk
    if (ask) {
      const amount = operation.resolveInvoiceAmountCents === null ? null : formatCents(operation.resolveInvoiceAmountCents, clubFormat)
      const numberHelp = resolveInvoiceNumberHelp(amount)
      openResolveWithInvoice({
        title: ask === "booking" ? "Which invoice is this booking's?" : "Where was this change billed?",
        description: resolveInvoiceQuestionContext(ask, amount),
        ...(ask === "booking"
          ? { numberHelp }
          : {
              choices: [
                { gives: "number", label: RESOLVE_EXTRA_INVOICE_ANSWERS.found.label, help: numberHelp },
                { gives: "other", ...RESOLVE_EXTRA_INVOICE_ANSWERS["another-way"] },
              ],
            }),
        submitLabel: "Record the answer",
        submit: ({ number, reason }) => send(operation.id, number === null ? { billedAnotherWay: true, reason } : { invoiceNumber: number, reason }),
      })
      return
    }
    const reason = await prompt({
      title: "Resolve this Xero operation?",
      description: resolveDialogDescription(operation.entityType),
      inputLabel: "Reason",
      defaultValue: "Resolved manually in Xero",
      confirmLabel: "Resolve",
    })
    if (reason === null) return
    const refused = await send(operation.id, { reason })
    if (refused !== null) failAction(refused)
  }

  return { resolveOperation, recordReplacement, resolveDialogs: <>{resolveWithNoteDialog}{resolveWithReversalDialog}{resolveWithInvoiceDialog}</> }
}
