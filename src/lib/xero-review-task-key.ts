import { asRecord, readString } from "@/lib/xero-json";

/**
 * #3791: the key parts that scope a modification credit note to ONE review
 * task. Two reviews of one edit each settle their own share against the same
 * `BookingModification`, so an anchor-and-amount key would fold two equal
 * shares into one note. The amount stays in every key (`INV-MOD-058`); this
 * adds the task beside it, and nothing at all where there is no task, so every
 * key written before it is unchanged.
 */
/**
 * #3809: the scope of an edit's second invoice-allocated note - applied credit
 * given back beside a card or bank refund's note on the same edit. Not a review
 * task; it rides the same slot so the enqueue's own-key dedupe, the builder's
 * keys and the operator retry need nothing new.
 */
export const APPLIED_CREDIT_GIVE_BACK_NOTE_SCOPE = "applied-credit-give-back";

/** The give-back note's scope, nested under a caller's own where it has one. */
export function giveBackNoteScope(reviewTaskId: string | null | undefined): string {
  return reviewTaskId ? `${reviewTaskId}:${APPLIED_CREDIT_GIVE_BACK_NOTE_SCOPE}` : APPLIED_CREDIT_GIVE_BACK_NOTE_SCOPE;
}

/** Whether a scope is a give-back note's (`giveBackNoteScope`). */
export function isGiveBackNoteScope(scope: string | null | undefined): boolean {
  return scope === APPLIED_CREDIT_GIVE_BACK_NOTE_SCOPE || Boolean(scope?.endsWith(`:${APPLIED_CREDIT_GIVE_BACK_NOTE_SCOPE}`));
}

/**
 * #3954 (owner decision 10 Oct 2026, "Auto credit note", `INV-PAY-120`): the
 * scope of a reduction's invoice-correction note for the part of its
 * unpaid-ask offset the primary invoice had already billed. Rides the same
 * slot as the give-back's, for the same reasons; only an edit's own
 * settlement raises it, so it is never nested under a review task.
 */
export const UNPAID_ASK_BILLED_OFFSET_NOTE_SCOPE = "unpaid-ask-billed-offset";

/** Whether a scope is a billed-offset note's (`UNPAID_ASK_BILLED_OFFSET_NOTE_SCOPE`). */
export function isUnpaidAskBilledOffsetNoteScope(scope: string | null | undefined): boolean {
  return scope === UNPAID_ASK_BILLED_OFFSET_NOTE_SCOPE;
}

/**
 * #5204 (`INV-PAY-167`): the scope of the note that clears the cents an
 * overpayment return reopened on an invoice no other note answers - a captured
 * booking's, or a cancelled one whose own clearing note came first. One per
 * restoration row, so a rerun finds its own note by key and an equal amount
 * never folds two returns together.
 */
const CASH_CREDIT_RETURN_NOTE_SCOPE = "cash-credit-return";

export function cashReturnNoteScope(restorationCreditId: string): string {
  return `${CASH_CREDIT_RETURN_NOTE_SCOPE}:${restorationCreditId}`;
}

/** Whether a scope is an overpayment return's clearing note's (`cashReturnNoteScope`). */
export function isCashReturnNoteScope(scope: string | null | undefined): boolean {
  return Boolean(scope?.startsWith(`${CASH_CREDIT_RETURN_NOTE_SCOPE}:`));
}

/**
 * THE RULE for which scope a modification credit note honours, shared by its
 * enqueue and its builder so their keys cannot part: any scope on an edit's
 * anchor, and on a booking's only an overpayment return's. A booking-anchored
 * note with any other scope is the booking's own clearing note.
 */
export function honouredNoteScope(
  bookingModificationId: string | null | undefined,
  scope: string | null | undefined,
): string | undefined {
  if (!scope) return undefined;
  return bookingModificationId || isCashReturnNoteScope(scope) ? scope : undefined;
}

export function reviewTaskKeyParts(reviewTaskId: string | null | undefined): string[] {
  return reviewTaskId ? ["review-task", reviewTaskId] : [];
}

/**
 * The review task a queued modification credit note was scoped to, read raw
 * from its payload: both shapes it takes (queued, and as the builder rewrote it)
 * carry it under one key, as the operator retry reads it too.
 */
export function queuedReviewTaskId(operation: { requestPayload: unknown }): string | undefined {
  return readString(asRecord(operation.requestPayload)?.reviewTaskId) ?? undefined;
}

/**
 * The scope a modification credit note's LINK records (`metadata.reviewTaskId`,
 * written by `createXeroCreditNoteForModification` for a scoped note), or
 * undefined for an edit's own note.
 */
export function linkReviewTaskId(link: { metadata: unknown }): string | undefined {
  return readString(asRecord(link.metadata)?.reviewTaskId) ?? undefined;
}
