"use client"

import { useCallback, type ReactNode } from "react"
import {
  replaceReversalQuestionContext,
  resolveReversalAnswerCopy,
  resolveReversalQuestionContext,
  reversalNumberHelp,
} from "@/lib/xero-resolve-reversal-copy"
import { useResolveWithInvoiceDialog } from "./resolve-with-invoice-dialog"

export type ResolveWithReversalAnswer = { reason: string } & ({ reversalInvoiceNumber: string } | { noReversalInvoiceMade: true })

export interface ResolveWithReversalRequest {
  /** The reversed amount, formatted for the club. */
  amountLabel: string
  /**
   * "whether-made": its number, or that none was made. "found-since": an
   * officer already said none was, so only the number is left to give.
   * "replacement": the one on record was voided, so only the number of the one
   * made in its place (ALP-1160).
   */
  asks: "whether-made" | "found-since" | "replacement"
  /** As `ResolveWithNoteRequest.submit`: null once recorded, or the route's refusal. */
  submit: (answer: ResolveWithReversalAnswer) => Promise<string | null>
}

/**
 * ALP-1102 (`INV-INT-054`): "Resolve by hand" on a failed card refund's
 * reversal asks whether its invoice was made in Xero, and for its number if it
 * was. "Record its replacement" asks here for the number alone.
 */
export function useResolveWithReversalDialog(): {
  openResolveWithReversal: (request: ResolveWithReversalRequest) => void
  resolveWithReversalDialog: ReactNode
} {
  const { openResolveWithInvoice, resolveWithInvoiceDialog } = useResolveWithInvoiceDialog()

  const openResolveWithReversal = useCallback(({ amountLabel, asks, submit }: ResolveWithReversalRequest) => {
    const { made, none } = resolveReversalAnswerCopy(amountLabel)
    openResolveWithInvoice({
      ...(asks === "replacement"
        ? { title: "Record the replacement invoice", description: replaceReversalQuestionContext(amountLabel), numberHelp: reversalNumberHelp(amountLabel), submitLabel: "Record the invoice" }
        : {
            title: "Was this reversal invoice made in Xero?",
            description: resolveReversalQuestionContext(amountLabel),
            choices: [{ gives: "number" as const, ...made }, ...(asks === "whether-made" ? [{ gives: "other" as const, ...none }] : [])],
            submitLabel: "Record the answer",
          }),
      submit: ({ number, reason }) => submit(number === null ? { noReversalInvoiceMade: true, reason } : { reversalInvoiceNumber: number, reason }),
    })
  }, [openResolveWithInvoice])

  return { openResolveWithReversal, resolveWithReversalDialog: resolveWithInvoiceDialog }
}
