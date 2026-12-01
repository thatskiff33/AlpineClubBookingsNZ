import type { Prisma } from "@prisma/client";
import { cardRefundOperationUnmadeCents, isOwedCardRefundOperation, OPEN_CARD_REFUND_OPERATION_WHERE } from "../../open-card-refund-owed";
import { formatCentsPlain } from "../../utils";
import { lockMemberMoneyPayment, readMemberMoneyApplicationState } from "./application-read";
import { eventPosted } from "./booking-journal-read";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { memberMoneyEventKeys, type MemberMoneyEventKey } from "./keys";
import { refundFamily, refundFamilyOpenCents, refundObligationChain } from "./refund-family";
import { resolveCardRefundObligation } from "./refund-obligation-map";
import { withdrawRefundObligationPart } from "./refund-obligations";

/**
 * #5268 review: A DEAD CARD REFUND ROW'S DEBT, LOWERED WITH THE ROW (`INV-PAY-169`). The developer's repair lowers
 * what a given-up card refund row still has to send: procedure A by the part of a superseded charge that already went
 * back by other refunds, procedure B by all of it when it closes a row that owes nothing. The row's refund debt (R05)
 * was posted once, at its face, when its first slice reserved, and is never resized; report v3 (`JOURNAL_REFUND_PAYABLE`)
 * counts an open row whose debt is live at what it has not made. So the same cents leave the debt here, in the
 * repair's transaction and after its claim: Dr RP, Cr AR, paying the family's live tip, as a reduced hand-back's part
 * withdrawal does (`withdrawRefundObligationPart`). Both sides of the comparison then drop by the same cents, and a
 * later "Paid another way" close pays (R14) exactly what is left.
 *
 * Decided before anything is written, from what the journal holds under the Payment row the caller already holds
 * (after `lock(1)`, `INV-LOCK-002`). The debtor is read plainly: no booking row is taken after the Payment row.
 * - The journal is inactive, the booking's R01 is not in it, the row maps to no debt, or the debt is not live:
 *   nothing to lower, and the comparison does not count the row either.
 * - An open reservation on the debt is a send in flight or one a crash stranded: refused, so that the reservation
 *   reconciliation (`pnpm run member-money:refund-reservations`) answers or releases it first.
 * - The debt's open cents are not what the booking's open card refund rows on it have still to make
 *   (`cardRefundOperationUnmadeCents`, the figure report v3 counts): the journal already disagrees with the rows, and
 *   the nightly money check (`INV-PAY-166`) reports it. Refused, so the repair never writes over a difference it
 *   cannot explain. Where they agree, lowering both by the same cents keeps them agreeing.
 * Decided before the row's claim, because the claim changes the rows it compares; `post` then writes it after the
 * claim, in the same transaction under the same locks, so nothing it read can move between. A dry run never calls it.
 */

type Db = Prisma.TransactionClient;

export type CardRefundRepairDebtLowering =
  | { kind: "not-in-journal" }
  | { kind: "lower"; obligationKey: MemberMoneyEventKey; openCents: number; cents: number; eventKey: MemberMoneyEventKey; post: () => Promise<void> }
  | { kind: "refuse"; reason: string };

export async function planDeadCardRefundDebtLowering(tx: Db, context: BookingJournalContext, input: {
  /** The dead row, as read under its locks. */
  row: { id: string; type: string; idempotencyKey: string; bookingId: string; paymentIntentId: string; amountCents: number };
  /** What explains the lowering, for its event's name (`memberMoneyEventKeys.cardRefundRepairLowered`). */
  explainedBy: readonly string[];
  /** How much less the row has to make after the repair (`cardRefundOperationUnmadeCents` before less after). */
  cents: number;
  actorMemberId: string;
  reason: string;
}): Promise<CardRefundRepairDebtLowering> {
  const { bookingId } = input.row;
  if (input.cents <= 0 || isBookingJournalInactive(context)) return { kind: "not-in-journal" };
  if (!(await eventPosted(tx, memberMoneyEventKeys.bookingCharge(bookingId)))) return { kind: "not-in-journal" };
  const live = await liveDebtOf(tx, input.row);
  if (!live) return { kind: "not-in-journal" };
  await lockMemberMoneyPayment(tx, bookingId);
  const state = await readMemberMoneyApplicationState(tx, bookingId);
  const ids = new Set(refundFamily(state, live).members.map((o) => o.id));
  const held = state.reservations.filter((r) => ids.has(r.obligationId));
  if (held.length > 0) {
    return { kind: "refuse", reason: `This refund's debt in the member-money journal (${live}) still holds ${held.length === 1 ? "a reservation" : `${held.length} reservations`} for a card refund (${held.map((r) => r.attemptKey).join(", ")}). Run the reservation reconciliation (pnpm run member-money:refund-reservations) to answer or release ${held.length === 1 ? "it" : "them"} first, then run this procedure again.` };
  }
  const openCents = Math.max(0, refundFamilyOpenCents(state, live));
  const rowsCents = await openRowsUnmadeCents(tx, bookingId, live);
  if (openCents !== rowsCents || openCents < input.cents) {
    return { kind: "refuse", reason: `This refund's debt in the member-money journal (${live}) has ${formatCentsPlain(openCents)} open, and the open card refunds on it have ${formatCentsPlain(rowsCents)} still to send, so the journal already disagrees with them and the nightly money check reports this booking. Run the booking ledger census (pnpm run booking-ledger:census) and settle what it reports first; the repair does not write over a difference it cannot explain.` };
  }
  const eventKey = memberMoneyEventKeys.cardRefundRepairLowered(input.row.id, input.explainedBy);
  if (await eventPosted(tx, eventKey)) {
    return { kind: "refuse", reason: `The journal already holds this repair's lowering (${eventKey}), so the row changed since it was written. Run procedure C and look again.` };
  }
  const post = async () => {
    await withdrawRefundObligationPart(tx, context, { bookingId, live, state, actorMemberId: input.actorMemberId, reason: input.reason,
      part: { eventKey, amountCents: input.cents, debtorRead: "plain" } });
  };
  return { kind: "lower", obligationKey: live, openCents, cents: input.cents, eventKey, post };
}

/** The live end of a row's debt's chain, or null where its key maps to none or the debt is not posted. */
async function liveDebtOf(tx: Db, row: Parameters<typeof resolveCardRefundObligation>[1]): Promise<MemberMoneyEventKey | null> {
  const ref = await resolveCardRefundObligation(tx, row);
  return ref ? (await refundObligationChain(tx, ref.scope, ref.id)).live : null;
}

/** What the booking's open card refund rows paying this debt still have to make: report v3's legacy side, for one debt. */
async function openRowsUnmadeCents(tx: Db, bookingId: string, live: MemberMoneyEventKey): Promise<number> {
  const rows = await tx.paymentRecoveryOperation.findMany({ where: { bookingId, ...OPEN_CARD_REFUND_OPERATION_WHERE }, orderBy: { id: "asc" },
    select: { type: true, idempotencyKey: true, bookingId: true, paymentIntentId: true, amountCents: true, allocationPlan: true } });
  let cents = 0;
  for (const row of rows.filter(isOwedCardRefundOperation)) {
    if ((await liveDebtOf(tx, row)) === live) cents += cardRefundOperationUnmadeCents(row);
  }
  return cents;
}
