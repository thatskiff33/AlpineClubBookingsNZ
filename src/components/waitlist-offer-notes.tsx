import type { WaitlistOfferBlock } from "@/lib/waitlist-offer-blocked";

/**
 * Why a waiting booking gets no offer at some or all of its lodges
 * (`INV-CAP-046`). Each lodge is named, so a lodge that is still open to them is
 * never taken to be blocked too.
 */
export function WaitlistOfferNotes({ block, officer }: { block: WaitlistOfferBlock | null | undefined; officer: boolean }) {
  if (!block) return null;
  return (
    <div className="space-y-1 whitespace-normal text-sm text-warning-11">
      <p className="font-medium">No offer for now at:</p>
      <ul className="list-disc pl-5">
        {block.reasons.map((reason) => (
          <li key={reason}>{reason}</li>
        ))}
      </ul>
      {block.otherLodgeOpen && (
        <p>{officer ? "The member can still be offered another lodge they chose." : "You can still be offered another lodge you chose."}</p>
      )}
      <p>
        {officer
          ? "The member keeps their place in the queue. Review the dates or the party with them."
          : "You keep your place in the queue. You can change your dates, or ask a booking officer for help."}
      </p>
    </div>
  );
}
