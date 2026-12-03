"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useAdminAreaEditAccess, useAdminAreaViewAccess } from "@/hooks/use-admin-area-edit-access";
import { AdminViewOnlySectionBanner, ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { PolicyFeedback } from "@/components/admin/booking-policies/policy-feedback";
import { saveErrorMessage, saveRefusalFromResponse } from "@/hooks/use-section-edit-state";
import { Button } from "@/components/ui/button";
import { RetireMissingRefundNoteDialog } from "@/components/admin/retire-missing-refund-note-dialog";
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
      {missing.map((note) => <li key={`${note.paymentId}:${note.creditNoteId}:${note.role}`} className="flex items-center gap-3 text-sm">
        <span>{note.number ?? note.creditNoteId}: {note.recountOwed ? "retired, but its recount did not finish." : "Xero has no such note."}</span>
        {canEdit === true && <Button variant="outline" disabled={busy} onClick={() => setRetiring(note)}>{note.recountOwed ? "Finish recount" : "Retire"}</Button>}
      </li>)}
    </ul>}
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
