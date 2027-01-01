/**
 * ALP-1024, ALP-1033 (`INV-PAY-118`, `INV-PAY-150`): THE CENTS OF EACH CHARGE A
 * NEW CARD REFUND PLAN LEAVES ALONE.
 *
 * Three kinds of cash on a charge are already spoken for while still counted
 * refundable on its row: what a live superseded capture's machinery owns
 * (`readSupersededCaptureHeldBack`, `INV-PAY-150`), what open card refund
 * rows will still send out of it, and (ALP-1054) what a refund with no row
 * has reserved and not yet recorded (the webhooks' and the Xero repair's
 * late-capture refunds, from their reservation until their record, the
 * Stripe call between). A plan that takes any of it is refused by the
 * member-money journal (`C1_source_cap`) and its row is left owed for good, a
 * stored plan never being re-planned (`INV-PAY-145`). These doors read it
 * here, so none can pass half the input: a refund appeal's approval, a
 * cancellation and its preview, a booking edit and (ALP-1056) its account
 * credit's allocation, an edit financial review and
 * the runner's first plan for a row saved without one; and the payment of a
 * cancellation's shortfall part (`INV-PAY-129`), so it takes none of the cash
 * the plan that raised it left alone, and (ALP-1061) every other hand-back's
 * allocation under `lock(1)` (`readHandBackAllocationHeldBack`).
 *
 * ALP-1047: three settle and approval doors name the charge they return, and
 * ALP-1051 a further one: both webhook handlers' automatic late-capture refund (the change payment's
 * through the primary's own since ALP-1052; the Xero repair's too, slice by slice) asks, through
 * the approval's own rule (`lateCaptureSliceFitsFreeCash`), whether its charge has
 * room past this hold-back, and holds the capture for a treasurer (the repair: fails the
 * action, sending nothing) when it has not (`INV-PAY-178`). The capacity race plans
 * on the capture it just took and no other, past this hold-back (that
 * capture's ledger row is not always the newest), and paying its part leaves
 * the same cash alone. A late capture's approval reads it and refuses while
 * its charge has too little free. The duplicate capture alone reads nothing
 * here: sized past another row's owed cents, its return would leave that row
 * paid out of duplicate money with nothing owing for it, an owner decision (#5955).
 * Today the journal refuses its slice and the row is left owed for a person.
 * Limit (ALP-1054): a late-capture refund is seen from its reservation. A door
 * may plan onto its charge between the refund's free-cash check's commit and
 * that reservation: database work only, except that the Xero repair checks
 * every slice before it sends any, so a later slice's window also spans the
 * earlier slices' Stripe calls. For an unreserved send the window is the whole
 * send. Whichever reserves second is refused (`C1_source_cap`; unreserved,
 * Stripe's cap on the charge) and held for a person: the door's row, left owed
 * (`INV-PAY-145`), or the late capture, held for a treasurer. Nothing is paid
 * twice. Limit: a refund recorded without its reservation's release (a legacy
 * `idempotency_error` resend, an unapplied R12) holds its charge until the
 * refund census reconciles it; the safe side, a plan that takes less.
 */
import type { PaymentSource, Prisma, PrismaClient } from "@prisma/client";

import { netCollectedCardRefundSelect } from "@/lib/additional-ledger-gap";
import { cardRefundOperationStripeKeyPrefix } from "@/lib/card-refund-stripe-key-prefix";
import { assertGlobalLockHeld } from "@/lib/global-lock-held";
import { readOpenRefundReservationsOnCharges } from "@/lib/member-money";
import { CARD_REFUND_OPERATION_WHERE, isOpenCardRefundOperationStatus, openCardRefundOwedCents, parseRefundAllocationPlan, type CardRefundOwedPaymentRow } from "@/lib/open-card-refund-owed";
import { cardRefundOwedBesideSupersededHeldBack, openCardRefundOwedByTransaction, openPlanlessCardRefundUnsentCents, owedBesideSetAsideRefundsByTransaction, unansweredRefundCentsByTransaction } from "@/lib/open-card-refund-owed-by-charge";
import { compareLedgerRowsNewestFirst, compareLedgerRowsOldestFirst, LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { isStripeKeyOfSenderPrefix } from "@/lib/payment-recovery-keys";
import { isCapturedTransactionStatus, isStripeTransaction, planCardRefundFromLedger } from "@/lib/payment-transactions";
import { refundHeadroomIncrementCents } from "@/lib/refund-headroom";
import { readSupersededCaptureHeldBack } from "@/lib/superseded-capture-hold-back";

/** A charge as the card planner reads it (`planCardRefundFromLedger`). */
export type CardPlanCharge = Parameters<typeof planCardRefundFromLedger>[0][number];

/** What a door's card plan leaves alone, with the part each of its figures needs. */
export type CardPlanHeldBack = {
  /** The superseded-capture hold-back alone (`INV-PAY-150`), as the door's money basis and refusals read it. */
  superseded: Awaited<ReturnType<typeof readSupersededCaptureHeldBack>>;
  /** Per charge, every kind of cash held back: what the plan is handed. */
  byTransaction: Map<string, number>;
  /** What `byTransaction` holds beyond the superseded hold-back: the cash open card refund rows owe, and refunds with no row have reserved (ALP-1054). */
  owedHeldCents: number;
  /**
   * ALP-1230 (`INV-SSOT`): all that open card refund rows owe beside the superseded hold-back, the figure an approval's
   * ceiling nets (`cardRefundOwedBesideSupersededHeldBack`), where it is more than their charges can still give, so more
   * than `owedHeldCents`. Absent where the charges hold it all.
   */
  owedCents?: number;
};

/**
 * The payment's cash columns and its card refund rows and recorded refunds (`netCollectedCardRefundSelect`), each row
 * with the columns its Stripe key prefix is named from (`cardRefundOperationStripeKeyPrefix`), so the in-flight read
 * (ALP-1054 review C-F5) leaves out an open row's own reservations on the rows this one read already holds.
 */
const OPEN_CARD_REFUND_DEBT_SELECT = {
  source: true,
  status: true,
  amountCents: true,
  refundedAmountCents: true,
  ...netCollectedCardRefundSelect,
  recoveryOperations: {
    ...netCollectedCardRefundSelect.recoveryOperations,
    select: { ...netCollectedCardRefundSelect.recoveryOperations.select, bookingId: true, stripeKeyPrefix: true },
  },
} as const satisfies Prisma.PaymentSelect;

/**
 * #4124 (`INV-PAY-118`): the card refunds the payment still OWES - a recovery
 * row's slices Stripe refused or never answered, or a refund it failed later -
 * the same figure "Refunds owed" counts (`openCardRefundOwedCents`). That money
 * is out of `refundedAmountCents` (it never went back) yet a row is set to send
 * it, so a refund approved or reopened against it would return it twice.
 * ALP-1004: the ONE read of a payment's card refund rows and recorded refunds,
 * with the cash columns they were read with, for the appeal's parts and the
 * edit hand-back's cap (`edit-refund-hand-back.ts`) and (ALP-1024) every card
 * plan's per-charge hold-back here.
 */
export async function readOpenCardRefundDebt(db: Pick<PrismaClient, "payment">, paymentId: string) {
  const payment = await db.payment.findUnique({ where: { id: paymentId }, select: OPEN_CARD_REFUND_DEBT_SELECT });
  return { payment, cardRefundOwedCents: payment ? openCardRefundOwedCents(payment) : 0 };
}

/** The payment row `readOpenCardRefundDebt` reads. */
type OpenCardRefundDebtPayment = NonNullable<Awaited<ReturnType<typeof readOpenCardRefundDebt>>["payment"]>;

/**
 * ALP-1054 (`INV-PAY-178`): the cents each charge's open member-money reservations hold that no open card refund row
 * covers, by transaction id: a slice claimed and not yet recorded by a sender with no row (the webhooks' automatic
 * late-capture refund, the Xero repair's). A reservation under an open row's own Stripe key prefix
 * (`cardRefundOperationStripeKeyPrefix`, `isStripeKeyOfSenderPrefix`) is that row's slice, which what it still owes
 * counts already: left out, so the cash is held once. Pure.
 */
export function unrowedReservedCentsByTransaction(
  reservations: readonly { stripeKey: string; paymentTransactionId: string; amountCents: number }[],
  openRowKeyPrefixes: readonly string[],
): Map<string, number> {
  const held = new Map<string, number>();
  for (const reservation of reservations) {
    if (openRowKeyPrefixes.some((prefix) => isStripeKeyOfSenderPrefix(reservation.stripeKey, prefix))) continue;
    held.set(reservation.paymentTransactionId, (held.get(reservation.paymentTransactionId) ?? 0) + reservation.amountCents);
  }
  return held;
}

/**
 * #5535 (`INV-PAY-176`): THE CHARGES A DEBT AN OFFICER PAYS ANOTHER WAY COMES OUT OF once its own charge is empty: the bank
 * transfers, newest first, then the card charges, oldest first. The debt left the card by hand, so the cash a card refund
 * can still send is the last it takes, and a late capture's own charge, the newest and refunded whole or not at all
 * (`INV-PAY-178`), the very last. One order for what such a debt holds here and for what its close writes
 * (`closeCardRefundPaidAnotherWay`), so the close takes what was held (`INV-SSOT`). Pure.
 */
export function chargesForDebtPaidAnotherWay<Charge extends Pick<CardPlanCharge, "source" | "stripePaymentIntentId" | "status" | "createdAt" | "insertionSeq">>(charges: readonly Charge[]): Charge[] {
  const captured = charges.filter((charge) => isCapturedTransactionStatus(charge.status));
  return [
    ...captured.filter((charge) => !isStripeTransaction(charge)).sort(compareLedgerRowsNewestFirst),
    ...captured.filter((charge) => isStripeTransaction(charge)).sort(compareLedgerRowsOldestFirst),
  ];
}

/**
 * Pure: the cents of each charge a new card plan leaves alone, by transaction
 * id, summed per charge and capped at what the charge still holds:
 * - the superseded-capture hold-back (`supersededByTransaction`);
 * - what open card refund rows with a stored plan still owe out of the charge
 *   (`openCardRefundOwedByTransaction`);
 * - (ALP-1054) what a refund with no open row has reserved there and not yet
 *   recorded (`inFlightByTransaction`, `unrowedReservedCentsByTransaction`);
 * - (ALP-1024 review F2) each open plan-less row, placed where the runner will
 *   derive it: the shared newest-first planner, as `payment-recovery.ts` sizes
 *   a missing plan, after the superseded hold-back and (money re-review R1)
 *   what the stored-plan rows owe and the refunds in flight - if those send first, their charges hold
 *   that much less, so the derived plan lands past them. Each row placed holds
 *   back its cents from the next, as its made refund will;
 * - (#5535) where a dashboard refund an officer said paid no such debt left the
 *   charge, what the debts there owe beyond what the charge still holds, placed
 *   on the other charges before any plan-less row, in the order its close will
 *   take them (`chargesForDebtPaidAnotherWay`): a debt is paid out of what the
 *   payment holds, so no plan and no cancellation's base may take it as free. A
 *   superseded refund owed again is in both readings above
 *   (`supersededOwedAgainHeldByTransaction`), and is placed once.
 * A slice naming no charge of the payment holds nothing.
 *
 * `planningOperationId` (ALP-1033) is the plan-less row the runner is deriving
 * this plan FOR: it and every plan-less row raised after it hold nothing, so
 * the row never holds its own cash back and two plan-less rows short of cash
 * cannot each wait on the other. The rows raised before it keep their place.
 */
export function cardPlanHeldBackByTransaction(input: {
  supersededByTransaction: ReadonlyMap<string, number>;
  supersededOwedAgainHeldByTransaction?: ReadonlyMap<string, number>;
  payment: CardRefundOwedPaymentRow;
  charges: readonly CardPlanCharge[];
  planningOperationId?: string;
  inFlightByTransaction?: ReadonlyMap<string, number>;
}): Map<string, number> {
  const { supersededByTransaction, supersededOwedAgainHeldByTransaction, payment, charges, planningOperationId, inFlightByTransaction } = input;
  const owed = openCardRefundOwedByTransaction(payment);
  for (const [transactionId, cents] of inFlightByTransaction ?? []) owed.set(transactionId, (owed.get(transactionId) ?? 0) + cents);
  // What a plan-less row's derived plan lands past: the superseded hold-back, what stored plans owe and refunds in flight, then each row placed before.
  const heldBackByTransaction = new Map(supersededByTransaction);
  for (const [transactionId, owedCents] of owed) heldBackByTransaction.set(transactionId, (heldBackByTransaction.get(transactionId) ?? 0) + owedCents);
  const hold = (transactionId: string, cents: number) => {
    owed.set(transactionId, (owed.get(transactionId) ?? 0) + cents);
    heldBackByTransaction.set(transactionId, (heldBackByTransaction.get(transactionId) ?? 0) + cents);
  };
  /** Holds what an officer will pay another way on the charges its close will write it to. */
  const placeAsItsClose = (cents: number) => {
    let leftCents = cents;
    for (const charge of chargesForDebtPaidAnotherWay(charges)) {
      const heldCents = heldBackByTransaction.get(charge.id) ?? 0;
      const takenCents = refundHeadroomIncrementCents(charge, heldCents + leftCents) - refundHeadroomIncrementCents(charge, heldCents);
      if (takenCents > 0) hold(charge.id, takenCents);
      leftCents -= takenCents;
    }
  };
  for (const [transactionId, owedCents] of owedBesideSetAsideRefundsByTransaction(payment)) {
    const inBothCents = supersededOwedAgainHeldByTransaction?.get(transactionId) ?? 0;
    const heldCents = (heldBackByTransaction.get(transactionId) ?? 0) - inBothCents;
    const charge = charges.find((row) => row.id === transactionId);
    const beyondCents = Math.min(owedCents, heldCents - (charge ? refundHeadroomIncrementCents(charge, heldCents) : 0));
    if (beyondCents > 0) placeAsItsClose(beyondCents);
  }
  for (const cents of openPlanlessCardRefundUnsentCents(payment, planningOperationId)) {
    for (const slice of planCardRefundFromLedger(charges, cents, heldBackByTransaction).slices) hold(slice.paymentTransactionId, slice.amountCents);
  }
  const held = new Map(supersededByTransaction);
  for (const [transactionId, owedCents] of owed) {
    const charge = charges.find((row) => row.id === transactionId);
    if (charge) held.set(transactionId, refundHeadroomIncrementCents(charge, (held.get(transactionId) ?? 0) + owedCents));
  }
  return held;
}

/** `cardPlanHeldBackByTransaction` with the figures a door reads beside it (`CardPlanHeldBack`). Pure. */
export function cardPlanHeldBack(input: {
  superseded: CardPlanHeldBack["superseded"];
  payment: (CardRefundOwedPaymentRow & { source?: PaymentSource }) | null;
  charges: readonly CardPlanCharge[];
  planningOperationId?: string;
  inFlightByTransaction?: ReadonlyMap<string, number>;
}): CardPlanHeldBack {
  const { superseded, payment, ...rest } = input;
  if (!payment) return { superseded, byTransaction: superseded.byTransaction, owedHeldCents: 0 };
  const byTransaction = cardPlanHeldBackByTransaction({ supersededByTransaction: superseded.byTransaction, supersededOwedAgainHeldByTransaction: superseded.owedAgainHeldByTransaction, payment, ...rest });
  let heldCents = 0;
  for (const cents of byTransaction.values()) heldCents += cents;
  const owedHeldCents = Math.max(0, heldCents - superseded.totalCents);
  // ALP-1230: only a bank transfer's refund is ever held, and the runner's own row is not cash another door owes.
  if (payment.source !== "INTERNET_BANKING" || rest.planningOperationId !== undefined) return { superseded, byTransaction, owedHeldCents };
  const heldOn = (id: string) => Math.max(0, (byTransaction.get(id) ?? 0) - (superseded.byTransaction.get(id) ?? 0));
  let owedCents = cardRefundOwedBesideSupersededHeldBack(payment, superseded);
  // A refund in flight is owed beside them, on no row.
  for (const [id, reservedCents] of rest.inFlightByTransaction ?? []) owedCents += Math.min(reservedCents, heldOn(id));
  // What a hand-made Stripe refund nobody has answered for may have paid already is not set aside a second time.
  const owedOn = openCardRefundOwedByTransaction(payment);
  for (const [id, unansweredCents] of unansweredRefundCentsByTransaction(payment)) owedCents -= Math.min(unansweredCents, Math.max(0, (owedOn.get(id) ?? 0) - heldOn(id)));
  return { superseded, byTransaction, owedHeldCents, ...(owedCents > owedHeldCents ? { owedCents } : {}) };
}

/**
 * ALP-1035, ALP-1048 (`INV-PAY-117`, `INV-PAY-150`): the cents of the payment a door's money basis leaves alone, the
 * superseded hold-back and what open card refund rows owe (and refunds with no row have reserved), each cent once: the
 * merged per-charge figure, so a superseded capture's own refund row is held as the hold-back, never again as owed
 * (ALP-1036's answer). The edit's refundable cash and a cancellation's refundable base both net it. ALP-1230: a refund
 * owed beyond what its charge can still give (`owedCents`) is owed out of the rest of the payment, so it is left alone
 * whole: the approval of what a cancel holds nets the same, and could not pay a hold sized on less. Pure.
 */
export function cardPlanHeldBackCents(heldBack: CardPlanHeldBack): number {
  return heldBack.superseded.totalCents + (heldBack.owedCents ?? heldBack.owedHeldCents);
}

/**
 * ALP-1047 review: the hold-back with the superseded part released, so only the cash open card refund rows owe, and
 * (ALP-1054) refunds with no row have reserved, is held.
 * A door asks it whether that cash alone stands in its way, to name the cause of a refusal (the late capture's
 * approval), never to plan money it sends. Pure.
 */
export function releaseSupersededHeldBack(heldBack: CardPlanHeldBack): CardPlanHeldBack {
  const byTransaction = new Map<string, number>();
  for (const [id, cents] of heldBack.byTransaction) byTransaction.set(id, Math.max(0, cents - (heldBack.superseded.byTransaction.get(id) ?? 0)));
  return { superseded: { byTransaction: new Map(), totalCents: 0 }, byTransaction, owedHeldCents: heldBack.owedHeldCents };
}

/**
 * ALP-1047 review (money): the cash open card refund rows owe, and (ALP-1054) refunds with no row have reserved, on the
 * charges an allocation may take, for its refusal.
 * Scoped like the allocation (`onlyTransactionIds`, a capacity race's part) so cash owed on another charge is never
 * named as what stands in the way; with no scope it is the whole payment's `owedHeldCents`. Pure.
 */
export function owedHeldCentsOn(heldBack: CardPlanHeldBack, onlyTransactionIds?: readonly string[]): number {
  if (!onlyTransactionIds) return heldBack.owedHeldCents;
  const owed = releaseSupersededHeldBack(heldBack).byTransaction;
  let cents = 0;
  for (const id of new Set(onlyTransactionIds)) cents += owed.get(id) ?? 0;
  return cents;
}

/** Parts a caller already read, used in place of a fresh read (`readCardPlanHeldBackParts`). */
type CardPlanHeldBackSizedOn = { superseded?: CardPlanHeldBack["superseded"]; charges?: readonly CardPlanCharge[] };

/**
 * ALP-1054 review (M-F1, C-F3): the Stripe key prefix of the sender asking (`buildLateCaptureRefundStripeKeyPrefix`
 * for the webhooks' late-capture refund and the treasurer's approval of it, which share it; the Xero repair's own).
 * Its own reservations are not cash another door holds: the same refund, which Stripe answers once under that prefix,
 * or a stale key of its own the reservation step releases (`SUPERSEDED_KEY`). Left out, as an open row's own are.
 */
type OwnSenderKeyPrefix = { ownSenderKeyPrefix?: string };

/** ALP-1054: the reservations' reader names its own client, so this file reaches the journal only through it. */
type CardPlanHeldBackDb = Pick<Prisma.TransactionClient, "payment" | "paymentTransaction" | "paymentRecoveryOperation">
  & Parameters<typeof readOpenRefundReservationsOnCharges>[0];

/**
 * ALP-1054: what refunds with no open row have reserved on these charges (`unrowedReservedCentsByTransaction`), leaving
 * out the open card refund rows' own keys, on the rows the payment's one read already holds (`readOpenCardRefundDebt`).
 * Under the Payment row a reservation and its release both take.
 */
async function readUnrowedReservedCents(
  db: CardPlanHeldBackDb,
  payment: OpenCardRefundDebtPayment,
  charges: readonly Pick<CardPlanCharge, "id">[],
  ownSenderKeyPrefix: string | undefined,
): Promise<Map<string, number>> {
  const reservations = await readOpenRefundReservationsOnCharges(db, charges.map((charge) => charge.id));
  if (reservations.length === 0) return new Map();
  const openRows = payment.recoveryOperations.filter((row) => isOpenCardRefundOperationStatus(row.status));
  const ownSender = ownSenderKeyPrefix === undefined ? [] : [ownSenderKeyPrefix];
  return unrowedReservedCentsByTransaction(reservations, [...openRows.map(cardRefundOperationStripeKeyPrefix), ...ownSender]);
}

/**
 * #5997 review F2 (`INV-PAY-150`): the cents a refund with no open row has reserved on one charge and not yet recorded
 * (`readUnrowedReservedCents`). Only a late capture's own refund sends with no row (the webhooks' automatic one, the
 * Xero repair's), each pinned to the capture's own charge (`lateCaptureOwnChargeSlice`), so on a late capture's charge
 * this is that capture's refund in flight. Under the Payment row a reservation and its release both take.
 */
export async function readUnrowedReservedCentsOnCharge(db: CardPlanHeldBackDb, paymentId: string, transactionId: string): Promise<number> {
  const { payment } = await readOpenCardRefundDebt(db, paymentId);
  if (!payment) return 0;
  return (await readUnrowedReservedCents(db, payment, [{ id: transactionId }], undefined)).get(transactionId) ?? 0;
}

/**
 * #5535 (`INV-PAY-176`): the same cents over every charge of each payment, by payment id, for the reading of whether an
 * undone match's debt could be owed again beside them (`closedMatchUndo`). One query for the rows and one for the
 * reservations, however many payments; a payment with none reserved has no entry.
 */
export async function readUnrowedReservedCentsByPayment(
  db: Pick<Prisma.TransactionClient, "paymentTransaction" | "paymentRecoveryOperation"> & Parameters<typeof readOpenRefundReservationsOnCharges>[0],
  payments: readonly { id: string }[],
): Promise<Map<string, number>> {
  const paymentIds = [...new Set(payments.map((payment) => payment.id))];
  const charges = await db.paymentTransaction.findMany({ where: { paymentId: { in: paymentIds } }, select: { id: true, paymentId: true } });
  const reservations = await readOpenRefundReservationsOnCharges(db, charges.map((charge) => charge.id));
  if (reservations.length === 0) return new Map();
  const rows = await db.paymentRecoveryOperation.findMany({
    where: { paymentId: { in: paymentIds }, ...CARD_REFUND_OPERATION_WHERE },
    select: { id: true, type: true, status: true, idempotencyKey: true, bookingId: true, stripeKeyPrefix: true },
  });
  const openPrefixes = rows.filter((row) => isOpenCardRefundOperationStatus(row.status)).map(cardRefundOperationStripeKeyPrefix);
  const reserved = unrowedReservedCentsByTransaction(reservations, openPrefixes);
  const byPayment = new Map<string, number>();
  for (const { id, paymentId } of charges) {
    const cents = reserved.get(id) ?? 0;
    if (cents > 0) byPayment.set(paymentId, (byPayment.get(paymentId) ?? 0) + cents);
  }
  return byPayment;
}

/**
 * Every part read here, on the rows as they stand: the superseded hold-back, the card refund rows and recorded
 * refunds, the charges, and (ALP-1054) the reservations no open row covers. `superseded` is the reading a door already sized its money on, `charges` the rows a
 * caller already holds (the runner's, the cancel preview's folded copy), and `planningOperationId` the runner's
 * plan-less row (`readPlanlessRowCardPlanHeldBack`).
 */
async function readCardPlanHeldBackParts(
  db: CardPlanHeldBackDb,
  paymentId: string,
  sizedOn: CardPlanHeldBackSizedOn & OwnSenderKeyPrefix & { planningOperationId?: string } = {},
): Promise<CardPlanHeldBack> {
  const superseded = sizedOn.superseded ?? await readSupersededCaptureHeldBack(db, paymentId);
  const { payment } = await readOpenCardRefundDebt(db, paymentId);
  if (!payment) return cardPlanHeldBack({ superseded, payment, charges: [] });
  const charges = sizedOn.charges ?? await db.paymentTransaction.findMany({
    where: { paymentId },
    select: { id: true, source: true, stripePaymentIntentId: true, status: true, amountCents: true, refundedAmountCents: true, createdAt: true, insertionSeq: true },
    orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
  });
  const inFlightByTransaction = await readUnrowedReservedCents(db, payment, charges, sizedOn.ownSenderKeyPrefix);
  return cardPlanHeldBack({ superseded, payment, charges, planningOperationId: sizedOn.planningOperationId, inFlightByTransaction });
}

/**
 * `cardPlanHeldBack` on the payment's rows as they stand, every part read
 * here. The caller holds `lock(1)` (asserted) and then the Payment row
 * (`INV-LOCK-002`) in the transaction its plan is frozen in. The Payment row
 * is what every writer that moves a card refund row's cash to another charge,
 * and every writer of the refunded total, takes first. No lock of its own.
 */
export async function readCardPlanHeldBack(
  tx: CardPlanHeldBackDb & Pick<Prisma.TransactionClient, "$queryRaw">,
  paymentId: string,
  /**
   * `superseded`: the superseded hold-back a door read earlier in this transaction and sized its money on (the
   * cancellation's, read before its fold). Its plan keeps that one reading, so the plan and the money it carries
   * cannot disagree. `ownSenderKeyPrefix`: the asking late-capture sender's (`OwnSenderKeyPrefix`).
   */
  sizedOn: Pick<CardPlanHeldBackSizedOn, "superseded"> & OwnSenderKeyPrefix = {},
): Promise<CardPlanHeldBack> {
  await assertGlobalLockHeld(tx, "readCardPlanHeldBack");
  return readCardPlanHeldBackParts(tx, paymentId, { superseded: sizedOn.superseded, ownSenderKeyPrefix: sizedOn.ownSenderKeyPrefix });
}

/**
 * ALP-1033 (`INV-PAY-129`), ALP-1061 (`INV-PAY-150`): what a hand-back's
 * allocation leaves alone (`resolveManualRefundTask`): the superseded
 * hold-back, and for every completion that holds `lock(1)` (the caller passes
 * `readsOwedCardCash` true) the cash open card refund rows owe and (ALP-1054)
 * refunds with no row have reserved as well, as a card plan does. Those are a
 * cancellation's hand-backs (its own, and each card shortfall part, a capacity
 * race's included), an edit's, a refund request's, a group organiser's, an
 * edit review's by hand and (#5997) a late capture's (#2700). Same locks as
 * `readCardPlanHeldBack`, which refuses without `lock(1)`; `owedHeldCents` is
 * 0 when the flag is false.
 */
export async function readHandBackAllocationHeldBack(
  tx: CardPlanHeldBackDb & Pick<Prisma.TransactionClient, "$queryRaw">,
  paymentId: string,
  readsOwedCardCash: boolean,
): Promise<CardPlanHeldBack> {
  const superseded = await readSupersededCaptureHeldBack(tx, paymentId);
  if (!readsOwedCardCash) return cardPlanHeldBack({ superseded, payment: null, charges: [] });
  return readCardPlanHeldBack(tx, paymentId, { superseded });
}

/**
 * ALP-1033: the hold-back for the recovery runner's FIRST plan of a row saved
 * without one (`payment-recovery.ts`), on the charges the runner read: the
 * superseded hold-back and what the other open card refund rows owe. The row
 * itself and the plan-less rows raised after it hold nothing
 * (`planningOperationId`). The runner holds the Payment row alone, taken
 * before these reads, with no `lock(1)`: every door that reads this hold-back
 * takes that row before it reads, under `lock(1)`, as this runner does
 * without, so each one reads the other's committed plan.
 *
 * It first re-reads the row itself there. Every first plan is written under
 * the Payment row, so a plan on the row now is one another run (this one
 * reaped as stalled) stored after the row was read. Its cash would be held
 * back from its own row and a second plan sent beside it: the read throws, and
 * the next attempt replays the stored plan.
 */
export async function readPlanlessRowCardPlanHeldBack(
  tx: CardPlanHeldBackDb,
  operation: { id: string; paymentId: string },
  charges: readonly CardPlanCharge[],
): Promise<CardPlanHeldBack> {
  const rowNow = await tx.paymentRecoveryOperation.findUnique({ where: { id: operation.id }, select: { allocationPlan: true } });
  if (parseRefundAllocationPlan(rowNow?.allocationPlan)) throw new Error("Another run stored this refund's plan during refund preflight; retry on the stored plan");
  return readCardPlanHeldBackParts(tx, operation.paymentId, { charges, planningOperationId: operation.id });
}

/**
 * ALP-1033: the same read with no lock asserted, for a read-only preview that
 * holds none by design and freezes nothing (an edit review's still-owed
 * preview; the cancel preview, on its folded in-memory charges and the
 * superseded reading it folded past). Advice: the door re-reads it under its
 * locks (`readCardPlanHeldBack`).
 */
export async function readCardPlanHeldBackAsAdvice(db: CardPlanHeldBackDb, paymentId: string, sizedOn: CardPlanHeldBackSizedOn = {}): Promise<CardPlanHeldBack> {
  return readCardPlanHeldBackParts(db, paymentId, sizedOn);
}

/**
 * ALP-1035: the payment's `refundedAmountCents`, read AFTER its hold-back, for a reader that sizes free cash on both
 * before it holds the Payment row (an edit's `refundableCashForModification`). A refund recorded under the Payment
 * row alone moves its cash from owed to refunded; read in this order it is counted twice, never missed. Null when
 * the payment is gone.
 */
export async function readRefundedAfterCardPlanHeldBack(db: Pick<Prisma.TransactionClient, "payment">, paymentId: string): Promise<number | null> {
  const row = await db.payment.findUnique({ where: { id: paymentId }, select: { refundedAmountCents: true } });
  return row ? row.refundedAmountCents : null;
}
