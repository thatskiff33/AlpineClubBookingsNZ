"use client";

import { useEffect, useId, useRef, useState } from "react";
import { AdminViewOnlySectionBanner, ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { useClubFormat } from "@/components/club-format-provider";
import { fetchWithRecentAuth } from "@/components/confirm-its-you";
import { FocusedActionError } from "@/components/focused-action-error";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { sendWrite } from "@/hooks/refused-write";
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access";
import { saveErrorMessage, saveRefusalFromResponse } from "@/hooks/use-section-edit-state";
import { MANUAL_PAYMENT_NOTE_MAX } from "@/lib/manual-payment-note";
import { formatCents } from "@/lib/utils";

const UNKNOWN = "The undo could not be confirmed. Check the note and refund list before trying again.";

/** One confirmation for every entry point. The server resolves the note from its link or open item. */
export function UndoRetiredRefundNoteDialog({ target, number, amountCents, onClose, onUndone }: {
  target: { linkId: string } | { taskId: string };
  number: string | null;
  amountCents: number | null;
  onClose: () => void;
  onUndone: (message: string) => void;
}) {
  const canEdit = useAdminAreaEditAccess("finance");
  const format = useClubFormat();
  const confirmId = useId();
  const reasonId = useId();
  const errorId = useId();
  const [organisation, setOrganisation] = useState<{ organisationName: string; tenantId: string } | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attention, setAttention] = useState(0);
  const inFlight = useRef(false);
  useEffect(() => {
    let disposed = false;
    async function load() {
      try {
        const response = await fetch("/api/admin/xero/refund-notes/retire-not-found");
        if (!response.ok) throw await saveRefusalFromResponse(response, "Could not read the connected Xero organisation.");
        const result = await response.json();
        if (typeof result?.tenantId !== "string" || !result.tenantId || typeof result?.organisationName !== "string") throw new Error("Invalid organisation reply");
        if (!disposed) setOrganisation(result);
      } catch (cause) {
        if (!disposed) setError(saveErrorMessage(cause, "Could not read the Xero organisation. Close and reopen this dialog to retry."));
      }
    }
    void load();
    return () => { disposed = true; };
  }, []);

  async function undo() {
    if (canEdit !== true || !organisation || !confirmed || !reason.trim() || inFlight.current) return;
    inFlight.current = true; setBusy(true); setError("");
    try {
      const reply = await sendWrite(() => fetchWithRecentAuth("/api/admin/xero/refund-notes/undo-retirement", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...target, tenantId: organisation.tenantId, reason: reason.trim() }),
      }), { failed: "Could not undo this retirement.", outcome: "undoing the retirement", check: "Check the note and refund list before trying again." });
      if (!reply.ok) {
        setError(reply.message); setAttention((count) => count + 1); return;
      }
      if (typeof reply.body.message !== "string" || !reply.body.message.trim()) {
        setError(UNKNOWN); setAttention((count) => count + 1); return;
      }
      onUndone(reply.body.message);
    } finally { inFlight.current = false; setBusy(false); }
  }

  return <Dialog open onOpenChange={(open) => { if (!open && !inFlight.current) onClose(); }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg" showCloseButton={false}>
      <DialogHeader>
        <DialogTitle>Undo retiring credit note {number ?? "with no number"}?</DialogTitle>
        <DialogDescription>The app reads the note from Xero first. Nothing changes unless it is live and matches this payment&apos;s contact, amount and currency.</DialogDescription>
      </DialogHeader>
      <AdminViewOnlySectionBanner canEdit={canEdit}>Finance edit access is required to undo a retirement.</AdminViewOnlySectionBanner>
      <ul className="list-disc space-y-1 pl-5 text-sm">
        {/* An item is about one refund, a link about the whole note: several refunds can share one. */}
        <li>{"taskId" in target && amountCents !== null
          ? `The ${formatCents(amountCents, format)} refund counts again with this note, once.`
          : `This note counts again for ${amountCents === null ? "what it refunded" : `the ${formatCents(amountCents, format)} it refunded`}, once.`}</li>
        <li>The payment&apos;s refunded total is recounted.</li>
        <li>Any open &quot;Refund to re-confirm&quot; item for it is closed for you.</li>
        <li>No money is sent and no new credit note is made.</li>
      </ul>
      {organisation ? <div className="flex items-start gap-2">
        <Checkbox id={confirmId} checked={confirmed} disabled={busy} onCheckedChange={(value) => setConfirmed(value === true)} />
        <Label htmlFor={confirmId} className="leading-normal">Xero is connected to {organisation.organisationName}, the club&apos;s organisation, and this note is in it.</Label>
      </div> : <p className="text-sm">{error ? "The organisation must be read before you can confirm." : "Reading the connected Xero organisation…"}</p>}
      <div className="space-y-2">
        <Label htmlFor={reasonId}>Why are you undoing it? (required)</Label>
        <Textarea id={reasonId} value={reason} required maxLength={MANUAL_PAYMENT_NOTE_MAX} disabled={busy}
          placeholder="For example: Xero was connected to the wrong organisation when it was retired"
          onChange={(event) => setReason(event.target.value)} />
      </div>
      <FocusedActionError id={errorId} error={error} attentionKey={attention} />
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
        <ViewOnlyActionButton canEdit={canEdit} describeReason={false} disabled={busy || !organisation || !confirmed || !reason.trim()} onClick={() => void undo()}>
          {busy ? "Undoing…" : "Undo retirement"}
        </ViewOnlyActionButton>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
