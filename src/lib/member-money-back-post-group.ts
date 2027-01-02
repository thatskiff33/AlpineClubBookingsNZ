import "server-only";

/**
 * A PAID GROUP'S WHOLE MONEY HISTORY, POSTED AND JUDGED TOGETHER (#4521, Ledger M9 part 2b). One payment pays for many
 * joiners, so one settlement and every joiner it ever paid for are one subject, in the caller's one transaction, which it
 * always rolls back. Each joiner takes an ordinary booking's steps (`-booking.ts`); what is the group's own is here.
 *
 *   1. locks       every one first: global, lodges, members, payment rows, booking rows, each sorted
 *   2. left out whole where an earlier payment has no receipt, the shares do not add up, or money went back unrecorded
 *   3. charges     each joiner's. One that cannot be proved leaves the group out, named, with its own reason
 *   4. the receipt of the payment the settlement is on now, on its paid day, held: no joiner's share is collected yet
 *   5. money back  each joiner's own receipts and refunds, then the organiser's hand-back. Then the shares collect
 *   6. the journal's deferred checks, once for the group, then every joiner and the group census
 *
 * EXAMPLE. $90.00 by card for two joiners at $45.00, one since cancelled at half and refunded $22.50: two charges, one
 * $90.00 receipt and the $22.50 refund. Both joiners owe $0.00 and the club holds $67.50. Had one joiner a night with no
 * price, all $90.00 would be left out.
 *
 * PAID AGAIN. A group refunded in full can be paid again, and its settlement then names only the later payment. An
 * earlier one is posted by no door, so its receipt must be in the journal already, and it is found by what its own cash
 * leg names (`findGroupCardPaymentOfChild`, through `readSettlementGroupReceipts`), never by its key. Which joiners were
 * its is `paidByEarlierGroupPayment`'s one rule.
 *
 * CONCURRENCY (`INV-LOCK-001` to `003`): every lock is `lockBookingsForBackPost`'s. The organiser's booking is locked too,
 * because the receipt door can take back a record it holds of the same payment. No new key or order, and no provider is
 * asked: a payment only Stripe could prove is not proved here.
 */
import type { Prisma } from "@prisma/client";

import { lockBookingsForBackPost } from "@/lib/booking-ledger-back-post";
import { figure } from "@/lib/booking-ledger-back-post-outcome";
import { currentPaymentShares } from "@/lib/booking-ledger-group-child-plan";
import { planGroupSettlementShareLines } from "@/lib/booking-ledger-group-settlement-posting";
import { groupSettlementShareKey } from "@/lib/booking-ledger-posting-keys";
import { CAPTURED_PAYMENT_STATUS_LIST, isCapturedPaymentStatus } from "@/lib/booking-payment-state";
import { cardPaymentNamedByDebts, GROUP_CHILD_SIBLING_SELECT, joinerShareCents, paidByEarlierGroupPayment } from "@/lib/group-joiner-payment";
import { deserializeRefundPlan, isMirrorRefundPlan, legacyGroupSettlementRefundUnsentCents } from "@/lib/group-settlement-refund-plan";
import { readGroupSettlementCensus } from "@/lib/member-money";
import { collectGroupReceipt, postGroupSettlementReceipt, readBookingJournalPosition } from "@/lib/member-money/doors";
import {
  collectHeldMoney,
  inLastingNames,
  isJournalRefusal,
  judgeHistory,
  plainMessage,
  postChargeHistory,
  postedMore,
  postHeldMoney,
  readBookingStart,
  readFinalSaveRefusal,
  waitsForCredit,
  type BookingStart,
  type GroupMoney,
  type HeldMoney,
  type TrialContext,
} from "@/lib/member-money-back-post-booking";
import { HistoryDateUnknown, readStripeCaptureTimes } from "@/lib/member-money-back-post-dates";
import type { TrialGroupJoiner, TrialGroupJudged, TrialGroupLeftOut, TrialGroupOutcome, TrialGroupPayment } from "@/lib/member-money-back-post-group-report";
import { GroupHandBackNotRecorded, postGroupHandBackHistory } from "@/lib/member-money-back-post-refunds";
import type { TrialGap, TrialLeftOut, TrialNote, TrialRefusal } from "@/lib/member-money-back-post-report";
import { compareCardRefundOperations } from "@/lib/card-refund-tie-order";
import { findGroupCardPaymentOfChild } from "@/lib/organiser-child-refund-source";

type Tx = Prisma.TransactionClient;

const SETTLEMENT_SELECT = {
  id: true, source: true, status: true, amountCents: true, paidAt: true, stripePaymentIntentId: true, refundPlan: true,
  groupBooking: { select: { organiserBookingId: true } },
} as const satisfies Prisma.GroupBookingSettlementSelect;
type Settlement = Prisma.GroupBookingSettlementGetPayload<{ select: typeof SETTLEMENT_SELECT }>;

const JOINER_SELECT = { ...GROUP_CHILD_SIBLING_SELECT, organiserSettled: true, parentBookingId: true } as const satisfies Prisma.BookingSelect;
type Joiner = Prisma.BookingGetPayload<{ select: typeof JOINER_SELECT }>;

/** Every joiner the organiser has paid for, by any payment; one they have yet to pay for is an ordinary booking. */
const PAID_JOINER_WHERE = { organiserSettled: true, payment: { is: { status: { in: [...CAPTURED_PAYMENT_STATUS_LIST] } } } } satisfies Prisma.BookingWhereInput;

/** The organiser's booking of a joiner, and whether the organiser has paid for them yet; null for any other booking. */
export async function readJoinerOf(db: Pick<Tx, "booking">, bookingId: string): Promise<{ organiserBookingId: string; isPaid: boolean } | null> {
  const booking = await db.booking.findUnique({ where: { id: bookingId }, select: { organiserSettled: true, parentBookingId: true, payment: { select: { status: true } } } });
  return booking?.organiserSettled && booking.parentBookingId ? { organiserBookingId: booking.parentBookingId, isPaid: booking.payment !== null && isCapturedPaymentStatus(booking.payment.status) } : null;
}

/** Ends the group where it stands. The caller's transaction is rolled back whatever this says, so nothing of it stays. */
class GroupLeftOut extends Error {
  constructor(readonly reason: TrialRefusal, readonly detail: string, readonly gaps: TrialGap[] = [], readonly joiner: TrialGroupLeftOut["joiner"] = null) {
    super(`member-money trial: group left out, ${reason}`);
    this.name = "GroupLeftOut";
  }
}

interface Group {
  settlement: Settlement;
  joiners: readonly Joiner[];
  /** The joiners an earlier payment paid for, by that payment. */
  earlier: ReadonlyMap<string, readonly Joiner[]>;
  isPaid: boolean;
  payments: TrialGroupPayment[];
}

/** The payment the settlement is on now. */
export const currentPaymentOf = (settlement: Pick<Settlement, "amountCents" | "source" | "status">, settledNothing = false): TrialGroupPayment =>
  ({ cents: settlement.amountCents, by: settlement.source === "STRIPE" ? "card" : "bank transfer",
    which: settledNothing ? "paid for nobody" : isCapturedPaymentStatus(settlement.status) ? "current" : "not paid yet" });

/** The settlement, its joiners and which payment paid for each, read under every lock. */
async function readGroup(tx: Tx, settlementId: string): Promise<Group> {
  const settlement = await tx.groupBookingSettlement.findUniqueOrThrow({ where: { id: settlementId }, select: SETTLEMENT_SELECT });
  const joiners = await tx.booking.findMany({ where: { parentBookingId: settlement.groupBooking.organiserBookingId, ...PAID_JOINER_WHERE }, orderBy: { id: "asc" }, select: JOINER_SELECT });
  const before = joiners.filter((joiner) => paidByEarlierGroupPayment(settlement, joiner.paymentRecoveryOperations));
  // Oldest payment first, by the debts that name it.
  const debts = before.flatMap((joiner) => joiner.paymentRecoveryOperations).sort(compareCardRefundOperations);
  const intents = [...new Set(debts.map((debt) => debt.paymentIntentId))].filter((intent) => before.some((joiner) => cardPaymentNamedByDebts(joiner.paymentRecoveryOperations) === intent));
  const earlier = new Map(intents.map((intent) => [intent, before.filter((joiner) => cardPaymentNamedByDebts(joiner.paymentRecoveryOperations) === intent)]));
  // A card payment made too late is given back whole, and only marks the settlement refunded
  // (`markGroupSettlementIntentRefunded`): it paid for no joiner but one whose place is free, and any paid date there is an earlier payment's.
  const settledNothing = settlement.status === "REFUNDED" && (settlement.paidAt === null || earlier.size > 0) && !currentPaymentShares(settlement, joiners).some((share) => share.shareCents > 0);
  const isPaid = isCapturedPaymentStatus(settlement.status) && !settledNothing;
  return { settlement, joiners, earlier, isPaid, payments: [
    ...[...earlier.values()].map((paidFor): TrialGroupPayment => ({ cents: paidFor.reduce((sum, joiner) => sum + joinerShareCents(joiner.payment!), 0), by: "card", which: "earlier" })),
    currentPaymentOf(settlement, settledNothing),
  ] };
}

const paidCentsOf = (payments: readonly TrialGroupPayment[]) => payments.reduce((sum, payment) => sum + (payment.which === "not paid yet" || payment.which === "paid for nobody" ? 0 : payment.cents), 0);

/** Step 2: what leaves the group out before anything posts. */
async function refuseUnprovable(tx: Tx, { settlement, joiners, earlier, isPaid, payments }: Group, money: TrialContext["money"]): Promise<void> {
  for (const [index, [intent, [first]]] of [...earlier].entries()) {
    // No evidence is passed, so only the settlement and its receipts can prove it: Stripe is never asked.
    if (await findGroupCardPaymentOfChild(tx, first!, intent, null)) continue;
    const then = payments.slice(index + 1).map(({ cents, by, which }) => `${money(cents)} by ${by}${which === "not paid yet" ? " asked for and not paid yet" : which === "paid for nobody" ? " that paid for nobody and was given back" : ""}`);
    throw new GroupLeftOut("GROUP_PAID_AGAIN", `paid ${money(payments[index]!.cents)} by card, refunded, then ${then.join(", then ")}. The ${money(payments[index]!.cents)} payment is not in the journal`);
  }
  if (joiners.length === 0) throw new GroupLeftOut("GROUP_SHARES_DO_NOT_RECONCILE", "the organiser paid, and no joiner they paid for is left");
  if (isPaid) {
    const shares = planGroupSettlementShareLines({ settlement, children: currentPaymentShares(settlement, joiners) });
    if (!shares.reconciles) {
      throw new GroupLeftOut("GROUP_SHARES_DO_NOT_RECONCILE", `the organiser paid ${money(settlement.amountCents)}, the joiners' places add to ${money(shares.totalShareCents)}`,
        [figure("What the organiser paid (the second figure is what the joiners' places add to)", settlement.amountCents, shares.totalShareCents)]);
    }
  }
  const combinedCents = settlement.stripePaymentIntentId && isMirrorRefundPlan(settlement) ? [...deserializeRefundPlan(settlement.refundPlan).values()].reduce((sum, cents) => sum + cents, 0) : 0;
  if (combinedCents > 0) {
    const unsent = legacyGroupSettlementRefundUnsentCents(settlement) > 0;
    throw new GroupLeftOut("GROUP_REFUND_NOT_RECORDED", `${money(combinedCents)} ${unsent ? "is still to go" : "went"} back in one old combined refund, with no refund record for each joiner`);
  }
}

/** Step 4. Returns whether this run posted it: one the live ledger posted has had its shares collected, or not, by its own door. */
async function postReceipt(tx: Tx, context: TrialContext, { settlement, joiners, isPaid }: Group): Promise<boolean> {
  if (!isPaid) return false;
  if (!settlement.paidAt) throw new GroupLeftOut("DATE_UNKNOWN", "nothing stored says when the organiser paid");
  const { postings } = planGroupSettlementShareLines({ settlement, children: currentPaymentShares(settlement, joiners) });
  // `paidAt` is when the app was told. Stripe's stored record of the charge comes first, as the live settle dates it and as an ordinary booking's does.
  const intent = settlement.source === "STRIPE" ? settlement.stripePaymentIntentId : null;
  const takenAt = intent ? (await readStripeCaptureTimes(tx, [intent])).get(intent) : undefined;
  return postGroupSettlementReceipt(tx, context.journal, settlement, postings, takenAt ?? settlement.paidAt, "hold");
}

/** What the organiser's payment did for a joiner, off the old ledger's own share line. */
async function readGroupMoney(tx: Tx, settlementId: string, bookingId: string, stillToHandBackCents: number): Promise<GroupMoney> {
  const line = await tx.bookingLedgerLine.findFirst({ where: { postingKey: groupSettlementShareKey(settlementId, bookingId) }, select: { kind: true, amountCents: true } });
  const cents = line?.amountCents ?? 0;
  return { shareCents: line?.kind === "CARD_CAPTURE" ? { card: cents, bank: 0 } : { card: 0, bank: cents }, stillToHandBackCents };
}

async function postAndJudge(tx: Tx, context: TrialContext, group: Group, starts: readonly BookingStart[]): Promise<TrialGroupJudged & { posted: boolean }> {
  const { settlement } = group;
  const say = context.money;
  const all = say(paidCentsOf(group.payments));
  /** A joiner's own refusal is the group's: what is wrong, on which booking, and that the rest goes with it. */
  const orLeaveOut = <Step extends { kind: string }>(step: Step | TrialLeftOut): Exclude<Step, TrialLeftOut> => {
    if (step.kind !== "LEFT_OUT") return step as Exclude<Step, TrialLeftOut>;
    const { bookingId, reason, detail, gaps } = step as TrialLeftOut;
    if (reason === "GROUP_REFUND_NOT_RECORDED") throw new GroupLeftOut(reason, `joiner ${bookingId}: ${detail}`, gaps);
    const place = joinerShareCents(group.joiners.find((joiner) => joiner.id === bookingId)!.payment!);
    throw new GroupLeftOut("GROUP_JOINER_LEFT_OUT", `joiner ${bookingId}'s ${say(place)} place cannot be proved, so all ${all} of the group is left out. ${reason}: ${detail}`, gaps, { bookingId, reason });
  };

  const acknowledgementsGone = [];
  for (const start of starts) acknowledgementsGone.push(...orLeaveOut(await postChargeHistory(tx, context, start)).acknowledgementsGone);
  const receiptPosted = await postReceipt(tx, context, group);

  const held = new Map<string, HeldMoney>();
  for (const start of starts) held.set(start.bookingId, orLeaveOut(await postHeldMoney(tx, context, start)).money);
  const stillToHandBack = await postGroupHandBackHistory(tx, context.journal, settlement.id);
  const waiting = new Set<string>();
  const paidNow = new Set(currentPaymentShares(settlement, group.joiners).map((share) => share.bookingId));
  for (const { bookingId, paymentId } of starts) {
    if (await waitsForCredit(tx, bookingId)) {
      waiting.add(bookingId);
      continue;
    }
    if (receiptPosted && paidNow.has(bookingId)) await collectGroupReceipt(tx, context.journal, settlement.id, bookingId);
    await collectHeldMoney(tx, context, paymentId!, held.get(bookingId)!);
  }

  const refusal = await readFinalSaveRefusal(tx, settlement.id, ...starts.map((start) => start.bookingId));
  if (refusal) throw new GroupLeftOut("JOURNAL_REFUSED", refusal);

  const joiners: TrialGroupJoiner[] = [];
  let posted = false;
  for (const start of starts) {
    const { bookingId, paymentId, figures } = start;
    const leftOut = (reason: TrialRefusal, detail: string, gaps: TrialGap[] = []) => orLeaveOut({ kind: "LEFT_OUT", bookingId, reason, detail, gaps, figures } satisfies TrialLeftOut);
    const position = await readBookingJournalPosition(tx, bookingId);
    if (!position.inJournal) leftOut("SALE_WITHOUT_CHARGE", "the organiser paid for it, and nothing stored says what the club charged or kept");
    const groupMoney = await readGroupMoney(tx, settlement.id, bookingId, stillToHandBack.get(bookingId) ?? 0);
    const judged = await judgeHistory(tx, context, bookingId, paymentId, position, held.get(bookingId)!, start.journal.inJournal, groupMoney);
    if (judged.kind === "fails") leftOut("JOURNAL_WOULD_NOT_PASS", judged.detail, judged.gaps);
    else joiners.push({ bookingId, money: judged.money, notes: judged.notes });
    posted ||= postedMore(start.journal, position);
  }
  // A share left uncollected for account credit still to come is the one thing the census may say.
  const findings = (await readGroupSettlementCensus(tx, settlement.id)).filter((finding) => !(finding.kind === "GROUP_SHARE_UNAPPLIED" && finding.bookingId !== null && waiting.has(finding.bookingId)));
  if (findings.length > 0) {
    throw new GroupLeftOut("JOURNAL_WOULD_NOT_PASS", `the journal would not hold the group's payment right: ${findings.map(({ kind, identity }) => `${kind} (${identity})`).join("; ")}`,
      findings.map(({ kind, cents }) => ({ ...figure(`${kind} (the second figure is what is explained)`, cents, 0), holder: "ledger" })));
  }
  // Xero tells the app of a bank transfer after it arrived; the app itself saw a card payment made.
  const notes: TrialNote[] = receiptPosted && settlement.source !== "STRIPE" ? [{ kind: "DAY_NOT_PROVED", cents: settlement.amountCents }] : [];
  return { joiners, notes, acknowledgementsGone, posted };
}

/**
 * Post one settlement's whole history with every joiner it paid for, in the caller's transaction, and judge it. Returns what
 * it came to, whole or left out whole; the caller rolls it back. A failure of the transaction itself is thrown.
 */
export async function postGroupHistory(tx: Tx, settlementId: string, context: TrialContext, onGlobalLock?: () => void): Promise<TrialGroupOutcome> {
  // The organiser's booking never changes for a settlement; which joiners they paid for is read under the global key.
  const { groupBooking: { organiserBookingId } } = await tx.groupBookingSettlement.findUniqueOrThrow({ where: { id: settlementId }, select: { groupBooking: { select: { organiserBookingId: true } } } });
  await lockBookingsForBackPost(tx, async () => {
    const joiners = await tx.booking.findMany({ where: { parentBookingId: organiserBookingId, ...PAID_JOINER_WHERE }, orderBy: { id: "asc" }, select: { id: true } });
    return [organiserBookingId, ...joiners.map((joiner) => joiner.id)];
  }, onGlobalLock);
  const group = await readGroup(tx, settlementId);
  const starts: BookingStart[] = [];
  for (const joiner of group.joiners) starts.push(await readBookingStart(tx, joiner.id));
  const named = { settlementId, organiserBookingId, payments: group.payments };
  const leftOut = async ({ reason, detail, gaps, joiner }: GroupLeftOut): Promise<TrialGroupLeftOut> => {
    const outcome: TrialGroupLeftOut = { kind: "GROUP_LEFT_OUT", ...named, reason, detail, gaps, joiner, figures: starts.map(({ bookingId, figures }) => ({ bookingId, ...figures })) };
    // A refusal can be the database's, which then answers nothing more in this transaction; its words name no record.
    return reason === "JOURNAL_REFUSED" || joiner?.reason === "JOURNAL_REFUSED" ? outcome : inLastingNames(tx, starts, outcome);
  };
  if (group.joiners.length === 0 && group.payments.every((payment) => payment.which === "paid for nobody")) return { kind: "GROUP_NOTHING_PAID_FOR", ...named };
  try {
    await refuseUnprovable(tx, group, context.money);
    const { posted, ...judged } = await postAndJudge(tx, context, group, starts);
    return { kind: posted ? "GROUP_READY" : "GROUP_ALREADY_POSTED", ...named, ...judged };
  } catch (error) {
    if (error instanceof GroupLeftOut) return leftOut(error);
    if (error instanceof HistoryDateUnknown) return leftOut(new GroupLeftOut("DATE_UNKNOWN", error.message));
    if (error instanceof GroupHandBackNotRecorded) {
      return leftOut(new GroupLeftOut("GROUP_REFUND_NOT_RECORDED", `${context.money(error.refundedCents)} went back to the organiser by bank transfer, and the hand-back records name ${context.money(error.recordedCents)} of it by joiner`,
        [figure("Refunded by bank transfer (the second figure is what the hand-back records name by joiner)", error.refundedCents, error.recordedCents)]));
    }
    if (isJournalRefusal(error)) return leftOut(new GroupLeftOut("JOURNAL_REFUSED", plainMessage(error, settlementId, ...starts.map((start) => start.bookingId))));
    throw error;
  }
}
