"use client"

import { useState } from "react"
import { toast } from "sonner"

import { useClubFormat } from "@/components/club-format-provider"
import { fetchWithRecentAuth } from "@/components/confirm-its-you"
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
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { loadRefusalFromResponse, saveErrorMessage, saveRefusalFromResponse } from "@/hooks/use-section-edit-state"
import type { OpeningCreditPreview } from "@/lib/opening-credit-batch"
import { OPENING_CREDIT_CSV_MAX_CHARS } from "@/lib/opening-credit-csv"
import { unverifiedWriteMessage } from "@/lib/unverified-write-copy"
import { formatCents } from "@/lib/utils"

// The preview route needs Finance edit (`requireAdmin`, area finance, level edit).
const PREVIEW_FORBIDDEN =
  "Your admin role cannot preview opening credits. Finance edit access is required. Refresh the page to see the latest permissions."
const PREVIEW_FAILED = "The file could not be previewed"
const POST_UNVERIFIED = unverifiedWriteMessage(
  "the opening credits were posted",
  "Check the list of opening credit batches before posting again.",
)

type Preview = Omit<OpeningCreditPreview, "alreadyPosted"> & {
  alreadyPosted: { batchId: string; postedAt: string; reversedAt: string | null } | null
}

/**
 * The opening-credit import dialog (#4988, `INV-PAY-162`), split from
 * `OpeningCreditBatchesCard`: choose a CSV, show the server's preview and
 * total, and post it on one confirmation. Nothing is written until the
 * officer confirms the previewed total. The card remounts it (a fresh `key`)
 * each time Import is pressed, so every import starts empty.
 */
export function OpeningCreditImportDialog({
  open,
  onOpenChange,
  onPosted,
  when,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Refreshes the batches list: after a post, or when a post's outcome is unknown. */
  onPosted: () => Promise<void>
  when: (iso: string) => string
}) {
  const format = useClubFormat()
  const [csvText, setCsvText] = useState<string | null>(null)
  const [fileName, setFileName] = useState("")
  const [preview, setPreview] = useState<Preview | null>(null)
  const [busy, setBusy] = useState(false)
  const [dialogError, setDialogError] = useState("")

  function resetImport() {
    setCsvText(null)
    setFileName("")
    setPreview(null)
    setDialogError("")
  }

  async function chooseFile(input: HTMLInputElement) {
    resetImport()
    const file = input.files?.[0]
    if (!file) return
    // Empty the picker whatever the preview says: Safari fires no change event for
    // a file the picker still holds, so a corrected copy could not be chosen again.
    input.value = ""
    const refuse = (message: string) => {
      resetImport()
      setDialogError(message)
    }
    setBusy(true)
    try {
      const text = await file.text()
      if (text.length > OPENING_CREDIT_CSV_MAX_CHARS) {
        refuse("That file is too large for one opening-credit batch")
        return
      }
      setFileName(file.name)
      setCsvText(text)
      const response = await fetchWithRecentAuth("/api/admin/opening-credits/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ csvText: text }),
      })
      if (!response.ok) {
        // Preview writes nothing, so a bare 403 must not say a change was not saved.
        refuse((await loadRefusalFromResponse(response, PREVIEW_FAILED, PREVIEW_FORBIDDEN)).message)
        return
      }
      const body = (await response.json()) as Preview | null
      // A body without the rows is an unreadable reply too, never a render crash.
      if (!Array.isArray(body?.rows)) throw new Error("Malformed opening-credit preview")
      setPreview(body)
    } catch {
      refuse(PREVIEW_FAILED)
    } finally {
      setBusy(false)
    }
  }

  // The card's list reports its own failed read. A refresh that fails says
  // nothing about the post, so it never changes what the officer is told here.
  async function refreshBatches() {
    try {
      await onPosted()
    } catch {}
  }

  async function confirmImport() {
    if (!csvText || !preview?.batchKey) return
    setBusy(true)
    setDialogError("")
    try {
      const response = await fetchWithRecentAuth("/api/admin/opening-credits/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ csvText, batchKey: preview.batchKey, totalCents: preview.totalCents }),
      }).catch(() => null)
      if (response === null) {
        // A dropped connection leaves the outcome unknown, so refresh the list and
        // say so. Posting again is safe: the server posts one file once.
        setDialogError(POST_UNVERIFIED)
        await refreshBatches()
        return
      }
      if (!response.ok) {
        setDialogError(saveErrorMessage(await saveRefusalFromResponse(response, "The batch could not be posted"), "The batch could not be posted"))
        return
      }
      toast.success(`Posted ${preview.matchedCount} opening credits totalling ${formatCents(preview.totalCents, format)}`)
      onOpenChange(false)
      resetImport()
      await refreshBatches()
    } finally {
      setBusy(false)
    }
  }

  const canPost = preview !== null && preview.batchKey !== null && preview.alreadyPosted === null && !busy

  return (
  <Dialog open={open} onOpenChange={(open) => (busy ? null : onOpenChange(open))}>
    <DialogContent className="max-w-3xl">
      <DialogHeader>
        <DialogTitle>Import opening credits</DialogTitle>
        <DialogDescription>
          One row per member: a Member ID or Email column, an Amount such as 25.50 (or Amount Cents), and an optional
          Description. Every row must match a member before the batch can be posted.
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="opening-credit-file">CSV file</Label>
          <Input
            id="opening-credit-file"
            type="file"
            accept=".csv,text/csv"
            disabled={busy}
            onChange={(event) => void chooseFile(event.currentTarget)}
          />
          {fileName ? <p className="text-xs text-muted-foreground">{fileName}</p> : null}
        </div>
        {dialogError ? (
          <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {dialogError}
          </p>
        ) : null}
        {preview ? (
          <div className="space-y-3">
            <dl className="grid grid-cols-3 gap-3 text-sm">
              <div>
                <dt className="text-muted-foreground">Matched members</dt>
                <dd className="font-medium">{preview.matchedCount}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Rows to fix</dt>
                <dd className="font-medium">{preview.errorCount}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Total to post</dt>
                <dd className="font-medium">{formatCents(preview.totalCents, format)}</dd>
              </div>
            </dl>
            {preview.skippedZeroRows > 0 ? (
              <p className="text-xs text-muted-foreground">
                {preview.skippedZeroRows} row{preview.skippedZeroRows === 1 ? "" : "s"} with a zero amount
                {preview.skippedZeroRows === 1 ? " was" : " were"} skipped.
              </p>
            ) : null}
            {preview.alreadyPosted ? (
              <p role="status" className="rounded-md bg-warning-3 px-3 py-2 text-sm text-warning-11">
                This file was already posted on {when(preview.alreadyPosted.postedAt)}
                {preview.alreadyPosted.reversedAt ? " and later reversed" : ""}. The same file can only post
                once; to post these credits again, change the file (such as its descriptions) so it becomes a new
                batch.
              </p>
            ) : null}
            <div className="max-h-80 overflow-auto rounded-md border">
              <Table>
                <TableHeader className="sticky top-0 bg-muted">
                  <TableRow>
                    <TableHead>Line</TableHead>
                    <TableHead>Member</TableHead>
                    <TableHead className="text-right">Amount</TableHead>
                    <TableHead>Description</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {preview.rows.map((row) => (
                    <TableRow key={row.lineNumber} className="align-top">
                      <TableCell>{row.lineNumber}</TableCell>
                      <TableCell>
                        {row.memberName ? (
                          <>
                            <span className="font-medium">{row.memberName}</span>
                            <span className="block text-xs text-muted-foreground">{row.memberEmail}</span>
                          </>
                        ) : (
                          <span className="text-muted-foreground">Unmatched</span>
                        )}
                        {row.errors.map((message) => (
                          <span key={message} className="block text-xs text-destructive">
                            Line {row.lineNumber} {message}
                          </span>
                        ))}
                      </TableCell>
                      <TableCell className="text-right">
                        {row.amountCents === null ? "—" : formatCents(row.amountCents, format)}
                      </TableCell>
                      <TableCell>{row.description}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>
        ) : null}
      </div>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button disabled={!canPost} onClick={() => void confirmImport()}>
          {preview && preview.batchKey
            ? `Post ${formatCents(preview.totalCents, format)} to ${preview.matchedCount} member${preview.matchedCount === 1 ? "" : "s"}`
            : "Post opening credits"}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
  )
}
