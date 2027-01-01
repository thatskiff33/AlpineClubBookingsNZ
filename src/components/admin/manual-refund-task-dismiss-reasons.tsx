"use client";

import { useId, useState } from "react";
import { toast } from "sonner";

import { fetchWithRecentAuth } from "@/components/confirm-its-you";
import { contendedWriteRefusalSentence } from "@/hooks/refused-write";
import { useClubFormat } from "@/components/club-format-provider";
import { ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Radio } from "@/components/ui/radio";
import { Textarea } from "@/components/ui/textarea";
import { HAND_BACK_DISMISS_REASON_COPY, memberDeclinedWords, type HandBackDismissReason } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { MANUAL_PAYMENT_NOTE_MAX } from "@/lib/manual-payment-note";
import { formatCents } from "@/lib/utils";

/** What pressing the confirm button does, named for the reason chosen. */
const CONFIRM_LABEL: Readonly<Record<Exclude<HandBackDismissReason, "club-keeps">, string>> = {
  "paid-another-way": "Record as paid back",
  "raised-in-error": "Cancel the refund",
  "never-arrived": "Cancel the refund",
  "not-now": "Leave it open",
};

/**
 * #5355 (`INV-PAY-175`, owner decisions of 14 and 15 Nov 2026 on #4516): THE FOUR-WAY DISMISS of a real bank or cash
 * hand-back. The row offers it only when the server's own rule does (`dismissReasons` in the payload, from
 * `handBackDismissReasons`), listing just the reasons that rule offers this task. Each needs a note; "already paid
 * another way" also asks how the money went back, as that answer is recorded exactly as Mark paid back records it.
 * The server checks the reason again under its locks, so a stale screen is refused rather than trusted.
 */
export function ManualRefundTaskDismissReasons({
  task,
  canEdit,
  onDone,
}: {
  task: { id: string; amountCents: number | null; memberName: string; dismissReasons?: HandBackDismissReason[]; refundRequestHandBack?: boolean; heldRefundHandBack?: boolean };
  /** The finance area's edit access, as `ViewOnlyActionButton` takes it (unknown while it loads). */
  canEdit: boolean | undefined;
  onDone: () => Promise<void> | void;
}) {
  const format = useClubFormat();
  const noteId = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState<HandBackDismissReason | null>(null);
  const [inCash, setInCash] = useState<boolean | null>(null);
  const [note, setNote] = useState("");
  const reasons = task.dismissReasons ?? [];
  // #5740: an approved appeal's refund the member declined is cancelled, not kept, so that one choice reads differently.
  const declined = memberDeclinedWords(task.refundRequestHandBack === true && task.heldRefundHandBack !== true);
  if (reasons.length === 0) return null;

  function start() {
    setReason(null);
    setInCash(null);
    setNote("");
    setOpen(true);
  }

  async function submit() {
    if (!reason) return;
    setBusy(true);
    try {
      const response = await fetchWithRecentAuth(`/api/admin/payments/manual-refund-tasks/${task.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          resolution: "dismissed", confirmed: true, note: note.trim(), dismissReason: reason,
          ...(reason === "paid-another-way" ? { handedBackInCash: inCash } : {}),
        }),
      });
      const data = (await response.json().catch(() => null)) as { error?: string; message?: string } | null;
      if (!response.ok) {
        toast.error(contendedWriteRefusalSentence(response.status, data, "Could not record this refund."));
      } else {
        toast.success(data?.message ?? "Done.");
        setOpen(false);
      }
    } catch {
      // A lost answer may hide a write that landed: the reload shows which, and the server never records one twice.
      toast.error("Could not reach the server. Reload to see whether this refund was recorded.");
    } finally {
      setBusy(false);
      await onDone();
    }
  }

  const ready = reason !== null && note.trim().length > 0 && (reason !== "paid-another-way" || inCash !== null);
  return (
    <>
      <ViewOnlyActionButton canEdit={canEdit} type="button" variant="ghost" onClick={start}>
        Dismiss
      </ViewOnlyActionButton>
      <Dialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {task.amountCents === null
                ? `Why is the refund for ${task.memberName} being dismissed?`
                : `Why is the ${formatCents(task.amountCents, format)} refund for ${task.memberName} being dismissed?`}
            </DialogTitle>
            <DialogDescription>
              Each answer is recorded as what it is. Nothing is sent through Stripe or Xero from here.
            </DialogDescription>
          </DialogHeader>
          <fieldset className="space-y-2" data-testid="manual-refund-task-dismiss-reasons">
            <legend className="text-sm font-medium">Reason</legend>
            {reasons.map((value) => {
              const id = `${noteId}-${value}`;
              const words = value === "club-keeps" ? declined : HAND_BACK_DISMISS_REASON_COPY[value];
              return (
                <label key={value} htmlFor={id} className="flex gap-2 rounded-md border border-border p-2 text-sm">
                  <Radio id={id} name={`${noteId}-reason`} className="mt-0.5" checked={reason === value} disabled={busy}
                    onChange={() => setReason(value)} />
                  <span>
                    <span className="block font-medium">{words.label}</span>
                    <span className="block text-xs text-muted-foreground">{words.description}</span>
                  </span>
                </label>
              );
            })}
          </fieldset>
          {reason === "paid-another-way" ? (
            <fieldset className="space-y-2" data-testid="manual-refund-task-dismiss-paid-way">
              <legend className="text-sm font-medium">How did it go back?</legend>
              {([["bank", false, "By bank transfer"], ["cash", true, "In cash"]] as const).map(([key, cash, label]) => (
                <label key={key} htmlFor={`${noteId}-${key}`} className="flex items-center gap-2 text-sm">
                  <Radio id={`${noteId}-${key}`} name={`${noteId}-way`} checked={inCash === cash} disabled={busy} onChange={() => setInCash(cash)} />
                  {label}
                </label>
              ))}
            </fieldset>
          ) : null}
          <div className="space-y-2">
            <Label htmlFor={noteId}>Note (required)</Label>
            <Textarea id={noteId} value={note} maxLength={MANUAL_PAYMENT_NOTE_MAX} disabled={busy} onChange={(event) => setNote(event.target.value)} />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
            <Button type="button" onClick={() => void submit()} disabled={busy || !ready}>
              {reason === null ? "Choose a reason" : reason === "club-keeps" ? declined.confirm : CONFIRM_LABEL[reason]}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
