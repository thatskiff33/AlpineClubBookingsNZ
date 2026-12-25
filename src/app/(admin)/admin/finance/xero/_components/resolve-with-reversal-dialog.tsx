"use client"

import { useCallback, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Radio } from "@/components/ui/radio"
import { offeredHandMadeNoteNumber } from "@/lib/bank-refund-void-follow-up-copy"
import { XERO_OPERATION_REASON_MAX, XERO_OPERATION_REASON_MIN } from "@/lib/xero-operation-resolution"
import {
  EXAMPLE_INVOICE_NUMBER,
  HAND_MADE_INVOICE_NUMBER_MAX,
  resolveReversalAnswerCopy,
  resolveReversalQuestionContext,
} from "@/lib/xero-resolve-reversal-copy"

export type ResolveWithReversalAnswer = { reason: string } & ({ reversalInvoiceNumber: string } | { noReversalInvoiceMade: true })

export interface ResolveWithReversalRequest {
  /** The reversed amount, formatted for the club. */
  amountLabel: string
  /** An officer already said none was made: only the invoice's number is left to give. */
  saidNoneMade: boolean
  /** As `ResolveWithNoteRequest.submit`: null once recorded, or the route's refusal. */
  submit: (answer: ResolveWithReversalAnswer) => Promise<string | null>
}

/**
 * ALP-1102 (`INV-INT-054`): "Resolve by hand" on a failed card refund's
 * reversal asks whether its invoice was made in Xero, and for its number if it
 * was. It stays open while the route checks, and shows a refusal in place, as
 * the refund note's dialog does.
 */
export function useResolveWithReversalDialog(): {
  openResolveWithReversal: (request: ResolveWithReversalRequest) => void
  resolveWithReversalDialog: ReactNode
} {
  const [request, setRequest] = useState<ResolveWithReversalRequest | null>(null)
  const [answer, setAnswer] = useState<"made" | "none" | null>(null)
  const [invoiceNumber, setInvoiceNumber] = useState("")
  const [reason, setReason] = useState("")
  const [checking, setChecking] = useState(false)
  const [refusal, setRefusal] = useState<string | null>(null)
  const inFlight = useRef(false)
  const id = useId()

  const openResolveWithReversal = useCallback((next: ResolveWithReversalRequest) => {
    setAnswer(next.saidNoneMade ? "made" : null)
    setInvoiceNumber("")
    setReason("Checked in Xero")
    setRefusal(null)
    setChecking(false)
    setRequest(next)
  }, [])

  const trimmedReason = reason.trim()
  const answered = answer === "none" || (answer === "made" && offeredHandMadeNoteNumber(invoiceNumber) !== undefined)
  const ready = answered && trimmedReason.length >= XERO_OPERATION_REASON_MIN && !checking

  const close = () => {
    if (inFlight.current) return
    setRequest(null)
  }

  const submit = async () => {
    if (!request || !ready || inFlight.current) return
    inFlight.current = true
    setChecking(true)
    setRefusal(null)
    try {
      const refused = await request.submit(
        answer === "made" ? { reversalInvoiceNumber: invoiceNumber, reason: trimmedReason } : { noReversalInvoiceMade: true, reason: trimmedReason },
      )
      if (refused === null) {
        setRequest(null)
      } else {
        setRefusal(refused)
      }
    } finally {
      inFlight.current = false
      setChecking(false)
    }
  }

  const onEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault()
      void submit()
    }
  }

  const amount = request?.amountLabel ?? ""
  const copy = resolveReversalAnswerCopy(amount)
  const refusalId = `${id}-refusal`

  const resolveWithReversalDialog = (
    <Dialog open={request !== null} onOpenChange={(nextOpen) => { if (!nextOpen) close() }}>
      <DialogContent className="max-w-md" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Was this reversal invoice made in Xero?</DialogTitle>
          <DialogDescription>{resolveReversalQuestionContext(amount)}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <fieldset className="space-y-2" disabled={checking}>
            <legend className="sr-only">Was this reversal invoice made in Xero?</legend>
            {(request?.saidNoneMade ? (["made"] as const) : (["made", "none"] as const)).map((choice) => (
              <div key={choice} className="flex items-start gap-2">
                <Radio
                  id={`${id}-${choice}`}
                  name={`${id}-answer`}
                  className="mt-0.5"
                  checked={answer === choice}
                  aria-describedby={`${id}-${choice}-help`}
                  onChange={() => setAnswer(choice)}
                />
                <div className="space-y-0.5">
                  <Label htmlFor={`${id}-${choice}`}>{copy[choice].label}</Label>
                  <p id={`${id}-${choice}-help`} className="text-xs text-muted-foreground">{copy[choice].help}</p>
                </div>
              </div>
            ))}
          </fieldset>
          {answer === "made" ? (
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-number`}>Xero invoice number</Label>
              <Input
                id={`${id}-number`}
                required
                placeholder={EXAMPLE_INVOICE_NUMBER}
                maxLength={HAND_MADE_INVOICE_NUMBER_MAX}
                value={invoiceNumber}
                disabled={checking}
                aria-invalid={refusal !== null}
                aria-describedby={refusal !== null ? refusalId : undefined}
                onChange={(event) => setInvoiceNumber(event.target.value)}
                onKeyDown={onEnter}
              />
            </div>
          ) : null}
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-reason`}>Reason</Label>
            <Input
              id={`${id}-reason`}
              maxLength={XERO_OPERATION_REASON_MAX}
              value={reason}
              disabled={checking}
              onChange={(event) => setReason(event.target.value)}
              onKeyDown={onEnter}
            />
          </div>
          <div role="alert" id={refusalId} className="text-sm text-danger">
            {refusal}
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={checking} onClick={close}>Cancel</Button>
          <Button type="button" disabled={!ready} onClick={() => void submit()}>
            {checking ? "Checking…" : "Record the answer"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )

  return { openResolveWithReversal, resolveWithReversalDialog }
}
