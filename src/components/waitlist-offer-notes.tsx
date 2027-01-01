import type { WaitlistOfferBlock } from "@/lib/waitlist-offer-blocked";
import { WAITLIST_REFUSAL_NEXT_STEP } from "@/lib/waitlist-refusal-wording";

/**
 * Why a waiting booking gets no offer at some or all of its lodges
 * (`INV-CAP-046`). Each lodge is named, so a lodge that is still open to them is
 * never taken to be blocked too.
 */
export function WaitlistOfferNotes({
  block,
  officer,
  paused,
}: {
  block: WaitlistOfferBlock | null | undefined;
  officer: boolean;
  /** "No emails" pauses every offer, so no other lodge is held out. */
  paused: boolean;
}) {
  if (!block) return null;
  return (
    <div className="space-y-1 whitespace-normal text-sm text-warning-11">
      <p className="font-medium">No offer for now at:</p>
      <ul className="list-disc pl-5">
        {block.reasons.map((reason) => (
          <li key={reason}>{reason}</li>
        ))}
      </ul>
      {block.otherLodgeOpen && !paused && (
        <p>{officer ? "Any other lodge they are waiting for may still offer them a place." : "Any other lodge you are waiting for may still offer you a place."}</p>
      )}
      <p>
        {officer
          ? "The member keeps their place in the queue. A booking officer can change the dates or the party for them."
          : WAITLIST_REFUSAL_NEXT_STEP}
      </p>
    </div>
  );
}
