/**
 * M6b (#4518, `INV-MONEY-058`): the journal's half of an organiser child's refund debt. Its one caller is
 * `reserveOrganiserChildRefund` in `organiser-child-refund.ts`, the one writer of the row, so no door can owe the
 * refund without posting it.
 */
import type { MemberMoneyOrigin, PaymentRecoveryOperation, Prisma } from "@prisma/client";
import { cardRefundObligationOfRecoveryKey, postRefundObligation, type BookingJournalContext } from "@/lib/member-money/doors";

/**
 * How the door's debt posts to the member-money journal. The context is resolved
 * before the caller's transaction (`INV-LOCK-004`).
 */
export type OrganiserChildRefundPosting = {
  journal: BookingJournalContext;
  origin: MemberMoneyOrigin;
  actorMemberId: string | null;
  /** An approved appeal gives back beyond the policy, so its goodwill posts in the same batch. */
  concession?: boolean;
};

/** The R05 of one child refund debt, under the scope its own key names (one map, `INV-SSOT`). */
export async function postOrganiserChildRefundObligation(
  db: Prisma.TransactionClient,
  debt: PaymentRecoveryOperation,
  { journal, origin, actorMemberId, concession }: OrganiserChildRefundPosting,
): Promise<void> {
  const owed = cardRefundObligationOfRecoveryKey(debt);
  if (owed?.kind !== "door") throw new Error(`Organiser child refund key ${debt.idempotencyKey} names no debt`);
  await postRefundObligation(db, journal, {
    bookingId: debt.bookingId,
    scope: owed.ref.scope,
    id: owed.ref.id,
    amountCents: debt.amountCents,
    origin,
    actorMemberId,
    debtorRead: "booking-row",
    concession,
  });
}
