import type { ManualRefundTaskKind } from "@prisma/client";

/**
 * #4162 (owner decision 17 Oct 2026, `INV-ADDPAY-042`): THE OCCURRENCE-KEY
 * PREFIX of a bank refund to re-confirm - the open hand-back the nightly undo
 * of a voided bank-transfer refund note raises (`bank-refund-void-follow-up.ts`)
 * after taking that refund back out of the payment's records, so the
 * treasurer answers once whether the money went to the member. One per voided
 * note for the nightly undo, one per picked refund for a person's picks
 * (below): the key is the claim, so each undo happens once, and with the kind
 * it is the marker. A `CANCELLED_BOOKING_HAND_BACK`, so the previous app
 * version lists and completes it as an ordinary hand-back.
 *
 * Not a cancellation's own hand-back in the sense the readers below ask: the
 * money it owes was already promised (and once recorded) by the hand-back the
 * note recorded, so while it is open it is netted from refundable cash like an
 * edit's, its completion takes `lock(1)`, and it queues its own note (keyed
 * and sized on it), never the payment's one refund note.
 */
export const BANK_REFUND_VOID_FOLLOW_UP_KEY_PREFIX = "bank-refund-void:";

/** The one occurrence key of the nightly follow-up for one voided note on one payment (`INV-ADDPAY-042`). */
export function bankRefundVoidFollowUpOccurrenceKey(paymentId: string, creditNoteId: string): string {
  return `${BANK_REFUND_VOID_FOLLOW_UP_KEY_PREFIX}${paymentId}:${creditNoteId}`;
}

/**
 * #4162 final review (money A): the prefix every PICK's follow-up on one voided
 * note shares. A note may have recorded several refunds, so a person may pick
 * one refund at a time until the picks add up to the note's amount; each pick
 * is claimed under its own key, `<prefix><paymentId>:<creditNoteId>:<lineId>`.
 */
export function bankRefundVoidPickKeyPrefix(paymentId: string, creditNoteId: string): string {
  return `${bankRefundVoidFollowUpOccurrenceKey(paymentId, creditNoteId)}:`;
}

/** The occurrence key of a person's pick of one hand-back line for one voided note: the pick's claim. */
export function bankRefundVoidPickOccurrenceKey(paymentId: string, creditNoteId: string, lineId: string): string {
  return `${bankRefundVoidPickKeyPrefix(paymentId, creditNoteId)}${lineId}`;
}

/** Whether a follow-up's key is one the note's own void or retirement claimed on the payment, a pick's included. An undone one's is not (#5678). */
export function isBankRefundVoidKeyOfNote(occurrenceKey: string | null, paymentId: string, creditNoteId: string): boolean {
  if (occurrenceKey === null) return false;
  return occurrenceKey === bankRefundVoidFollowUpOccurrenceKey(paymentId, creditNoteId) || occurrenceKey.startsWith(bankRefundVoidPickKeyPrefix(paymentId, creditNoteId));
}

/** What marks a follow-up whose note's retirement was undone (#5678), after the note's own key. */
const UNDONE_KEY_MARK = "#undone:";

/**
 * #5678: the key an Undo leaves on a follow-up it closes. The claim belongs to
 * the note's retirement, and that no longer stands, so the note's own key (and
 * its picks') is free again: were it kept, retiring the note a second time
 * would read as already handled and leave the refund counted with no note.
 * Built on the NOTE's key even for a pick, since `<pick key>#...` would still
 * match the picks' prefix. The prefix stays, so it is still a follow-up.
 */
export function bankRefundVoidUndoneOccurrenceKey(paymentId: string, creditNoteId: string, taskId: string): string {
  return `${bankRefundVoidFollowUpOccurrenceKey(paymentId, creditNoteId)}${UNDONE_KEY_MARK}${taskId}`;
}

/** #5678: the note an undone follow-up's key names (`bankRefundVoidUndoneOccurrenceKey`), or null for any other key. */
export function undoneFollowUpCreditNoteId(occurrenceKey: string | null, paymentId: string): string | null {
  const prefix = `${BANK_REFUND_VOID_FOLLOW_UP_KEY_PREFIX}${paymentId}:`;
  if (!occurrenceKey?.startsWith(prefix)) return null;
  const mark = occurrenceKey.indexOf(UNDONE_KEY_MARK, prefix.length);
  return mark === -1 ? null : occurrenceKey.slice(prefix.length, mark);
}

/** #4162: is this task a bank refund to re-confirm after its note's void? The kind and the key prefix together. */
export function isBankRefundVoidFollowUpTask(task: {
  kind: ManualRefundTaskKind | string | null;
  occurrenceKey: string | null;
}): boolean {
  return (
    task.kind === "CANCELLED_BOOKING_HAND_BACK" &&
    (task.occurrenceKey?.startsWith(BANK_REFUND_VOID_FOLLOW_UP_KEY_PREFIX) ?? false)
  );
}

/** #4162: the follow-ups as a `ManualRefundTask` where fragment, in any status. */
export const BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE = {
  kind: "CANCELLED_BOOKING_HAND_BACK" satisfies ManualRefundTaskKind,
  occurrenceKey: { startsWith: BANK_REFUND_VOID_FOLLOW_UP_KEY_PREFIX },
} as const;
