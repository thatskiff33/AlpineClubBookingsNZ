"use client";

import { useClubTime } from "@/components/club-time-provider";

/** A waitlist entry stays where it is on approval, so room alone never makes it payable. */
const WAITLIST_NOTES: Partial<Record<string, string>> = {
  WAITLISTED:
    "This booking is on the waitlist, so no beds are held for it. Approving it does not give it any, and it stays on the waitlist. It can only be paid after the member accepts an offer, or an officer confirms it by hand.",
  WAITLIST_OFFERED:
    "This booking has a waitlist offer, but no beds are held for it. Approving it does not give it any or accept the offer. It can only be paid after the member accepts the offer, or an officer confirms it by hand.",
};

/** ALP-1283 (`INV-MOD-013`): what the officer needs to know before deciding a booking that holds no beds. */
export function NoBedsHeldNote({
  status,
  draftExpiresAt,
  nothingToPay = false,
}: {
  status: string;
  draftExpiresAt: string | null;
  /** ALP-1442: it owes nothing, so approving it leads to no payment (`isNoRoomReview`). */
  nothingToPay?: boolean;
}) {
  const clubTime = useClubTime();
  return (
    <div
      className="space-y-1 rounded-md border border-warning-6 bg-warning-3 p-3 text-sm text-warning-11"
      data-testid="review-no-beds"
    >
      <p>
        {nothingToPay
          ? "No beds are held for this booking, and approving it does not give it any."
          : WAITLIST_NOTES[status] ??
          "No beds are held for this booking. Approving it does not give it any, and it can only be paid if the lodge has room then."}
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
