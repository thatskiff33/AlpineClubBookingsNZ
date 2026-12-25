"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { FocusedActionError } from "@/components/focused-action-error";
import { useConfirm } from "@/components/confirm-dialog";
import { bookingWrite } from "@/components/booking-control-refusals";
import { sendWrite, type RefusalAudience } from "@/hooks/refused-write";
import { jsonObjectOrNull } from "@/lib/api-error-message";

type DeleteBookingMode = "draft" | "cancelled";

type DeleteBlocker = { code: string; label: string; count: number };

/** What a refused delete lists as in the way, or nothing. */
function deleteBlockers(body: unknown): DeleteBlocker[] {
  const blockers = jsonObjectOrNull(body)?.blockers;
  return Array.isArray(blockers) ? blockers : [];
}

export function DeleteBookingButton({
  bookingId,
  mode,
  returnHref,
  audience,
}: {
  bookingId: string;
  mode: DeleteBookingMode;
  returnHref: string;
  /** Who reads a refusal (#5347): the member, or a Full Admin acting for them. */
  audience: RefusalAudience;
}) {
  const router = useRouter();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  // A repeat of the same refusal must still take focus, so it is read again.
  const [attempt, setAttempt] = useState(0);
  const [blockers, setBlockers] = useState<DeleteBlocker[]>([]);
  const [deleting, setDeleting] = useState(false);
  const { confirm, confirmDialog } = useConfirm();
  const requiresReason = mode === "cancelled";

  async function handleDelete() {
    setError(null);
    setBlockers([]);
    setAttempt((n) => n + 1);

    if (requiresReason && reason.trim().length < 3) {
      setError("Enter a deletion reason.");
      return;
    }

    if (
      mode === "draft" &&
      !(await confirm({
        title: "Delete this draft booking?",
        confirmLabel: "Delete",
        destructive: true,
      }))
    ) {
      return;
    }

    setDeleting(true);
    const reply = await sendWrite(
      () =>
        fetch(`/api/bookings/${bookingId}`, {
          method: "DELETE",
          headers: requiresReason ? { "Content-Type": "application/json" } : undefined,
          body: requiresReason ? JSON.stringify({ reason }) : undefined,
        }),
      bookingWrite(audience, mode === "draft" ? "deleteDraft" : "deleteCancelled"),
    );
    if (reply.ok) {
      router.push(returnHref);
      router.refresh();
    } else {
      setError(reply.message);
      setBlockers(deleteBlockers(reply.body));
    }
    setDeleting(false);
  }

  return (
    <div className="space-y-3 rounded-md border border-danger-6 bg-danger-3 p-4">
      {confirmDialog}
      {requiresReason ? (
        <div className="space-y-1">
          <label
            htmlFor="delete-booking-reason"
            className="text-sm font-medium text-danger-11"
          >
            Deletion reason
          </label>
          <textarea
            id="delete-booking-reason"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            className="min-h-20 w-full rounded-md border border-danger-6 bg-card px-3 py-2 text-sm shadow-sm"
            maxLength={500}
          />
        </div>
      ) : null}

      <FocusedActionError
        id={`delete-booking-${bookingId}-error`}
        error={error ?? ""}
        attentionKey={attempt}
      />
      {blockers.length > 0 ? (
        <ul className="space-y-1 text-sm text-danger-11">
          {blockers.map((blocker) => (
            <li key={blocker.code}>
              {blocker.label} ({blocker.count})
            </li>
          ))}
        </ul>
      ) : null}

      <Button
        type="button"
        variant="destructive"
        size="sm"
        onClick={handleDelete}
        disabled={deleting || (requiresReason && reason.trim().length < 3)}
      >
        <Trash2 className="mr-2 h-4 w-4" />
        {deleting
          ? "Deleting..."
          : mode === "draft"
            ? "Delete Draft"
            : "Delete Cancelled Booking"}
      </Button>
    </div>
  );
}
