/**
 * A CARD REFUND STILL OWED ON A ROW OF ITS OWN, raised by a person's decision and born dead (attempts spent, so the
 * runner never claims it): it stays in "Refunds owed" and on the dead card refund list until a later close pays it.
 * The key doubles as its Stripe key prefix and its metadata reason, so it is never another row's request. Two sources:
 *
 * - #4516 (M4c; owner decision of 2 Nov 2026, `INV-PAY-122`): what a part "Paid another way" close left STILL OWED,
 *   as the treasurer chose, keyed by the close's record.
 * - #5535 (owner decision of 24 Dec 2026, `INV-PAY-176`): the debt of a dashboard refund match undone after its card
 *   refund closed, keyed by the undone answer, so one answer can raise one.
 */
export const CARD_REFUND_STILL_OWED_RECOVERY_PREFIX = "card_refund_still_owed_";
/** A record's or an answer's id is a cuid, which has no hyphen, so this never starts a close record's id. */
const UNDONE_ANSWER = "answer-";
export function buildCardRefundStillOwedRecoveryKey(closeRecordId: string) {
  return `${CARD_REFUND_STILL_OWED_RECOVERY_PREFIX}${closeRecordId}`;
}
export function buildCardRefundOwedAfterUndoRecoveryKey(answerId: string) {
  return `${CARD_REFUND_STILL_OWED_RECOVERY_PREFIX}${UNDONE_ANSWER}${answerId}`;
}
export type CardRefundStillOwedSource = { kind: "part-close"; recordId: string } | { kind: "undone-answer"; answerId: string };
/** What raised a still-owed row: the part close or the undone answer; null for any other key. */
export function cardRefundStillOwedSource(key: string): CardRefundStillOwedSource | null {
  if (!key.startsWith(CARD_REFUND_STILL_OWED_RECOVERY_PREFIX)) return null;
  const id = key.slice(CARD_REFUND_STILL_OWED_RECOVERY_PREFIX.length);
  if (!id.startsWith(UNDONE_ANSWER)) return id.length > 0 ? { kind: "part-close", recordId: id } : null;
  return id.length > UNDONE_ANSWER.length ? { kind: "undone-answer", answerId: id.slice(UNDONE_ANSWER.length) } : null;
}
/** Its Stripe metadata reason (`bookingModificationRefundReasonForKeyPrefix`). */
export const CARD_REFUND_STILL_OWED_REASON = "card_refund_still_owed";
