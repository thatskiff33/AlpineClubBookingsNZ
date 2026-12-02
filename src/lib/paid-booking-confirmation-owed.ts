/**
 * #5433 (ST, CP-2; owner decision D1): the record, inside a card settle's own
 * transaction, that the member is owed their booking confirmation.
 *
 * The settle (`settleAndPostBookingReceipts`) writes it when its body returns
 * "paid", which only the fresh PAID claim does, for a card settle whose caller
 * sends the confirmation: last in the transaction, after every existing write,
 * so it commits or rolls back with the payment and moves nothing else. A
 * replayed settle that finds the booking already paid never reaches the claim
 * and writes none. The confirm-pending job's zero-balance confirmation (#5433
 * PR 4, CP-1) writes the same marker at its own PENDING to PAID claim, last in
 * that transaction. The delivery after the commit, and the sweep that sends
 * what that attempt never did, are `paid-booking-confirmation-notice.ts`.
 *
 * Its own small module, so the settlement imports the marker write alone and
 * none of the email code that delivers it.
 *
 * #5470: an officer who confirms pending guests may choose not to email the
 * member. That choice is stamped on the saved-card charge attempt row before
 * the card is charged (`recordPaidConfirmationChoice`), and the settle reads it
 * from the row of the intent it settles, so the officer's route and the Stripe
 * webhook, whichever settles first, record the same answer: no marker, and
 * `paidConfirmation: "withheld"` back to the caller. It stays on that charge
 * whatever happens to the officer's claim (a release, a timed-out call, a
 * recovery replay), and is cleared only when the payment passes to the member
 * (`handPaidConfirmationToMember`; lane decision on #5470, 2 Dec 2026).
 *
 * Locks (`INV-LOCK-001`): one read of the settled intent's row by its unique
 * intent id and one insert by primary key, under the locks the settle already
 * holds (lock(1), the lodge key, the member credit key; the zero-balance
 * confirmation's lock(1) and lodge key), with no provider call or settings
 * query (`INV-INT-003`); `ON CONFLICT DO NOTHING`, so no unique-key error can
 * abort the settle. The choice's stamp is one update by primary key inside the
 * officer's claim transaction, under its lock(1) and lodge key, which the
 * settle's lock(1) orders it against. Its clear (`handPaidConfirmationToMember`)
 * is one guarded update of one row, by primary key or unique intent id, inside
 * the write that hands the payment to the member: the saved-card answer's
 * record (under the Payment row lock, and the caller's lock(1) and lodge key on
 * a release), or, at a member's pay door, alone, as the only write that door
 * makes when it hands an intent back.
 */
import type { Prisma } from "@prisma/client";

import type { OwedNoticeKind } from "@/lib/owed-notice/kinds";
import { recordOwedNotices, recordOwedNoticesIfKeyable, type OwedNoticeInput, type OwedNoticeMarker } from "@/lib/owed-notice/store";
import { PAID_CONFIRMATION_WITHHELD, type BookingSettlementSource, type PaidConfirmationOwed } from "@/lib/payment-reconciliation-sources";
import { staleIntentAction } from "@/lib/stale-intent-action";

/** The owed confirmation's kind. Named for the email, not the payment, so the zero-balance and bank-transfer confirmations can join it. */
export const BOOKING_CONFIRMED_KIND: OwedNoticeKind = "booking-confirmed";

/**
 * #5470: stamp the officer's choice on the saved-card charge attempt the
 * officer's route is about to charge (or ask about, on a replay), inside its
 * claim transaction and before Stripe is called, so the settle that marks the
 * booking paid with this attempt's intent reads it whichever caller runs it.
 * Written on every attempt the route charges, so the latest officer's choice
 * replaces an earlier one on a replayed row.
 */
export async function recordPaidConfirmationChoice(
  tx: Pick<Prisma.TransactionClient, "paymentTransaction">,
  { attemptRowId, notifyMember }: { attemptRowId: string; notifyMember: boolean },
): Promise<void> {
  await tx.paymentTransaction.update({ where: { id: attemptRowId }, data: { paidConfirmationWithheld: !notifyMember } });
}

/**
 * #5470 (lane decision, 2 Dec 2026): the ONE writer that clears an officer's
 * "do not notify", so the member is sent their confirmation as usual. It holds
 * for the charge the officer started through a released claim, a timed-out
 * call and a recovery replay, none of which needs the member, and is cleared
 * only when the payment passes to the member, inside the write that does so:
 *
 * (a) the officer's intent now waits on the member (`intentAwaitsMember`: the
 *     card needs the member's authentication, or another card), recorded by
 *     `settleSavedCardChargeAttempt`;
 * (b) the member's own pay door (`create-payment-intent`, `payment-link-intent`)
 *     hands that intent to the member to complete.
 *
 * A guarded update of the one row named, so a row without the choice is not
 * written.
 */
export async function handPaidConfirmationToMember(
  tx: Pick<Prisma.TransactionClient, "paymentTransaction">,
  row: { id: string } | { stripePaymentIntentId: string },
): Promise<void> {
  await tx.paymentTransaction.updateMany({ where: { ...row, paidConfirmationWithheld: true }, data: { paidConfirmationWithheld: false } });
}

/**
 * #5470: the intent cannot capture until the member acts (`requires_action`,
 * `requires_payment_method`, `requires_confirmation`): the one reading of
 * case (a) and of the pay doors' case (b) above, on `staleIntentAction`'s
 * unpaid list. `processing` and `succeeded` need nothing from the member, so
 * an officer's "do not notify" holds on them.
 */
export function intentAwaitsMember(intent: { status: string }): boolean {
  return staleIntentAction(intent) === "reissue";
}

/** True when the row of the intent being settled carries an officer's "do not notify" (#5470). */
async function paidConfirmationWithheldFor(tx: Pick<Prisma.TransactionClient, "paymentTransaction">, paymentIntentId: string): Promise<boolean> {
  const row = await tx.paymentTransaction.findUnique({ where: { stripePaymentIntentId: paymentIntentId }, select: { paidConfirmationWithheld: true } });
  return row?.paidConfirmationWithheld === true;
}

/** The marker's input for one payment: one definition for the write and its pre-check. */
function paidConfirmationInput(bookingId: string, paidAt: Date): OwedNoticeInput {
  return { kind: BOOKING_CONFIRMED_KIND, subjectId: bookingId, eventAt: paidAt };
}

/**
 * Record the confirmation as owed, keyed by the booking and the moment it was
 * paid (`paidAt`, taken once inside the settle), and return the marker for the
 * delivery after the commit (`INV-SSOT-002`).
 */
export async function recordPaidBookingConfirmationOwed(
  tx: Pick<Prisma.TransactionClient, "owedNotice">,
  { bookingId, paidAt }: { bookingId: string; paidAt: Date },
): Promise<OwedNoticeMarker> {
  const [marker] = await recordOwedNotices(tx, [paidConfirmationInput(bookingId, paidAt)]);
  return marker!;
}

/**
 * The settle's last write (`settleAndPostBookingReceipts`), given what its body
 * returned: record the confirmation as owed, paid now, when the body returned
 * "paid" (only its fresh PAID claim does) for a card settle whose caller asked
 * for it (`owesPaidConfirmation`); otherwise write nothing. The result goes back
 * for the caller's delivery after the commit with `paidConfirmation`: the
 * marker; null when it was owed but the booking cannot key one (so the caller
 * sends it unkeyed); `"withheld"`, with nothing written, when the settled
 * intent's attempt row carries an officer's "do not notify" (#5470); absent
 * when none was owed, a caller that did not ask or an outcome that is not a
 * fresh "paid" (#5433 card recovery doors, fix round 1, item 3: "not asked"
 * and "cannot be keyed" are told apart, so a door that forgets the flag never
 * sends an unkeyed confirmation the sweep cannot see).
 */
export async function owePaidConfirmationAfterFreshClaim<R extends { outcome: string }>(
  tx: Pick<Prisma.TransactionClient, "owedNotice" | "paymentTransaction">,
  bookingId: string,
  settlement: BookingSettlementSource,
  result: R,
): Promise<R & { paidConfirmation?: PaidConfirmationOwed }> {
  if (result.outcome !== "paid" || settlement.kind !== "stripe" || settlement.owesPaidConfirmation !== true) return result;
  if (await paidConfirmationWithheldFor(tx, settlement.paymentIntentId)) return { ...result, paidConfirmation: PAID_CONFIRMATION_WITHHELD };
  return { ...result, paidConfirmation: await recordPaidConfirmationOwedUnlessUnkeyable(tx, bookingId) };
}

/**
 * Record the confirmation as owed, paid now, as the last write of the
 * transaction that made the booking paid, and return the marker; or, when the
 * booking cannot key one, an error log and null, with nothing written. The card
 * settle above and the confirm-pending job's zero-balance confirmation (#5433
 * PR 4, CP-1) both write through here.
 *
 * Round 1, item 1 (round 2, F3): the store throws on an input it cannot write,
 * and a throw here would roll back the payment (for a card, a captured one that
 * Stripe would retry for days). So the store's own rule is asked first, without
 * writing: an unwritable marker is an error log, and the transaction goes on.
 */
export async function recordPaidConfirmationOwedUnlessUnkeyable(
  tx: Pick<Prisma.TransactionClient, "owedNotice">,
  bookingId: string,
): Promise<OwedNoticeMarker | null> {
  const markers = await recordOwedNoticesIfKeyable(tx, [paidConfirmationInput(bookingId, new Date())], {
    message: "A paid booking cannot key an owed confirmation; the payment settles and no confirmation is recorded as owed",
    context: { bookingId },
  });
  return markers?.[0] ?? null;
}
