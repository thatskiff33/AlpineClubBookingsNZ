import type { Prisma } from "@prisma/client";
import logger from "../../logger";
import { lockMemberMoneyPayment, readMemberMoneyApplicationState } from "./application-read";
import { memberMoneyApplicationTotals } from "./application-state";
import { refundCloseOutIdentity } from "./booking-charges";
import { eventPosted, readBookingLiveChargeCents, readBookingTaxAnchorDate } from "./booking-journal-read";
import { lineDebtor, ownedBy, receiptFactContext } from "./booking-receipts";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { memberMoneyApplicationKeys, memberMoneyEventKeys, walkMemberMoneyChain, type MemberMoneyEventKey } from "./keys";
import type { MemberMoneyApplicationPlan, MemberMoneyLegPlan, MemberMoneySource } from "./plan";
import { releaseMemberMoneyRefundReservation } from "./post";
import {
  cardReceiptLine,
  fundRefundFromReceipt,
  groupReceiptFunding,
  refundFamily,
  refundFamilyOpenCents,
  refundFamilyTip,
  refundObligationChain,
  stripeKeyOfReservation,
  writeWithLiveCharge,
} from "./refund-family";
import { refundDebtor } from "./refund-obligations";
import type { CardRefundObligationRef } from "./refund-reservations";

/**
 * R14 FOR A "PAID ANOTHER WAY" CLOSE (#4516, Ledger M4c; owner decision of 2 Nov 2026, plan section 14a). In the
 * close's own transaction, after its record and its ledger line, under the `lock(1)` and Payment row it holds:
 *
 * 1. The closed row's reservations close without a refund (CLOSED_WITHOUT_REFUND), their funding reversed.
 * 2. Dr RP, Cr BANK for exactly what the treasurer paid back (`paid-another-way:<record>`), paying the family's
 *    live tip (each family's, where the row owed several debts: ALP-1262), funded from the receipts of the charges the allocation placed it on. Cash is never refused for a
 *    cap: the applications trim to what is open (design section 4). A close whose debt is not in the journal (a
 *    row raised before M4c, or one no door maps) still posts its bank cash, unapplied: Dr AR to the booking's
 *    owner, Cr BANK (#4516 review M3).
 * 3. A part close says what happens to the rest, as the treasurer chose, never by default:
 *    - "club-keeps": the rest of the debt is cleared into a retained booking charge, taxed like the charge, once
 *      per close record (`refund-close-out:<record>`, review M1), and the receipts that funded nothing collect it;
 *    - "still-owed": nothing more posts; the debt stays open for the rest, for a later refund or close.
 */

type Db = Prisma.TransactionClient;

/**
 * #5355 (review LOW 6): THE REVENUE LEG OF A CLOSE-OUT, for both its shapes (`postCloseOut`, and a declined hand-back
 * whose debt the journal does not hold). The first close-out under a record is a fresh charge, split under the
 * treatment in force on the booking's tax anchor date. A close-out posted AFTER an earlier one was reversed (a
 * hand-back kept, put back on the queue and kept again) repeats the split the first reversed one at the same gross
 * posted, read from its revenue line, so a tax setting edited in between cannot give the same kept money two treatments. The builder never
 * apportions a split (`frozenSplitProblem`), so the copy holds only at the same gross: a different amount kept is a
 * fresh charge.
 */
export async function closeOutRevenue(tx: Db, context: Parameters<typeof writeWithLiveCharge>[1], booking: { bookingId: string; lodgeId: string }, recordId: string, grossCents: number) {
  type RevenueLine = { amountCents: number; grossCents: number | null; netCents: number | null; taxCents: number | null; taxCode: string | null };
  const reversed: RevenueLine[] = [];
  await walkMemberMoneyChain(memberMoneyEventKeys.refundCloseOut(recordId), async (eventKey) => {
    const journal = (await tx.memberMoneyEvent.findUnique({ where: { eventKey },
      select: { journal: { select: { reversedBy: { select: { id: true } }, lines: { where: { account: "BOOKING_REVENUE" } } } } } }))?.journal ?? null;
    if (journal?.reversedBy && journal.lines[0]) reversed.push(journal.lines[0]);
    return journal;
  });
  const line = reversed.find((earlier) => (earlier.taxCode === null ? earlier.amountCents : earlier.grossCents) === grossCents);
  const copied = line
    ? { frozenTax: line.taxCode === null ? "untaxed" as const : { taxCode: line.taxCode, grossCents, netCents: line.netCents!, taxCents: line.taxCents! } }
    : null;
  return { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents, booking,
    ...(copied ?? { taxAnchorDate: await readBookingTaxAnchorDate(tx, booking.bookingId, context.zone) }),
    chargeIdentity: refundCloseOutIdentity(booking.bookingId, recordId), evidence: { recordId, restCents: grossCents } } as const;
}

export type PaidAnotherWayRest = "club-keeps" | "still-owed";

export interface PaidAnotherWayJournalClose {
  bookingId: string;
  /**
   * What was paid back and what was not, of each refund debt the closed row owed, in the order they are paid: together `amountCents` and
   * `restCents`. A row raised for a refund that had repaid several debts owes them all (ALP-1262). Null where the row's key maps to no debt:
   * its bank cash posts unapplied.
   */
  debts: ReadonlyArray<{ obligation: CardRefundObligationRef | null; amountCents: number; restCents: number }>;
  /** The completed close record (`ManualRefundTask`). */
  recordId: string;
  /** What the treasurer paid back. */
  amountCents: number;
  /** What was owed and not paid back: zero for a full close. */
  restCents: number;
  /** A part close's choice; null for a full close. */
  rest: PaidAnotherWayRest | null;
  /** The closed row's attempt keys: its reservations close without a refund. */
  attemptKeys: readonly string[];
  /** The charges the allocation placed the money on, in its order: their receipts fund the close. */
  transactionIds: readonly string[];
  /** #4518: a joiner's refund out of its group organiser's card: the settlement whose receipt funds the close. */
  groupSettlementId?: string | null;
  closedAt: Date;
  actorMemberId: string;
}

/** The R14 and, for a kept rest, the close-out. Returns the batches posted. */
export async function postPaidAnotherWayClose(tx: Db, context: BookingJournalContext, input: PaidAnotherWayJournalClose): Promise<number> {
  if (isBookingJournalInactive(context)) return 0;
  if (!(await eventPosted(tx, memberMoneyEventKeys.bookingCharge(input.bookingId)))) return 0;
  await lockMemberMoneyPayment(tx, input.bookingId);
  const at = receiptFactContext(context, input.closedAt);
  const { lodgeId } = await tx.booking.findUniqueOrThrow({ where: { id: input.bookingId }, select: { lodgeId: true } });
  const booking = { bookingId: input.bookingId, lodgeId };
  const owner = await refundDebtor(tx, input.bookingId, "plain");
  const debts = new Map<string | null, { amountCents: number; restCents: number }>();
  for (const { obligation, amountCents, restCents } of input.debts) {
    const live = obligation ? (await refundObligationChain(tx, obligation.scope, obligation.id)).live : null;
    const sum = debts.get(live);
    debts.set(live, { amountCents: (sum?.amountCents ?? 0) + amountCents, restCents: (sum?.restCents ?? 0) + restCents });
  }
  const unappliedCents = debts.get(null)?.amountCents ?? 0;
  const inJournal = [...debts].flatMap(([live, cents]) => (live === null ? [] : [{ live, ...cents }]));
  if (inJournal.length === 0) return postUnappliedClose(tx, at, { booking, owner, input });
  let posted = 0;

  const before = await readMemberMoneyApplicationState(tx, input.bookingId);
  const familyIds = new Set(inJournal.flatMap(({ live }) => refundFamily(before, live).members.map((o) => o.id)));
  for (const reservation of before.reservations.filter((r) => familyIds.has(r.obligationId) && input.attemptKeys.includes(stripeKeyOfReservation(r.attemptKey)))) {
    await releaseMemberMoneyRefundReservation(tx, at, { bookingId: input.bookingId, reservationId: reservation.id, reason: "CLOSED_WITHOUT_REFUND",
      source: { kind: "OFFICER_FACT", id: input.recordId, version: `closed:${reservation.attemptKey}` } });
    posted++;
  }
  const owed: Array<{ live: string; amountCents: number; restCents: number; tip: NonNullable<Awaited<ReturnType<typeof refundFamilyTip>>> }> = [];
  for (const debt of inJournal) {
    const tip = await refundFamilyTip(tx, at, booking, debt.live, owner);
    if (!tip) return posted;
    owed.push({ ...debt, tip });
  }
  const ownReceipts = (await Promise.all(input.transactionIds.map(async (id) => {
    const row = await tx.paymentTransaction.findUnique({ where: { id }, select: { stripePaymentIntentId: true } });
    const line = row?.stripePaymentIntentId ? await cardReceiptLine(tx, row.stripePaymentIntentId, input.bookingId) : null;
    return line ? [{ transactionId: id, line }] : [];
  }))).flat();
  const receipts = [...ownReceipts, ...await groupReceiptFunding(tx, input.groupSettlementId, input.bookingId)];

  // 2. R14: fund what each family's live funding does not already cover, from the allocation's receipts in order.
  const eventKey = memberMoneyEventKeys.paidAnotherWay(input.recordId);
  if (!(await eventPosted(tx, eventKey))) {
    const evidence = { recordId: input.recordId, rest: input.rest, restCents: input.restCents };
    const leg = { type: "amount" as const, booking, evidence };
    const debits: MemberMoneyLegPlan[] = [];
    const applications: MemberMoneyApplicationPlan[] = [];
    for (const [index, { live, tip, amountCents }] of owed.entries()) {
      if (amountCents <= 0) continue;
      const state = await readMemberMoneyApplicationState(tx, input.bookingId);
      const family = memberMoneyApplicationTotals(state).families.get(live);
      const payCents = Math.min(amountCents, Math.max(0, refundFamilyOpenCents(state, live)));
      let needed = Math.max(0, payCents - Math.max(0, (family?.funded ?? 0) - (family?.paid ?? 0) - (family?.reserved ?? 0)));
      for (const { transactionId, line } of receipts.filter((receipt) => ownedBy(tip, lineDebtor(receipt.line)))) {
        if (needed <= 0) break;
        const fundingKey = memberMoneyEventKeys.refundFunding(`${eventKey}:${transactionId}${index === 0 ? "" : `:${index}`}`);
        const funded = await fundRefundFromReceipt(tx, at, { bookingId: input.bookingId, receiptLineId: line.id, obligationKey: tip.key, amountCents: needed,
          fundingKey, trim: true, source: { kind: "OFFICER_FACT", id: input.recordId, version: fundingKey }, reason: "Fund a refund paid another way from its receipt" });
        needed -= funded?.fundedCents ?? 0;
        if (funded) posted++;
      }
      if (payCents > 0) applications.push({ key: memberMoneyApplicationKeys.application(eventKey, input.recordId, tip.key), source: { leg: debits.length }, obligationKey: tip.key, amountCents: payCents });
      debits.push({ ...leg, amountCents, account: "REFUND_PAYABLE", side: "DEBIT", debtor: lineDebtor(tip), obligationKey: tip.key });
    }
    if (unappliedCents > 0) {
      warnUnapplied(input, unappliedCents);
      debits.push({ ...leg, amountCents: unappliedCents, evidence: { ...evidence, unapplied: true }, account: "MEMBER_RECEIVABLE", side: "DEBIT", debtor: owner });
    }
    // No collection moves here, so C2 reads the charge as it stands.
    await writeWithLiveCharge(tx, at, { kind: "REFUND", eventKey, origin: "OFFICER", actorMemberId: input.actorMemberId,
      source: { kind: "OFFICER_FACT", id: input.recordId, version: eventKey }, reason: "Refund paid another way",
      legs: [...debits, { ...leg, amountCents: input.amountCents, account: "BANK", side: "CREDIT" }], applications,
    }, { liveChargeCents: await readBookingLiveChargeCents(tx, input.bookingId) });
    posted++;
  }

  // 3. The rest the club keeps: a retained charge, paid from each debt, and collected from what the receipts still hold.
  const kept = owed.filter(({ restCents }) => restCents > 0);
  if (input.rest === "club-keeps" && kept.length > 0) {
    posted += await postCloseOut(tx, at, { booking, debts: kept.map(({ live, tip, restCents }) => ({ rootKey: live, tip, restCents })), receipts, recordId: input.recordId,
      eventKey: memberMoneyEventKeys.refundCloseOut(input.recordId), actorMemberId: input.actorMemberId, reason: "Part refund paid another way: the club keeps the rest" });
  }
  return posted;
}

/**
 * A CLOSE-OUT: the rest of a refund debt the club keeps, cleared into a retained booking charge taxed like the
 * charge (on the booking's tax anchor date), paid from each debt's live tip for what is still open, and collected
 * from what `receipts` still hold, in their order. One per close record (`refundCloseOutIdentity`), under `eventKey`:
 * a part "Paid another way" close's own key, or (#5355) the chain tip of a declined hand-back's, so a hand-back kept,
 * put back on the queue and kept again posts again. A replay of a posted key posts nothing. Returns the batches posted.
 */
export async function postCloseOut(tx: Db, context: Parameters<typeof writeWithLiveCharge>[1], args: {
  booking: { bookingId: string; lodgeId: string };
  /** What the club keeps of each debt: together the component's gross. */
  debts: ReadonlyArray<{ rootKey: string; tip: NonNullable<Awaited<ReturnType<typeof refundFamilyTip>>>; restCents: number }>;
  receipts: ReadonlyArray<{ transactionId: string; line: Parameters<typeof lineDebtor>[0] & { id: string } }>;
  /** The record the kept money is the club's by: a close record, or a declined hand-back's task. */
  recordId: string;
  eventKey: MemberMoneyEventKey;
  actorMemberId: string | null;
  reason: string;
}): Promise<number> {
  const { booking, debts, eventKey } = args;
  const restCents = debts.reduce((sum, debt) => sum + debt.restCents, 0);
  const input = { recordId: args.recordId, actorMemberId: args.actorMemberId };
  if (await eventPosted(tx, eventKey)) return 0;
  const state = await readMemberMoneyApplicationState(tx, booking.bookingId);
  const totals = memberMoneyApplicationTotals(state);
  const liveBefore = await readBookingLiveChargeCents(tx, booking.bookingId);
  const liveAfter = liveBefore + restCents;
  const evidence = { recordId: input.recordId, restCents };
  const debits: MemberMoneyLegPlan[] = [];
  const applications: MemberMoneyApplicationPlan[] = [];
  const keptOnCharge = new Map<(typeof state.obligations)[number], number>();
  for (const { rootKey, tip, restCents: cents } of debts) {
    const payCents = Math.min(cents, Math.max(0, refundFamilyOpenCents(state, rootKey)));
    if (payCents > 0) applications.push({ key: memberMoneyApplicationKeys.application(eventKey, input.recordId, tip.key), source: { leg: debits.length }, obligationKey: tip.key, amountCents: payCents });
    debits.push({ type: "amount", account: "REFUND_PAYABLE", side: "DEBIT", amountCents: cents, debtor: lineDebtor(tip), booking, obligationKey: tip.key, evidence });
    const charge = state.obligations.find((o) => o.kind === "CHARGE" && ownedBy(o, lineDebtor(tip)) && !state.obligations.some((c) => memberMoneyApplicationKeys.succeeds(c.key, o.key)));
    if (charge) keptOnCharge.set(charge, (keptOnCharge.get(charge) ?? 0) + cents);
  }
  let uncollected = Math.max(0, liveAfter - totals.collected);
  for (const [charge, cents] of keptOnCharge) {
    let collectable = Math.min(cents, uncollected);
    for (const { transactionId, line } of args.receipts.filter((receipt) => ownedBy(charge, lineDebtor(receipt.line)))) {
      if (collectable <= 0) break;
      const room = (state.sources.find((s) => s.id === line.id)?.amountCents ?? 0) - (totals.sources.get(line.id) ?? 0);
      const collected = Math.min(collectable, room);
      if (collected <= 0) continue;
      applications.push({ key: memberMoneyApplicationKeys.application(eventKey, transactionId, charge.key), source: { lineId: line.id }, obligationKey: charge.key, amountCents: collected });
      collectable -= collected;
      uncollected -= collected;
    }
  }
  const source: MemberMoneySource = { kind: "OFFICER_FACT", id: input.recordId, version: eventKey };
  await writeWithLiveCharge(tx, context, { kind: "ADJUSTMENT", eventKey, origin: "OFFICER", actorMemberId: input.actorMemberId, source,
    reason: args.reason, legs: [...debits, await closeOutRevenue(tx, context, booking, input.recordId, restCents)], applications }, { liveChargeCents: liveAfter });
  return 1;
}

const warnUnapplied = (input: PaidAnotherWayJournalClose, unappliedCents: number) => logger.warn({ bookingId: input.bookingId, debts: input.debts, recordId: input.recordId, unappliedCents },
  "A paid-another-way close's refund debt is not in the journal; its bank cash posts unapplied (#4516)");

/** Review M3: R14 for a close whose debt the journal does not hold, its bank cash on the owner's receivable. */
async function postUnappliedClose(tx: Db, context: Parameters<typeof writeWithLiveCharge>[1], args: {
  booking: { bookingId: string; lodgeId: string }; owner: Awaited<ReturnType<typeof refundDebtor>>; input: PaidAnotherWayJournalClose;
}): Promise<number> {
  const { booking, owner, input } = args;
  const eventKey = memberMoneyEventKeys.paidAnotherWay(input.recordId);
  if (await eventPosted(tx, eventKey)) return 0;
  warnUnapplied(input, input.amountCents);
  const evidence = { recordId: input.recordId, rest: input.rest, restCents: input.restCents, unapplied: true };
  const leg = { type: "amount" as const, amountCents: input.amountCents, booking, evidence };
  await writeWithLiveCharge(tx, context, { kind: "REFUND", eventKey, origin: "OFFICER", actorMemberId: input.actorMemberId,
    source: { kind: "OFFICER_FACT", id: input.recordId, version: eventKey }, reason: "Refund paid another way, not yet answered to a debt",
    legs: [{ ...leg, account: "MEMBER_RECEIVABLE", side: "DEBIT", debtor: owner }, { ...leg, account: "BANK", side: "CREDIT" }],
  }, { liveChargeCents: await readBookingLiveChargeCents(tx, booking.bookingId) });
  return 1;
}
