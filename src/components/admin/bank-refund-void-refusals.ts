import { writeOutcomeSentence } from "@/hooks/refused-write";
import { unconfirmedServerWriteMessage, unverifiedWriteMessage } from "@/lib/unverified-write-copy";

/**
 * The sentences the Stuck States panel for voided bank refund notes shows when a
 * pick or an answer is refused or its outcome is unknown (#5347 step 13).
 *
 * Both routes (`bank-refund-voids/[id]/pick` and `.../answered`) write in one
 * transaction and revalidate pages after it commits, so a server fault, like a
 * dropped connection, may follow a saved pick or answer. Neither says it failed.
 * Each sends the officer to check first: a pick takes a bank refund out of the
 * payment's records and puts a refund to re-confirm on Money to settle, and an
 * answer is recorded once (a second one is refused), so neither repeats
 * harmfully, but the officer should know which happened.
 */

/** A refusal with no sentence of its own, as the panel has always worded it. */
export const BANK_REFUND_VOID_FAILED = "Could not record that.";

const PICKED = "the refund was taken back out of the payment's records";
const CHECK_PICK =
  "Reload this page, then check Money to settle for a refund to re-confirm on this booking, and the payment's records, before picking again.";
export const BANK_REFUND_PICK_UNCONFIRMED = unverifiedWriteMessage(PICKED, CHECK_PICK);
export const BANK_REFUND_PICK_SERVER_UNCONFIRMED = unconfirmedServerWriteMessage(PICKED, CHECK_PICK);

const ANSWERED = "your answer was recorded";
const CHECK_ANSWER = "Reload this page. If the note has left the list, the answer was recorded; check before recording it again.";
export const BANK_REFUND_ANSWER_UNCONFIRMED = unverifiedWriteMessage(ANSWERED, CHECK_ANSWER);
export const BANK_REFUND_ANSWER_SERVER_UNCONFIRMED = unconfirmedServerWriteMessage(ANSWERED, CHECK_ANSWER);

/** What a refused pick or answer shows: the shared write rule, with the busy 503 kept. */
export function bankRefundVoidRefusalSentence(mode: "pick" | "answer", status: number, body: unknown): string {
  return writeOutcomeSentence(status, body, {
    failed: BANK_REFUND_VOID_FAILED,
    unconfirmed: mode === "pick" ? BANK_REFUND_PICK_SERVER_UNCONFIRMED : BANK_REFUND_ANSWER_SERVER_UNCONFIRMED,
    contended: true,
  });
}
