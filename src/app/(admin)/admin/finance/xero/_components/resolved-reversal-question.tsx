"use client"

import type { ReactNode } from "react"
import { AlertTriangle } from "lucide-react"
import { REPLACE_REVERSAL_NOTICE, RESOLVE_REVERSAL_NOT_STATED_NOTICE, RESOLVE_REVERSAL_SAID_NONE_NOTICE } from "@/lib/xero-resolve-reversal-copy"
import { ToneChip } from "./shared"
import type { XeroOperation } from "./types"

/**
 * ALP-1102 (`INV-INT-054`): under a failed card refund's reversal already
 * resolved by hand, while no invoice is on record for it. One that does not say
 * whether it was made asks; one said not to have been made can still take the
 * number of an invoice found since. Nothing under any other row. `children` is
 * the button, which the panel renders beside the banner that explains it.
 */
export function ResolvedReversalQuestion({ operation, children }: {
  operation: Pick<XeroOperation, "resolveReversalInvoiceAmountCents" | "reversalSaidNoneMade">
  children: ReactNode
}) {
  if (operation.resolveReversalInvoiceAmountCents === null) return null
  const saidNone = operation.reversalSaidNoneMade
  return (
    <div className="flex flex-wrap items-center gap-2">
      {saidNone ? null : <ToneChip tone="warning" icon={AlertTriangle}>Needs an answer</ToneChip>}
      <p className="text-xs text-muted-foreground">{saidNone ? RESOLVE_REVERSAL_SAID_NONE_NOTICE : RESOLVE_REVERSAL_NOT_STATED_NOTICE}</p>
      {children}
    </div>
  )
}

/**
 * ALP-1160 (`INV-INT-054`): under a failed card refund's reversal, failed or
 * finished, resolved or not, once every invoice on record for it was voided or
 * deleted in Xero. An officer who made another there records it here. Nothing
 * under any other row; `children` is the button, as above.
 */
export function VoidedReversalNotice({ operation, children }: {
  operation: Pick<XeroOperation, "replaceReversalInvoiceAmountCents">
  children: ReactNode
}) {
  if (operation.replaceReversalInvoiceAmountCents === null) return null
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p className="text-xs text-muted-foreground">{REPLACE_REVERSAL_NOTICE}</p>
      {children}
    </div>
  )
}

/**
 * ALP-1198 (`INV-INT-028`): under a member credit's note resolved before the
 * app asked for its number, which it still waits for. Nothing under any other
 * row; `children` is the button, as above.
 */
export function ResolvedCreditNoteQuestion({ operation, children }: {
  operation: Pick<XeroOperation, "resolveCreditNoteBacksCredit">
  children: ReactNode
}) {
  if (!operation.resolveCreditNoteBacksCredit) return null
  return (
    <div className="flex flex-wrap items-center gap-2">
      <ToneChip tone="warning" icon={AlertTriangle}>Needs an answer</ToneChip>
      <p className="text-xs text-muted-foreground">The app does not know this credit note&apos;s number, so it cannot use that note when the credit is spent.</p>
      {children}
    </div>
  )
}
