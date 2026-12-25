"use client"

import { AlertTriangle } from "lucide-react"
import { ViewOnlyActionButton } from "@/components/admin/view-only-action"
import {
  RESOLVE_REVERSAL_NOT_STATED_NOTICE,
  RESOLVE_REVERSAL_RECORD_LABEL,
  RESOLVE_REVERSAL_SAID_NONE_NOTICE,
  RESOLVE_REVERSAL_SAY_LABEL,
} from "@/lib/xero-resolve-reversal-copy"
import { ToneChip } from "./shared"
import type { XeroOperation } from "./types"

/**
 * ALP-1102 (`INV-INT-054`): under a failed card refund's reversal already
 * resolved by hand, while no invoice is on record for it. One that does not say
 * whether it was made asks; one said not to have been made can still take the
 * number of an invoice found since. Nothing under any other row.
 */
export function ResolvedReversalQuestion({ operation, canEdit, resolving, onResolve }: {
  operation: Pick<XeroOperation, "resolveReversalInvoiceAmountCents" | "reversalSaidNoneMade">
  canEdit: boolean | undefined
  resolving: boolean
  onResolve: () => void
}) {
  if (operation.resolveReversalInvoiceAmountCents === null) return null
  const saidNone = operation.reversalSaidNoneMade
  return (
    <div className="flex flex-wrap items-center gap-2">
      {saidNone ? null : <ToneChip tone="warning" icon={AlertTriangle}>Needs an answer</ToneChip>}
      <p className="text-xs text-muted-foreground">{saidNone ? RESOLVE_REVERSAL_SAID_NONE_NOTICE : RESOLVE_REVERSAL_NOT_STATED_NOTICE}</p>
      <ViewOnlyActionButton canEdit={canEdit} describeReason={false} variant="outline" size="sm" onClick={onResolve} disabled={resolving}>
        {resolving ? "Recording..." : saidNone ? RESOLVE_REVERSAL_RECORD_LABEL : RESOLVE_REVERSAL_SAY_LABEL}
      </ViewOnlyActionButton>
    </div>
  )
}
