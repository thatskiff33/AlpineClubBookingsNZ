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
 * Neither the reloaded list nor Money to settle proves on its own that a pick
 * landed, so the sentence uses both. A saved pick reverses the refund's line, so
 * the refund is no longer offered and the note leaves the list with its last pick.
 * But a note also leaves when the nightly follow-up defers it, matches it or finds
 * it a duplicate, or when another officer deals with it, and an earlier pick for
 * the same note leaves the same kind of item on Money to settle. A deferred note
 * that still needs a pick comes back.
 *
 * #6010 (`INV-ADDPAY-069`): `cardAnswer` is the card refund notes' own answer
 * (`card-refund-voids/[id]/answer`), in one transaction with the new note it
 * queues, and refused a second time, so it too is safe to look for and repeat.
 */

/** A refusal with no sentence of its own, as the panel has always worded it. */
const FAILED = "Could not record that.";

export const BANK_REFUND_VOID_WRITES: Record<"pick" | "answer" | "cardAnswer", WriteWording> = {
  pick: {
    failed: FAILED,
    outcome: "the refund was taken back out of the payment's records",
    check:
      "Reload this page before picking again. If the note has left the list, or that refund is no longer offered for it, look on Money to settle for a refund to re-confirm on this booking. If it is not there, this pick may not have been recorded, and the note comes back here if it still needs one.",
    contended: true,
  },
  answer: {
    failed: FAILED,
    outcome: "your answer was recorded",
    check:
      "Copy what you typed first, because reloading clears it. Then reload this page before recording it again: if the note has left the list, it no longer needs an answer here.",
    contended: true,
  },
  cardAnswer: {
    failed: FAILED,
    outcome: "your answer was recorded",
    check:
      "Copy what you typed first, because reloading clears it. Then reload this page before answering again: if the note has left the list, it no longer needs an answer. Do not make a credit note in Xero until you have checked.",
    contended: true,
  },
};
