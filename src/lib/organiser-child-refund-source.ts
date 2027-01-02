/**
 * ALP-1424 (`INV-PAY-195`, `INV-SSOT`): WHICH CARD PAYMENT OF A GROUP A JOINER'S REFUND COMES OUT OF. The refund row
 * names it, and the settlement's own pointer cannot prove it: a group refunded in full can be paid again, and the
 * pointer then names the later payment while Stripe can still fail a refund out of the earlier one. The send, its
 * record and the "Paid another way" close all ask here, so a refund always comes out of its own payment. So do the
 * appeal cap, the cancel basis and an edit's reduction, for the payment an earlier joiner was paid by (ALP-1433).
 */
import type { PaymentStatus, Prisma } from "@prisma/client";
import type Stripe from "stripe";

import { hasCapturedPayment } from "@/lib/booking-payment-state";
import { readCardRefundBankCloses } from "@/lib/card-refund-still-owed-origin";
import type { ClubFormat } from "@/lib/club-format";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { cardPaymentNamedByDebts, GROUP_CHILD_SIBLING_SELECT, isCurrentGroupCardPayment, JOINER_REFUND_DEBT_SELECT, joinerShareCents } from "@/lib/group-joiner-payment";
import { groupSettlementOfOrganiserWhere, ORGANISER_PAID_SETTLEMENT_STATUSES, paidByOrganiserCard } from "@/lib/group-organiser-paid";
import { groupCardReceiptCents, supersededGroupCaptureStands } from "@/lib/member-money/doors";
import { committedCents } from "@/lib/organiser-child-refund-committed";
import { settlementStatusForRefunds } from "@/lib/organiser-child-refund-row";
import { ORGANISER_CHILD_REFUND_KEY_WHERE } from "@/lib/payment-recovery-keys";
import { EXCLUDED_LEDGER_REFUND_STATUSES } from "@/lib/payment-transaction-status";
import { prisma } from "@/lib/prisma";
import { GROUP_SETTLEMENT_INTENT_TYPE } from "@/lib/stripe-app-intent-metadata";
import { formatCents } from "@/lib/utils";

type Db = Prisma.TransactionClient;
type JoinerBooking = { organiserSettled: boolean; parentBookingId: string | null };

/** What the rule reads of Stripe's own copy of the payment. */
export type GroupCardPaymentEvidence = Pick<Stripe.PaymentIntent, "id" | "status" | "amount_received" | "metadata">;

/** A card payment proven to have settled the joiner's group, and what it took. */
export interface GroupCardPayment {
  settlementId: string;
  paymentIntentId: string;
  capturedCents: number;
}

/** The group's settlement, whatever pays it now, and the payment when the app's own rows prove it. */
async function readFromOwnRecords(db: Db, booking: JoinerBooking, paymentIntentId: string) {
  if (!booking.organiserSettled || !booking.parentBookingId) return null;
  const settlement = await db.groupBookingSettlement.findFirst({
    where: groupSettlementOfOrganiserWhere(booking.parentBookingId),
    select: { id: true, groupBookingId: true, source: true, stripePaymentIntentId: true, amountCents: true },
  });
  if (!settlement) return null;
  const isCurrent = isCurrentGroupCardPayment(settlement, paymentIntentId);
  const capturedCents = isCurrent ? settlement.amountCents : await groupCardReceiptCents(db, settlement.id, paymentIntentId);
  return { settlement, isCurrent, capturedCents };
}

/**
 * THE ONE RULE for "this card payment settled this group", on the first proof that holds; null when none does.
 *
 * 1. It is the payment the settlement is on now.
 * 2. One of the settlement's receipts names it on its own cash leg.
 * 3. Stripe's copy of it succeeded, carries this group's id as the app stamped it, and the journal does not hold it as
 *    a payment that settled nothing.
 *
 * The third is for a payment made before the ledger recorded receipts. It holds even when the settlement has receipts
 * and none names the payment: the later payment's took the settlement's own key, or one is `UNPROVEN`. A receipt for
 * another payment says nothing against this one, the group id is the app's own stamp, and the debt being paid was only
 * ever written from a paid settlement. The cap in `assertGroupCardPaymentCoversDebts` holds there too, although the
 * journal, with no receipt, reserves nothing.
 *
 * `evidence` is data read before the transaction (`readGroupCardPaymentEvidence`), so a repeat under the lock calls no
 * provider.
 */
export async function findGroupCardPaymentOfChild(
  db: Db,
  booking: JoinerBooking,
  paymentIntentId: string,
  evidence: GroupCardPaymentEvidence | null,
): Promise<GroupCardPayment | null> {
  const own = await readFromOwnRecords(db, booking, paymentIntentId);
  if (!own) return null;
  const payment = { settlementId: own.settlement.id, paymentIntentId };
  if (own.capturedCents !== null) return { ...payment, capturedCents: own.capturedCents };
  if (
    evidence?.id !== paymentIntentId ||
    evidence.status !== "succeeded" ||
    evidence.metadata?.type !== GROUP_SETTLEMENT_INTENT_TYPE ||
    evidence.metadata.groupBookingId !== own.settlement.groupBookingId ||
    (await supersededGroupCaptureStands(db, paymentIntentId))
  ) {
    return null;
  }
  return { ...payment, capturedCents: evidence.amount_received };
}

/**
 * ALP-1433: the EARLIER card payment that paid for this joiner, once the group has been paid again; null while the
 * settlement is still on the payment that did, or when the joiner has no refund debt to name one. A group is payable
 * again only after every joiner on the earlier payment had their whole share back, so each of those has a debt, and
 * their oldest names the payment (`cardPaymentNamedByDebts`). `payment` is null when the app's own rows do not prove it: nothing may then be sized
 * from it, and Stripe is not asked, because pages read this too.
 */
export async function findEarlierCardPaymentOfChild(
  db: Db,
  booking: JoinerBooking,
  paymentId: string,
): Promise<{ paymentIntentId: string; payment: GroupCardPayment | null } | null> {
  const paymentIntentId = cardPaymentNamedByDebts(
    await db.paymentRecoveryOperation.findMany({ where: { paymentId, ...ORGANISER_CHILD_REFUND_KEY_WHERE }, select: JOINER_REFUND_DEBT_SELECT }),
  );
  if (!paymentIntentId) return null;
  const own = await readFromOwnRecords(db, booking, paymentIntentId);
  if (!own || own.isCurrent) return null;
  return { paymentIntentId, payment: await findGroupCardPaymentOfChild(db, booking, paymentIntentId, null) };
}

/** A joiner's booking with the payment the organiser's settle wrote for it. */
export type PaidJoiner = JoinerBooking & { payment: { id: string; status: string; source: string } | null };

/**
 * ALP-1455: the card payment that paid for this joiner, by its Stripe id: the earlier one when their refund debt names it, else
 * the one the settlement is on. Null for a joiner no card payment has paid for yet.
 */
export async function cardPaymentIntentOfChild(db: Db, booking: PaidJoiner): Promise<string | null> {
  const { payment, parentBookingId } = booking;
  if (!payment || !parentBookingId || !hasCapturedPayment(payment) || !paidByOrganiserCard(booking)) return null;
  const earlier = await findEarlierCardPaymentOfChild(db, booking, payment.id);
  if (earlier) return earlier.paymentIntentId;
  const settlement = await db.groupBookingSettlement.findFirst({ where: groupSettlementOfOrganiserWhere(parentBookingId), select: { source: true, stripePaymentIntentId: true } });
  return settlement?.source === "STRIPE" ? settlement.stripePaymentIntentId : null;
}

/**
 * Stripe's copy of the payment, read only when the app's own rows do not prove it: null when they do, or when the
 * booking has no group settlement for it to prove. Never inside a transaction. A failed read throws.
 */
export async function readGroupCardPaymentEvidence(
  booking: JoinerBooking,
  paymentIntentId: string,
  getPaymentIntent: (paymentIntentId: string) => Promise<GroupCardPaymentEvidence>,
): Promise<GroupCardPaymentEvidence | null> {
  const own = await readFromOwnRecords(prisma, booking, paymentIntentId);
  return own && own.capturedCents === null ? getPaymentIntent(paymentIntentId) : null;
}

/** What officers' bank transfers paid of the debts out of this card payment ("Paid another way"). */
async function bankClosesOf(db: Db, paymentIntentId: string) {
  const closed = await db.paymentRecoveryOperation.findMany({
    where: { paymentIntentId, ...ORGANISER_CHILD_REFUND_KEY_WHERE, status: "SUCCEEDED" },
    select: { id: true, paymentId: true },
  });
  const { bankCloses } = await readCardRefundBankCloses(db, closed.map(({ id }) => id));
  const byPayment = new Map<string, number>();
  for (const { id, paymentId } of closed) {
    const close = bankCloses.get(id);
    if (close) byPayment.set(paymentId, (byPayment.get(paymentId) ?? 0) + close.paidCents);
  }
  return byPayment;
}

async function bankClosedCents(db: Db, paymentIntentId: string): Promise<number> {
  const closes = await bankClosesOf(db, paymentIntentId);
  return [...closes.values()].reduce((sum, cents) => sum + cents, 0);
}

/**
 * THE ONE WRITER of a card settlement's status as its joiners' money goes back (`INV-PAY-195`, ALP-1454): card refunds,
 * plus each joiner's bank closes up to what their share (`joinerShareCents`) still held, so one joiner paid back twice
 * never frees the group while another is still paid for. Writes only while the settlement is on this payment and in
 * `from`; only a failed refund may start from REFUNDED. The caller holds `lock(1)` and the joiner's Payment row. Returns
 * the card refunds alone, for the recorder's check against what the payment took.
 */
export async function settleGroupCardPaymentStatus(
  tx: Db,
  payment: GroupCardPayment,
  from: readonly PaymentStatus[] = ORGANISER_PAID_SETTLEMENT_STATUSES,
): Promise<number> {
  const refunds = await tx.paymentRefund.groupBy({
    by: ["paymentId"],
    where: { stripePaymentIntentId: payment.paymentIntentId, status: { notIn: EXCLUDED_LEDGER_REFUND_STATUSES } },
    _sum: { amountCents: true },
  });
  const byCard = new Map(refunds.map((row) => [row.paymentId, row._sum.amountCents ?? 0]));
  const cardCents = [...byCard.values()].reduce((sum, cents) => sum + cents, 0);
  const byBank = await bankClosesOf(tx, payment.paymentIntentId);
  let returnedCents = cardCents;
  if (byBank.size) {
    const joiners = await tx.payment.findMany({
      where: { id: { in: [...byBank.keys()] } },
      select: { id: true, amountCents: true, transactions: GROUP_CHILD_SIBLING_SELECT.payment.select.transactions },
    });
    for (const { id, ...joiner } of joiners) {
      const stillHeld = Math.max(0, joinerShareCents(joiner) - (byCard.get(id) ?? 0));
      returnedCents += Math.min(byBank.get(id) ?? 0, stillHeld);
    }
  }
  await tx.groupBookingSettlement.updateMany({
    where: { id: payment.settlementId, stripePaymentIntentId: payment.paymentIntentId, status: { in: [...from] } },
    data: { status: settlementStatusForRefunds(returnedCents, payment.capturedCents) },
  });
  return cardCents;
}

/**
 * THE CAP BEFORE A SEND: everything that has gone back or is still owed out of this card payment - refunds made, every
 * open debt (this one among them) and what a bank transfer paid of a closed one - is no more than it took. Over it,
 * this throws before anything is reserved or sent, and the debt stays owed. A debt closed since is refused too. In a `lock(1)` transaction of its own, which
 * every writer of those three also takes; it repeats the rule on the evidence already read, and commits before Stripe is
 * asked.
 */
export async function assertGroupCardPaymentCoversDebts(
  operation: { id: string; paymentId: string; paymentIntentId: string },
  booking: JoinerBooking,
  evidence: GroupCardPaymentEvidence | null,
  format: ClubFormat,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const payment = await requireGroupCardPaymentOfChild(tx, operation, booking, evidence);
    // The sums count this debt as owed. One closed since this sender claimed it, by an officer's bank payment or by
    // another sender, is owed nothing, and no receipt may stand behind it for the journal to refuse.
    const { status } = await tx.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: operation.id }, select: { status: true } });
    if (status === "SUCCEEDED") throw new Error(`Organiser child refund ${operation.id} was not sent: it has been closed since this attempt began`);
    const { recordedCents, owedCents } = await committedCents(tx, operation.paymentIntentId, operation.paymentId);
    const spokenForCents = recordedCents + owedCents + (await bankClosedCents(tx, operation.paymentIntentId));
    if (spokenForCents > payment.capturedCents) {
      throw new Error(
        `Organiser child refund ${operation.id} was not sent: ${formatCents(spokenForCents, format)} is refunded, owed or paid by bank out of a group card payment that took ${formatCents(payment.capturedCents, format)}`,
      );
    }
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

/** {@link findGroupCardPaymentOfChild}, for a sender: a refund row whose payment never settled this group is refused. */
export async function requireGroupCardPaymentOfChild(
  db: Db,
  operation: { id: string; paymentIntentId: string },
  booking: JoinerBooking,
  evidence: GroupCardPaymentEvidence | null,
): Promise<GroupCardPayment> {
  const payment = await findGroupCardPaymentOfChild(db, booking, operation.paymentIntentId, evidence);
  if (!payment) throw new Error(`Organiser child refund ${operation.id} does not match its group's combined card payment`);
  return payment;
}
