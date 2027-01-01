export function WaitlistOfferNotes({ reasons, officer }: { reasons?: string[]; officer: boolean }) {
  if (!reasons?.length) return null;
  return (
    <div className="space-y-1 whitespace-normal text-sm text-warning">
      <p className="font-medium">No offer at these lodges for now</p>
      <ul className="list-disc pl-5">
        {reasons.map(reason => <li key={reason}>{reason}</li>)}
      </ul>
      <p>{officer
        ? "The member keeps their place in the queue. Review the dates or the party with them."
        : "You keep your place in the queue. You can change your dates or ask a booking officer for help."}</p>
    </div>
  );
}
