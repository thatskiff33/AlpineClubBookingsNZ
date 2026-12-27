"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useAdminAreaEditAccess, useAdminAreaViewAccess } from "@/hooks/use-admin-area-edit-access";
import { AdminViewOnlySectionBanner, ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { PolicyFeedback } from "@/components/admin/booking-policies/policy-feedback";
import { saveErrorMessage, saveRefusalFromResponse } from "@/hooks/use-section-edit-state";
import { Button } from "@/components/ui/button";
import { RetireMissingRefundNoteDialog } from "@/components/admin/retire-missing-refund-note-dialog";
import { UndoRetiredRefundNoteDialog } from "@/components/admin/undo-retired-refund-note-dialog";
import type { RetiredRefundNote } from "@/lib/xero-sync-now";
import type { MissingRefundNote } from "@/lib/xero-missing-refund-note";

const SYNC_FALLBACK = "Sync could not finish. It is safe to retry.";

type Scope = { scope: "member" | "booking"; id: string } | { scope: "club" };

export function XeroSyncNowButton({ target, onSynced, renderViewOnlyBanner = true }: { target: Scope; onSynced?: () => void | Promise<void>; renderViewOnlyBanner?: boolean }) {
  const canEdit = useAdminAreaEditAccess("finance");
  const canView = useAdminAreaViewAccess("finance");
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [missing, setMissing] = useState<MissingRefundNote[]>([]);
  const [retired, setRetired] = useState<RetiredRefundNote[]>([]);
  const [undoing, setUndoing] = useState<RetiredRefundNote | null>(null);
  const [retiring, setRetiring] = useState<MissingRefundNote | null>(null);
  async function sync() {
    if (canEdit !== true || busy) return;
    setBusy(true); setError(""); setSuccess("");
    try {
      const response = await fetch("/api/admin/xero/sync-now", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(target),
      });
      if (!response.ok) throw await saveRefusalFromResponse(response, SYNC_FALLBACK);
      const result = await response.json();
      setMissing(result.missingRefundNotes ?? []);
      setRetired(result.retiredRefundNotes ?? []);
      setSuccess(result.message);
      await onSynced?.();
      router.refresh();
    } catch (cause) {
      setError(saveErrorMessage(cause, SYNC_FALLBACK));
    } finally { setBusy(false); }
  }
  if (canView !== true) return null;
  return <section className="space-y-2" aria-label="Sync from Xero">
    {renderViewOnlyBanner && <AdminViewOnlySectionBanner canEdit={canEdit}>Finance edit access is required to sync.</AdminViewOnlySectionBanner>}
    <PolicyFeedback error={error} success={success} onClearError={() => setError("")} onClearSuccess={() => setSuccess("")} />
    <ViewOnlyActionButton canEdit={canEdit} describeReason={false} variant="outline" disabled={busy} onClick={() => void sync()}>
      {busy ? "Syncing from Xero…" : target.scope === "club" ? "Sync everything from Xero now" : "Sync from Xero now"}
    </ViewOnlyActionButton>
    {target.scope === "booking" && missing.length > 0 && <ul className="space-y-2">
      {missing.map((note) => <li key={`${note.paymentId}:${note.creditNoteId}:${note.role}`} className="flex flex-wrap items-center gap-3 text-sm">
        <span>{note.number ?? note.creditNoteId}: {note.recountOwed ? "retired, but its recount did not finish." : "Xero has no such note."}</span>
        {canEdit === true && <Button variant="outline" disabled={busy} onClick={() => setRetiring(note)}>{note.recountOwed ? "Finish recount" : "Retire"}</Button>}
      </li>)}
    </ul>}
    {target.scope === "booking" && retired.length > 0 && <ul className="space-y-2" aria-label="Retired refund notes">
      {retired.map((note) => <li key={note.linkId} className="flex flex-wrap items-center gap-3 text-sm">
        <span className="min-w-0 break-words">{note.number ?? "Refund note with no number"}: retired here. Undo checks the connected Xero organisation.</span>
        <ViewOnlyActionButton canEdit={canEdit} describeReason={false} variant="outline" disabled={busy} onClick={() => setUndoing(note)}>Undo retirement</ViewOnlyActionButton>
      </li>)}
    </ul>}
    {undoing && <UndoRetiredRefundNoteDialog key={undoing.linkId} target={{ linkId: undoing.linkId }} number={undoing.number} amountCents={undoing.countedCents}
      onClose={() => setUndoing(null)} onUndone={(message) => {
        setRetired((notes) => notes.filter((note) => note.linkId !== undoing.linkId));
        setMissing((notes) => notes.filter((note) => note.creditNoteId !== undoing.creditNoteId));
        setUndoing(null); setSuccess(message); router.refresh();
        void Promise.resolve(onSynced?.()).catch(() => setError("The retirement was undone. Refresh the page to see the updated totals."));
      }} />}
    {target.scope === "booking" && retiring && canEdit === true && <RetireMissingRefundNoteDialog
      key={`${retiring.creditNoteId}:${retiring.role}`} bookingId={target.id} note={retiring} onClose={() => setRetiring(null)}
      onRetired={(message) => {
        setMissing((notes) => notes.filter((note) => note !== retiring));
        setRetiring(null); setSuccess(message); router.refresh();
        void Promise.resolve(onSynced?.()).catch(() => setError("The link was retired. Refresh the page to see the updated totals."));
      }}
    />}
  </section>;
}
