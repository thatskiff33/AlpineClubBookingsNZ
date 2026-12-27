"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useClubFormat } from "@/components/club-format-provider";
import { formatCents } from "@/lib/utils";
import { saveErrorMessage, saveRefusalFromResponse } from "@/hooks/use-section-edit-state";
import { fetchWithRecentAuth } from "@/components/confirm-its-you";
import type { MissingRefundNote } from "@/lib/xero-missing-refund-note";

const endpoint = "/api/admin/xero/refund-notes/retire-not-found";

export function RetireMissingRefundNoteDialog({ bookingId, note, onClose, onRetired }: {
  bookingId: string; note: MissingRefundNote; onClose: () => void; onRetired: (message: string) => void;
}) {
  const format = useClubFormat();
  const [organisation, setOrganisation] = useState<{ organisationName: string; tenantId: string } | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  useEffect(() => {
    let disposed = false;
    async function load() {
      try {
        const response = await fetch(endpoint);
        if (!response.ok) throw await saveRefusalFromResponse(response, "Could not read the Xero organisation.");
        const result = await response.json();
        if (!disposed) setOrganisation(result);
      } catch (cause) {
        if (!disposed) setError(saveErrorMessage(cause, "Could not read the Xero organisation. Close and reopen this dialog to retry."));
      }
    }
    void load();
    return () => { disposed = true; };
  }, []);
  async function retire() {
    if (!confirmed || !organisation || inFlight.current) return;
    inFlight.current = true; setBusy(true); setError("");
    try {
      // Retiring asks for a fresh sign-in; the confirm dialog proves it and the request is sent again.
      const response = await fetchWithRecentAuth(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        bookingId, paymentId: note.paymentId, creditNoteId: note.creditNoteId, role: note.role, confirmed: true, confirmedTenantId: organisation.tenantId,
      }) });
      if (!response.ok) throw await saveRefusalFromResponse(response, "Retirement could not finish. Retry to finish the recount.");
      const result = await response.json();
      onRetired(result.message);
    } catch (cause) {
      setError(saveErrorMessage(cause, "Retirement could not finish. Retry to check its status and finish the recount."));
    } finally { inFlight.current = false; setBusy(false); }
  }
  return <Dialog open onOpenChange={(open) => { if (!open && !inFlight.current) onClose(); }}>
    <DialogContent className="max-w-md" showCloseButton={false}>
      <DialogHeader>
        <DialogTitle>{note.recountOwed ? "Finish retiring this refund note?" : "Retire missing refund note?"}</DialogTitle>
        <DialogDescription>
          {note.number ?? note.creditNoteId} — {note.role === "REFUND_CREDIT_NOTE" ? "Payment refund note" : "Refund request note"}.
          {" "}Counted amount: {note.countedCents === null ? "not recorded" : formatCents(note.countedCents, format)}.
          {note.recountOwed
            ? " This link is already retired, but its recount did not finish. Confirming reads the note from Xero once more and finishes the recount."
            : " This retires the app's link and recounts the refunded total and refund-note cover as for a voided note. A later sync cannot restore the link. If the connected organisation holds the note after all, Finance can use Undo retirement."}
        </DialogDescription>
      </DialogHeader>
      <div role="alert" className="text-sm text-destructive">{error}</div>
      {organisation ? <div className="flex items-start gap-2">
        <Checkbox id="confirm-refund-note-organisation" checked={confirmed} disabled={busy} onCheckedChange={(value) => setConfirmed(value === true)} />
        <Label htmlFor="confirm-refund-note-organisation" className="leading-normal">Xero is connected to {organisation.organisationName}, the club&apos;s organisation, and this note is not in it.</Label>
      </div> : <p className="text-sm">{error ? "The organisation must be read before you can confirm." : "Reading the connected Xero organisation…"}</p>}
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
        <Button disabled={!confirmed || !organisation || busy} onClick={() => void retire()}>{busy ? "Retiring…" : note.recountOwed ? "Finish recount" : "Retire link"}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
