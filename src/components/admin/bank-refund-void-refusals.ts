import type { WriteWording } from "@/hooks/refused-write";

/**
 * What the Stuck States panel for voided bank refund notes says when a pick or an
 * answer is refused or its outcome is unknown (#5347 step 13), for `sendWrite`.
 *
 * Both routes (`bank-refund-voids/[id]/pick` and `.../answered`) write in one
 * transaction and revalidate pages after it commits, so a server fault, like a
 * dropped connection or a reply that cannot be read, may follow a saved pick or
 * answer. Neither says it failed, and neither repeats harmfully: a refund picked
 * once is no longer a live line to pick, and a second answer is refused.
 *
 * The reloaded list is what shows whether a pick landed. A saved pick reverses
 * the refund's line, so the refund is no longer offered, and the note leaves the
 * list with its last pick. Money to settle cannot show it on its own: an earlier
 * pick for the same note leaves the same kind of item there. Another officer may
 * have answered the note, so a note that has gone proves an answer, not whose.
 */

/** A refusal with no sentence of its own, as the panel has always worded it. */
const FAILED = "Could not record that.";

export const BANK_REFUND_VOID_WRITES: Record<"pick" | "answer", WriteWording> = {
  pick: {
    failed: FAILED,
    outcome: "the refund was taken back out of the payment's records",
    check:
      "Reload this page before picking again. If the note has left the list, or that refund is no longer offered for it, the pick was recorded: finish the job on Money to settle, where the refund waits to be re-confirmed.",
    contended: true,
  },
  answer: {
    failed: FAILED,
    outcome: "your answer was recorded",
    check:
      "Copy what you typed first, because reloading clears it. Then reload this page before recording it again: if the note has left the list, an answer was recorded, by you or by another officer.",
    contended: true,
  },
};
