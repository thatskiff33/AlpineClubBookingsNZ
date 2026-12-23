/**
 * The resolve dialog's text. A credit note's adds the owner's rule (#6010,
 * 24 Dec 2026): a voided card refund note is never replaced by the app itself,
 * even one resolved here; an officer is asked on Stuck States.
 * Its own module so both resolve dialogs (#4421) read it without a cycle.
 */
export function resolveDialogDescription(entityType: string): string {
  const base = "How was this resolved in Xero? This drops it off the active failure list."
  return entityType === "CREDIT_NOTE"
    ? `${base} If you later void a card refund's credit note in Xero, the app does not make another by itself: the refund goes on Stuck States for an officer to answer.`
    : base
}
