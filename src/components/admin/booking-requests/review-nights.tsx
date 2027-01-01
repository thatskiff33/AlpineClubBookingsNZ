"use client";

import { UncoveredNightsList } from "@/components/uncovered-nights-list";
import type { SupervisionReviewCard } from "@/lib/adult-supervision-card";

/** What the notes box says of itself: some approvals are always given a reason (`INV-HOST-006`, `INV-HOST-060`). */
export function adminNotesLabel(card: SupervisionReviewCard | null): string {
  return card?.reasonRequired
    ? "Admin notes (required)"
    : "Admin notes (required to reject; optional for approval)";
}

/** Why a decision cannot go ahead with no notes, or null when it needs none. */
export function missingNotesRefusal(
  decision: "APPROVED" | "REJECTED",
  card: SupervisionReviewCard | null | undefined,
): string | null {
  if (decision === "REJECTED") return "Please add admin notes before rejecting so the member gets a reason.";
  if (card?.hostingPending) {
    return "Please add admin notes: approving also accepts guests with no adult member hosting them.";
  }
  return card?.reasonRequired ? "Please add admin notes saying why a child may stay with no adult on the nights listed." : null;
}

/**
 * The nights an officer is deciding on an open no-adult review (`INV-HOST-057`),
 * with the hosting rule's beside them when that review is open too: one card, one
 * decision.
 */
export function ReviewNights({ card }: { card: SupervisionReviewCard }) {
  return (
    <div
      className="space-y-3 rounded-md border border-warning-6 bg-warning-3 p-3 text-sm text-warning-11"
      data-testid="review-nights"
    >
      {card.uncoveredNights.length > 0 ? (
        <div>
          <p className="font-medium">No adult is staying with a child</p>
          <UncoveredNightsList className="mt-1" childNights={card.uncoveredNights} />
        </div>
      ) : (
        <p className="font-medium">Every night a child stays now has an adult who has agreed to come.</p>
      )}
      {card.hostingPending && (
        <div>
          <p className="font-medium">No adult member is hosting a non-member guest</p>
          <UncoveredNightsList className="mt-1" childNights={card.hostingNights} />
        </div>
      )}
      <p>
        {card.hostingPending
          ? "Approving decides both rules for the nights shown, and needs a reason."
          : card.uncoveredNights.length > 0
            ? `Approving covers the nights shown${card.reasonRequired ? ", and needs a reason" : ""}.`
            : "Approving closes the review."}
      </p>
    </div>
  );
}
