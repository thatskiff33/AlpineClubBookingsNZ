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
import { EXAMPLE_INVOICE_NUMBER, HAND_MADE_INVOICE_NUMBER_MAX } from "@/lib/xero-resolve-reversal-copy"

/** The invoice's number, or null: the officer gave the other answer. */
export type ResolveWithInvoiceAnswer = { reason: string; number: string | null }

export interface ResolveWithInvoiceRequest {
  title: string
  description: string
  /** The answers to choose between. Left out, only the number is asked. */
  choices?: readonly { gives: "number" | "other"; label: string; help: string }[]
  /** Under the number field. */
  numberHelp?: string
  submitLabel: string
  /** As `ResolveWithNoteRequest.submit`: null once recorded, or the route's refusal. */
  submit: (answer: ResolveWithInvoiceAnswer) => Promise<string | null>
}

/**
 * The one dialog in which "Resolve by hand" asks for an invoice's number: a
 * failed card refund's reversal (`resolve-with-reversal-dialog.tsx`), and an
 * invoice Xero never answered for (ALP-1198, `INV-INT-058`). It stays open while
 * the route checks, and shows a refusal in place, as the refund note's does.
 */
export function useResolveWithInvoiceDialog(): {
  openResolveWithInvoice: (request: ResolveWithInvoiceRequest) => void
  resolveWithInvoiceDialog: ReactNode
} {
  const [request, setRequest] = useState<ResolveWithInvoiceRequest | null>(null)
  const [answer, setAnswer] = useState<"number" | "other" | null>(null)
  const [invoiceNumber, setInvoiceNumber] = useState("")
  const [reason, setReason] = useState("")
  const [checking, setChecking] = useState(false)
  const [refusal, setRefusal] = useState<string | null>(null)
  const inFlight = useRef(false)
  const id = useId()

  const openResolveWithInvoice = useCallback((next: ResolveWithInvoiceRequest) => {
    setAnswer(next.choices && next.choices.length > 1 ? null : "number")
    setInvoiceNumber("")
    setReason("Checked in Xero")
    setRefusal(null)
    setChecking(false)
    setRequest(next)
  }, [])

  const trimmedReason = reason.trim()
  const answered = answer === "other" || (answer === "number" && offeredHandMadeNoteNumber(invoiceNumber) !== undefined)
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
      const refused = await request.submit({ number: answer === "number" ? invoiceNumber : null, reason: trimmedReason })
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

  const numberHelp = request?.numberHelp
  const refusalId = `${id}-refusal`
  const numberHelpId = `${id}-number-help`

  const resolveWithInvoiceDialog = (
    <Dialog open={request !== null} onOpenChange={(nextOpen) => { if (!nextOpen) close() }}>
      <DialogContent className="max-w-md" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{request?.title}</DialogTitle>
          <DialogDescription>{request?.description}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {!request?.choices ? null : (
            <fieldset className="space-y-2" disabled={checking}>
              <legend className="sr-only">{request.title}</legend>
              {request.choices.map(({ gives, label, help }) => (
                <div key={gives} className="flex items-start gap-2">
                  <Radio
                    id={`${id}-answer-${gives}`}
                    name={`${id}-answer`}
                    className="mt-0.5"
                    checked={answer === gives}
                    aria-describedby={`${id}-answer-${gives}-help`}
                    onChange={() => setAnswer(gives)}
                  />
                  <div className="space-y-0.5">
                    <Label htmlFor={`${id}-answer-${gives}`}>{label}</Label>
                    <p id={`${id}-answer-${gives}-help`} className="text-xs text-muted-foreground">{help}</p>
                  </div>
                </div>
              ))}
            </fieldset>
          )}
          {answer === "number" ? (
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
                aria-describedby={[numberHelp ? numberHelpId : "", refusal !== null ? refusalId : ""].filter(Boolean).join(" ") || undefined}
                onChange={(event) => setInvoiceNumber(event.target.value)}
                onKeyDown={onEnter}
              />
              {numberHelp ? <p id={numberHelpId} className="text-xs text-muted-foreground">{numberHelp}</p> : null}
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
            {checking ? "Checking…" : request?.submitLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )

  return { openResolveWithInvoice, resolveWithInvoiceDialog }
}
