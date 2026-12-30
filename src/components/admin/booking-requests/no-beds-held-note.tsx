"use client";

import { useClubTime } from "@/components/club-time-provider";

/** ALP-1283 (`INV-MOD-013`): what the officer needs to know before deciding a booking that holds no beds. */
export function NoBedsHeldNote({ status, draftExpiresAt }: { status: string; draftExpiresAt: string | null }) {
  const clubTime = useClubTime();
  return (
    <div
      className="space-y-1 rounded-md border border-warning-6 bg-warning-3 p-3 text-sm text-warning-11"
      data-testid="review-no-beds"
    >
      <p>
        No beds are held for this booking. Approving it does not give it any, and
        it can only be paid if the lodge has room then.
      </p>
      {status === "DRAFT" && draftExpiresAt && (
        <p>
          This draft is deleted after{" "}
          {clubTime.instantDateTime(new Date(draftExpiresAt))} unless it has
          been paid by then, even if nobody has decided it.
        </p>
      )}
    </div>
  );
}
