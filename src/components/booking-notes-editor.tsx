"use client";

import { useState } from "react";
import { bookingWrite } from "@/components/booking-control-refusals";
import { Button } from "@/components/ui/button";
import { sendWrite, type RefusalAudience } from "@/hooks/refused-write";

export function BookingNotesEditor({
  bookingId,
  initialNotes,
  canEdit,
  audience,
}: {
  bookingId: string;
  initialNotes: string;
  canEdit: boolean;
  /** Who reads a refusal here (#5347): the member, or an officer acting for them. */
  audience: RefusalAudience;
}) {
  const [notes, setNotes] = useState(initialNotes);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  const hasChanged = notes !== initialNotes;

  async function handleSave() {
    setSaving(true);
    setError("");
    setSaved(false);
    const reply = await sendWrite(
      () =>
        fetch(`/api/bookings/${bookingId}/notes`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ notes }),
        }),
      bookingWrite(audience, "notes"),
    );
    setSaving(false);
    if (!reply.ok) {
      setError(reply.message);
      return;
    }
    setSaved(true);
    setTimeout(() => setSaved(false), 3000);
  }

  if (!canEdit) {
    return <p className="text-muted-foreground">{initialNotes || "No notes"}</p>;
  }

  return (
    <div className="space-y-3">
      <textarea
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
        maxLength={500}
        rows={3}
        className="w-full rounded-md border border-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-info-7 focus:border-transparent resize-none"
        placeholder="Add notes about this booking..."
      />
      <div className="flex items-center justify-between">
        <span className="text-xs text-muted-foreground">
          {notes.length}/500 characters
        </span>
        <div className="flex items-center gap-2">
          {error && <span className="text-xs text-danger-11">{error}</span>}
          {saved && <span className="text-xs text-success-11">Saved</span>}
          <Button
            size="sm"
            onClick={handleSave}
            disabled={saving || !hasChanged}
          >
            {saving ? "Saving..." : "Save Notes"}
          </Button>
        </div>
      </div>
    </div>
  );
}
