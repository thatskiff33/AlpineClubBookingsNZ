import type { MemberMoneyOrigin, Prisma } from "@prisma/client";
import logger from "../../logger";
import { groupSettlementIdOfChild } from "../../group-organiser-paid";
import { ORGANISER_EXTRA_RECEIPT_REASON, ORGANISER_SHARE_RECEIPT_REASON } from "../../organiser-extra-state";
import { extraReceiptEvents } from "./extra-receipt-identity";
import { lockMemberMoneyPayment, readMemberMoneyApplicationState } from "./application-read";
import { memberMoneyApplicationTotals } from "./application-state";
import { keptCaptureIdentity } from "./booking-charges";
import { eventPosted, readBookingLiveChargeCents, readBookingTaxAnchorDate } from "./booking-journal-read";
import { CAPTURE_KINDS } from "../../booking-ledger-capture-kinds";
import { bookingReceiptEventKey, bookingReceiptRow, chargeObligation, lineDebtor, moveMergedDebtorResidue, ownedBy } from "./booking-receipts";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { memberMoneyApplicationKeys, memberMoneyEventKeys, walkMemberMoneyChain, type MemberMoneyEventKey } from "./keys";
import { MemberMoneyPlanError, type MemberMoneyApplicationPlan } from "./plan";
import { reverseMemberMoneyJournal } from "./post";
import {
  cardReceiptLine,
  fundRefundFromReceipt,
  groupReceiptFunding,
  memberMoneyChainTip,
  receiptCreditLine,
  refundFamilyOpenCents,
  refundFamilyTip,
  refundObligationChain,
  writeWithLiveCharge,
} from "./refund-family";
import { postRefundObligation, refundDebtor, withdrawRefundObligation } from "./refund-obligations";
import { closeOutRevenue, postCloseOut } from "./refund-closes";
import { LEDGER_ROWS_OLDEST_FIRST } from "../../payment-ledger-order";

/**
 * BANK AND CASH HAND-BACKS, AND A KEPT LATE CAPTURE (#4516, Ledger M4d). The officer resolutions M4c left open.
 *
 * A hand-back the club pays by bank transfer or in cash is a refund debt (R05, scope `hand-back`) raised with the
 * task, then paid (R14, `hand-back-paid:<task>`) when the treasurer marks it paid back. The payment is funded only
 * from the receipts the completion's allocation consumed, or, for a joiner the group's organiser paid for (M6b, #4518),
 * from the joiner's line of the group's receipt (`groupReceiptFunding`): its payment has no transaction to consume.
 * A task raised before this milestone has no R05, so its
 * payment posts unapplied (Dr AR, Cr BANK or CASH). Cash is never refused for a cap: the applied part trims to what
 * the debt still has open. Nothing here catches a refusal: it rolls the door back.
 *
 * A late capture the treasurer keeps records that the club holds it (`kept-capture:<intent>`): collected against the
 * booking where an invoice already bills it, otherwise a retained component. Approving that keep later reverses the
 * keep before the capture-return debt posts. Only a booking whose R01 is in the journal posts; an inactive journal
 * posts nothing.
 */

type Db = Prisma.TransactionClient;
type Account = "BANK" | "CASH";

const HAND_BACK_OWED = "Refund owed, to be paid by bank or in cash";
const APPEAL_HAND_BACK_OWED = "Refund owed: an approved appeal's concession, to be paid by bank or in cash";

/**
 * R05 for one hand-back task. Returns the obligation's key, or null when nothing posts. `concessionCents` is an approved
 * appeal's bank part: its give-back posts against approved goodwill first, by the same rule as the appeal's card
 * part (`postRefundObligation`'s concession legs, design R05), so the member's receivable is left at zero once paid.
 */
export async function postHandBackObligation(tx: Db, context: BookingJournalContext, input: {
  bookingId: string;
  taskId: string;
  amountCents: number;
  origin: MemberMoneyOrigin;
  actorMemberId?: string | null;
  debtorRead: "booking-row" | "plain";
  /** How much of it is that concession; none of it when left out. */
  concessionCents?: number;
}): Promise<MemberMoneyEventKey | null> {
  return postRefundObligation(tx, context, {
    bookingId: input.bookingId, scope: "hand-back", id: input.taskId, amountCents: input.amountCents,
    origin: input.origin, actorMemberId: input.actorMemberId, debtorRead: input.debtorRead,
    concessionCents: input.concessionCents, reason: input.concessionCents ? APPEAL_HAND_BACK_OWED : HAND_BACK_OWED,
  });
}

/**
 * #5197: a hand-back put back on the queue after its dismissal or rest withdrawal, posting its refund debt again so
 * the journal owes the member what the reopened task does. Its debt's trace decides how:
 * - the dismissal reversed its whole R05 (none live): an R05 for the task's amount at the chain's next key, with
 *   the reversed R05's own legs (an approved appeal's concession against goodwill only if that R05 carried it, #5480);
 * - a reduced hand-back's dismissal withdrew its open rest (`handBackRestWithdrawn`): that withdrawal reversed
 *   exactly, so the reductions stay and the rest is owed again;
 * - no trace (raised before the journal, or its R05 is live and nothing withdrew the rest): nothing posts.
 * Called with the reopen's status claim, so a replay finds the task open and never reaches here. Returns what posted.
 */
export async function restoreHandBackObligation(tx: Db, context: BookingJournalContext, input: {
  bookingId: string;
  taskId: string;
  amountCents: number;
  origin: MemberMoneyOrigin;
  actorMemberId: string | null;
  reason: string;
}): Promise<"reposted" | "rest-restored" | null> {
  if (isBookingJournalInactive(context)) return null;
  if (!(await eventPosted(tx, memberMoneyEventKeys.bookingCharge(input.bookingId)))) return null;
  await lockMemberMoneyPayment(tx, input.bookingId);
  const chain = await refundObligationChain(tx, "hand-back", input.taskId);
  if (!chain.live) {
    // The chain moved past its base only by reversing a posted R05: a debt that was never posted stays unposted.
    const reversed = await lastReversedHandBackObligation(tx, input.taskId);
    if (!reversed) return null;
    await postRefundObligation(tx, context, { bookingId: input.bookingId, scope: "hand-back", id: input.taskId, amountCents: input.amountCents,
      origin: input.origin, actorMemberId: input.actorMemberId, debtorRead: "booking-row", concessionCents: reversed.concessionCents, reason: input.reason });
    return "reposted";
  }
  const rest = await memberMoneyChainTip(tx, memberMoneyEventKeys.handBackRestWithdrawn(input.taskId));
  const withdrawal = await tx.memberMoneyEvent.findUnique({ where: { eventKey: rest }, select: { journal: { select: { id: true } } } });
  if (!withdrawal?.journal) return null;
  const reversal = memberMoneyEventKeys.reversal(withdrawal.journal.id);
  await reverseMemberMoneyJournal(tx, context, { reversesJournalId: withdrawal.journal.id, origin: input.origin, actorMemberId: input.actorMemberId,
    source: { kind: "BOOKING", id: input.bookingId, version: reversal }, reason: input.reason });
  // The mirror lands on the debtor the withdrawal named; one merged away since is carried to the owner, read under
  // the booking row the reopen holds, as a reversed refund debt's is (D4, #5191).
  const { lodgeId } = await tx.booking.findUniqueOrThrow({ where: { id: input.bookingId }, select: { lodgeId: true } });
  await moveMergedDebtorResidue(tx, context, { bookingId: input.bookingId, lodgeId }, await refundDebtor(tx, input.bookingId, "booking-row"), reversal);
  return "rest-restored";
}

/**
 * #5480: the hand-back R05 a dismissal last reversed, or null when the chain never posted one. `concessionCents` is
 * what its batch posted against goodwill, so the restore posts the debt exactly as the dismissal withdrew it and
 * never decides the concession a second time from the task (`INV-SSOT`).
 */
async function lastReversedHandBackObligation(tx: Db, taskId: string): Promise<{ eventKey: MemberMoneyEventKey; concessionCents: number } | null> {
  const reversedR05s: { eventKey: MemberMoneyEventKey; journalId: string }[] = [];
  await walkMemberMoneyChain(memberMoneyEventKeys.refundObligation("hand-back", taskId), async (eventKey) => {
    const journal = (await tx.memberMoneyEvent.findUnique({ where: { eventKey },
      select: { journal: { select: { id: true, reversedBy: { select: { id: true } } } } } }))?.journal ?? null;
    if (journal?.reversedBy) reversedR05s.push({ eventKey, journalId: journal.id });
    return journal;
  });
  const reversed = reversedR05s.at(-1);
  if (!reversed) return null;
  const goodwill = await tx.memberMoneyLine.aggregate({ where: { journalId: reversed.journalId, account: "GOODWILL" }, _sum: { amountCents: true } });
  return { eventKey: reversed.eventKey, concessionCents: goodwill._sum.amountCents ?? 0 };
}

/**
 * ALP-907 (owner decision, 18 Dec 2026): a cancellation's hand-back reopened for less than it was dismissed at, because
 * the payment has only that much cash still free, owes only that. Called after the restore, with the reopen's status
 * claim and under its locks, when the restore left a live debt (a kept hand-back's close-out reversed, or a reduced
 * one's rest restored): what is open drops to `amountCents`.
 * - Nothing has paid the debt: it is withdrawn whole and posted again for `amountCents` at the chain's next key, with
 *   the legs it carried, so it is still a whole debt that every later door can withdraw, close out or pay.
 * - A lost dispute already reduced it: the excess is withdrawn as a part (`handBackReopenedForLess`), beside the
 *   reductions, which stay.
 * Returns whether anything posted: nothing when the journal holds no live debt for the task, or it is open for no more.
 */
export async function lowerReopenedHandBackObligation(tx: Db, context: BookingJournalContext, input: {
  bookingId: string;
  taskId: string;
  amountCents: number;
  actorMemberId: string;
  reason: string;
}): Promise<boolean> {
  if (isBookingJournalInactive(context)) return false;
  if (!(await eventPosted(tx, memberMoneyEventKeys.bookingCharge(input.bookingId)))) return false;
  await lockMemberMoneyPayment(tx, input.bookingId);
  const { live } = await refundObligationChain(tx, "hand-back", input.taskId);
  if (!live) return false;
  const state = await readMemberMoneyApplicationState(tx, input.bookingId);
  const excessCents = refundFamilyOpenCents(state, live) - input.amountCents;
  if (excessCents <= 0) return false;
  const withdrawal = { bookingId: input.bookingId, scope: "hand-back" as const, id: input.taskId, actorMemberId: input.actorMemberId,
    reason: input.reason, senderKeyPrefix: `hand-back-reopen:${input.taskId}` };
  if ((memberMoneyApplicationTotals(state).families.get(live)?.paid ?? 0) > 0) {
    const eventKey = memberMoneyEventKeys.handBackReopenedForLess(await memberMoneyChainTip(tx, memberMoneyEventKeys.handBackRestWithdrawn(input.taskId)));
    return withdrawRefundObligation(tx, context, { ...withdrawal, part: { eventKey, amountCents: excessCents, debtorRead: "booking-row" } });
  }
  await withdrawRefundObligation(tx, context, withdrawal);
  const reversed = await lastReversedHandBackObligation(tx, input.taskId);
  await postRefundObligation(tx, context, { bookingId: input.bookingId, scope: "hand-back", id: input.taskId, amountCents: input.amountCents,
    origin: "OFFICER", actorMemberId: input.actorMemberId, debtorRead: "booking-row", concessionCents: reversed?.concessionCents, reason: input.reason });
  return true;
}

/**
 * ALP-1230 (`INV-PAY-195`): whether each hand-back marked paid left the club's BANK or its CASH, from its live R14
 * (`postHandBackPayment`). Absent where the journal has none: a booking outside its population, or a re-confirmed refund.
 */
export async function readHandBackPaidAccounts(db: Db, taskIds: readonly string[]): Promise<Map<string, Account>> {
  const accounts = new Map<string, Account>();
  for (const taskId of taskIds) {
    const eventKey = await memberMoneyChainTip(db, memberMoneyEventKeys.handBackPaid(taskId));
    const paid = await db.memberMoneyLine.findFirst({ where: { side: "CREDIT", account: { in: ["BANK", "CASH"] }, journal: { event: { eventKey } } }, select: { account: true } });
    if (paid) accounts.set(taskId, paid.account === "CASH" ? "CASH" : "BANK");
  }
  return accounts;
}

/** The live hand-back debt for this task, or the review debt a by-hand review posted in the same completion. */
async function liveHandBackDebt(tx: Db, taskId: string): Promise<MemberMoneyEventKey | null> {
  return (await refundObligationChain(tx, "hand-back", taskId)).live
    ?? (await refundObligationChain(tx, "review", taskId)).live;
}

/**
 * The receipt credit of one allocated transaction: its card capture, else the bank or cash receipt anchored on it.
 * A receipt's settlement line names its charge by `anchorId`, the pairing `bookingReceiptRow` makes for every receipt.
 */
async function receiptOfTransaction(tx: Db, transactionId: string, bookingId: string) {
  const row = await tx.paymentTransaction.findUnique({
    where: { id: transactionId },
    select: { id: true, stripePaymentIntentId: true, reason: true },
  });
  if (!row) return null;
  if (row.reason === ORGANISER_SHARE_RECEIPT_REASON) {
    const [receipt] = await groupReceiptFunding(tx, await groupSettlementIdOfChild(tx, bookingId), bookingId);
    return receipt ? { transactionId, line: receipt.line } : null;
  }
  if (row.reason === ORGANISER_EXTRA_RECEIPT_REASON) {
    const events = await extraReceiptEvents(tx, transactionId);
    for (const { eventKey } of events) {
      const line = await receiptCreditLine(tx, eventKey, bookingId);
      if (line) return { transactionId, line };
    }
    return null;
  }
  if (row.stripePaymentIntentId) {
    const line = await cardReceiptLine(tx, row.stripePaymentIntentId, bookingId);
    if (line) return { transactionId, line };
  }
  const settlements = await tx.bookingLedgerLine.findMany({
    where: { anchorId: transactionId, side: "SETTLEMENT", kind: { in: [...CAPTURE_KINDS] },
      reversesLineId: null, amountCents: { gt: 0 } },
    select: { id: true, kind: true, anchorId: true, reversesLineId: true, amountCents: true },
    orderBy: [{ postedAt: "asc" }, { id: "asc" }],
  });
  for (const settlement of settlements) {
    if (!bookingReceiptRow(settlement, [row])) continue;
    const line = await receiptCreditLine(tx, bookingReceiptEventKey(row, settlement), bookingId);
    if (line) return { transactionId, line };
  }
  return null;
}

/**
 * R14 when the treasurer marks a hand-back paid. `fundingTransactionIds` are the receipts the completion's
 * allocation consumed, and no others. A joiner's money came by its group's one payment, not a transaction of its own,
 * so `groupSettlementId` names the settlement whose receipt funds what those do not (#4518). Returns the batches posted.
 */
export async function postHandBackPayment(tx: Db, context: BookingJournalContext, input: {
  bookingId: string;
  taskId: string;
  cents: number;
  account: Account;
  fundingTransactionIds: readonly string[];
  allocation?: readonly { transactionId: string; cents: number }[];
  groupSettlementId?: string | null;
  actorMemberId: string | null;
  debtorRead: "booking-row" | "plain";
}): Promise<number> {
  if (isBookingJournalInactive(context) || input.cents <= 0) return 0;
  if (!(await eventPosted(tx, memberMoneyEventKeys.bookingCharge(input.bookingId)))) return 0;
  await lockMemberMoneyPayment(tx, input.bookingId);
  const eventKey = await memberMoneyChainTip(tx, memberMoneyEventKeys.handBackPaid(input.taskId));
  if (await eventPosted(tx, eventKey)) return 0;

  const { lodgeId } = await tx.booking.findUniqueOrThrow({ where: { id: input.bookingId }, select: { lodgeId: true } });
  const booking = { bookingId: input.bookingId, lodgeId };
  const owner = await refundDebtor(tx, input.bookingId, input.debtorRead);
  const live = await liveHandBackDebt(tx, input.taskId);
  const evidence = { taskId: input.taskId, account: input.account };
  const source = { kind: "OFFICER_FACT" as const, id: input.taskId, version: eventKey };
  const liveCharge = await readBookingLiveChargeCents(tx, input.bookingId);

  if (!live) {
    logger.warn({ bookingId: input.bookingId, taskId: input.taskId },
      "A hand-back payment's refund debt is not in the journal; its cash posts unapplied (#4516)");
    const leg = { type: "amount" as const, amountCents: input.cents, booking, evidence };
    await writeWithLiveCharge(tx, context, { kind: "REFUND", eventKey, origin: "OFFICER", actorMemberId: input.actorMemberId, source,
      reason: "Hand-back paid, not yet answered to a debt",
      legs: [{ ...leg, account: "MEMBER_RECEIVABLE", side: "DEBIT", debtor: owner }, { ...leg, account: input.account, side: "CREDIT" }],
    }, { liveChargeCents: liveCharge });
    return 1;
  }

  const tip = await refundFamilyTip(tx, context, booking, live, owner);
  if (!tip) {
    throw new MemberMoneyPlanError([`hand-back ${input.taskId} names a refund debt with no live tip, so its payment cannot post`]);
  }
  const state = await readMemberMoneyApplicationState(tx, input.bookingId);
  const applied = Math.min(input.cents, Math.max(0, refundFamilyOpenCents(state, live)));
  const ids = input.allocation?.map((part) => part.transactionId) ?? input.fundingTransactionIds;
  const consumed = (await Promise.all(ids.map((id) => receiptOfTransaction(tx, id, input.bookingId)))).flatMap((found) => (found ? [found] : []));
  const receipts = [...consumed, ...await groupReceiptFunding(tx, input.groupSettlementId, input.bookingId)]
    .filter((receipt) => ownedBy(tip, lineDebtor(receipt.line)));
  let needed = applied;
  let posted = 0;
  for (const { transactionId, line } of receipts) {
    if (needed <= 0) break;
    const fundingKey = memberMoneyEventKeys.refundFunding(`${eventKey}:${transactionId}`);
    const funded = await fundRefundFromReceipt(tx, context, { bookingId: input.bookingId, receiptLineId: line.id, obligationKey: tip.key,
      amountCents: Math.min(needed, input.allocation?.find((part) => part.transactionId === transactionId)?.cents ?? needed), fundingKey, trim: true, source: { ...source, version: fundingKey },
      reason: "Fund a hand-back from the receipt its payment was recorded on" });
    needed -= funded?.fundedCents ?? 0;
    if (funded) posted++;
  }

  const cash = { type: "amount" as const, booking, evidence };
  const legs = applied > 0
    ? [
        { ...cash, account: "REFUND_PAYABLE" as const, side: "DEBIT" as const, amountCents: applied, debtor: lineDebtor(tip), obligationKey: tip.key },
        ...(input.cents > applied ? [{ ...cash, account: "MEMBER_RECEIVABLE" as const, side: "DEBIT" as const, amountCents: input.cents - applied, debtor: owner }] : []),
        { ...cash, account: input.account, side: "CREDIT" as const, amountCents: input.cents },
      ]
    : [
        { ...cash, account: "MEMBER_RECEIVABLE" as const, side: "DEBIT" as const, amountCents: input.cents, debtor: owner },
        { ...cash, account: input.account, side: "CREDIT" as const, amountCents: input.cents },
      ];
  const applications: MemberMoneyApplicationPlan[] = applied > 0
    ? [{ key: memberMoneyApplicationKeys.application(eventKey, input.taskId, tip.key), source: { leg: 0 }, obligationKey: tip.key, amountCents: applied }]
    : [];
  await writeWithLiveCharge(tx, context, { kind: "REFUND", eventKey, origin: "OFFICER", actorMemberId: input.actorMemberId, source,
    reason: input.account === "CASH" ? "Hand-back paid in cash" : "Hand-back paid by bank transfer", legs, applications,
  }, { liveChargeCents: liveCharge });
  return posted + 1;
}

/**
 * #5355 (`INV-PAY-175`, owner decisions of 14 Nov 2026 on #4516, Q4): a hand-back the member declined, so the club
 * keeps it. Its live debt is closed out (`postCloseOut`, the part close's own rule): Dr refund payable for what is
 * still open, Cr booking revenue for `amountCents` gross, taxed as the booking was (its tax anchor date), and
 * collected from the receipts on the task's payment, oldest first, as far as they still hold money. Keyed by the
 * chain tip of `refund-close-out:<task>`, so a hand-back kept, put back on the queue (`reverseHandBackCloseOut`) and
 * kept again posts again, while a replay posts nothing. A second keep repeats the first's tax split
 * (`closeOutRevenue`).
 *
 * A task raised before M4d on a booking whose R01 is in the journal has no R05 (review MEDIUM 1): the kept money is
 * still the club's revenue, so it closes out unapplied, as `postUnappliedClose` posts a paid-another-way close whose
 * debt the journal does not hold: Dr the owner's receivable (`evidence.unapplied`), Cr booking revenue, at the
 * task's amount, under the same chain key, so a reopen reverses it and Mark paid then posts its R14 unapplied, as it
 * would have without the keep. Posting nothing is right only when the journal is not active for the booking: an
 * inactive journal, or no R01. Called after the dismissal's status claim, under its `lock(1)`,
 * booking row and Payment row; a refusal rolls the dismissal back. A debt whose open cents differ from the task's
 * amount (census-flagged drift) is not closed out at either figure: `"debt-differs"`, which the door refuses.
 */
export async function postHandBackCloseOut(tx: Db, context: BookingJournalContext, input: {
  bookingId: string;
  taskId: string;
  paymentId: string | null;
  amountCents: number;
  actorMemberId: string;
}): Promise<"posted" | "nothing" | "debt-differs"> {
  if (isBookingJournalInactive(context) || input.amountCents <= 0) return "nothing";
  if (!(await eventPosted(tx, memberMoneyEventKeys.bookingCharge(input.bookingId)))) return "nothing";
  await lockMemberMoneyPayment(tx, input.bookingId);
  const live = (await refundObligationChain(tx, "hand-back", input.taskId)).live;
  const eventKey = await memberMoneyChainTip(tx, memberMoneyEventKeys.refundCloseOut(input.taskId));
  if (await eventPosted(tx, eventKey)) return "nothing";
  const { lodgeId } = await tx.booking.findUniqueOrThrow({ where: { id: input.bookingId }, select: { lodgeId: true } });
  const booking = { bookingId: input.bookingId, lodgeId };
  const debtor = await refundDebtor(tx, input.bookingId, "booking-row");
  const reason = "Hand-back declined by the member: the club keeps it";
  if (!live) {
    await writeWithLiveCharge(tx, context, { kind: "ADJUSTMENT", eventKey, origin: "OFFICER", actorMemberId: input.actorMemberId, reason,
      source: { kind: "OFFICER_FACT", id: input.taskId, version: eventKey }, legs: [
        { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: input.amountCents, debtor, booking, evidence: { unapplied: true, recordId: input.taskId } },
        await closeOutRevenue(tx, context, booking, input.taskId, input.amountCents),
      ] }, { liveChargeCents: await readBookingLiveChargeCents(tx, input.bookingId) + input.amountCents });
    return "posted";
  }
  if (refundFamilyOpenCents(await readMemberMoneyApplicationState(tx, input.bookingId), live) !== input.amountCents) return "debt-differs";
  const tip = await refundFamilyTip(tx, context, booking, live, debtor);
  if (!tip) throw new MemberMoneyPlanError([`hand-back ${input.taskId} names a refund debt with no live tip, so the club cannot keep it`]);
  const rows = input.paymentId === null ? [] : await tx.paymentTransaction.findMany({ where: { paymentId: input.paymentId, amountCents: { gt: 0 } },
    orderBy: [...LEDGER_ROWS_OLDEST_FIRST], select: { id: true } });
  const receipts = (await Promise.all(rows.map(async ({ id }) => {
    const found = await receiptOfTransaction(tx, id, input.bookingId);
    return found && ownedBy(tip, lineDebtor(found.line)) ? [found] : [];
  }))).flat();
  return (await postCloseOut(tx, context, { booking, debts: [{ rootKey: live, tip, restCents: input.amountCents }], receipts, recordId: input.taskId, eventKey,
    actorMemberId: input.actorMemberId, reason })) > 0 ? "posted" : "nothing";
}

/**
 * #5355: a kept hand-back put back on the queue owes the member again. Its live close-out is reversed exactly (the
 * same copy-what-was-posted rule a restored debt follows, #5480), which reverses its application too, so the R05 it
 * paid is open again for what it carried and nothing is decided again from the task. With the reopen's status claim
 * and under its locks. No live close-out (a dismissal before #5355, or one whose journal posted nothing): nothing.
 */
export async function reverseHandBackCloseOut(tx: Db, context: BookingJournalContext, input: {
  bookingId: string;
  taskId: string;
  actorMemberId: string | null;
}): Promise<boolean> {
  if (isBookingJournalInactive(context)) return false;
  if (!(await eventPosted(tx, memberMoneyEventKeys.bookingCharge(input.bookingId)))) return false;
  await lockMemberMoneyPayment(tx, input.bookingId);
  const eventKey = await memberMoneyChainTip(tx, memberMoneyEventKeys.refundCloseOut(input.taskId));
  const kept = await tx.memberMoneyEvent.findUnique({ where: { eventKey }, select: { journal: { select: { id: true } } } });
  if (!kept?.journal) return false;
  await reverseMemberMoneyJournal(tx, context, { reversesJournalId: kept.journal.id, origin: "OFFICER", actorMemberId: input.actorMemberId,
    source: { kind: "BOOKING", id: input.bookingId, version: memberMoneyEventKeys.reversal(kept.journal.id) },
    reason: "Declined hand-back put back on the queue: the club no longer keeps it" });
  return true;
}

/** The kept capture's chain tip, so a reversed keep can be posted again when the treasurer keeps it a second time. */
async function keptCaptureKey(tx: Db, paymentIntentId: string): Promise<MemberMoneyEventKey> {
  return memberMoneyChainTip(tx, memberMoneyEventKeys.keptCapture(paymentIntentId));
}

/**
 * Record a late capture the treasurer keeps. `billedCents` is what an invoice already bills, so that part collects
 * the booking's charge and the rest is a retained component. Returns whether a batch posted.
 */
export async function postKeptCapture(tx: Db, context: BookingJournalContext, input: {
  bookingId: string;
  paymentIntentId: string;
  amountCents: number;
  actorMemberId: string | null;
  debtorRead: "booking-row" | "plain";
  billedCents: number;
}): Promise<boolean> {
  if (isBookingJournalInactive(context) || input.amountCents <= 0) return false;
  if (!(await eventPosted(tx, memberMoneyEventKeys.bookingCharge(input.bookingId)))) return false;
  await lockMemberMoneyPayment(tx, input.bookingId);
  const eventKey = await keptCaptureKey(tx, input.paymentIntentId);
  if (await eventPosted(tx, eventKey)) return false;
  const { lodgeId } = await tx.booking.findUniqueOrThrow({ where: { id: input.bookingId }, select: { lodgeId: true } });
  const booking = { bookingId: input.bookingId, lodgeId };
  const owner = await refundDebtor(tx, input.bookingId, input.debtorRead);
  const receipt = await cardReceiptLine(tx, input.paymentIntentId, input.bookingId);
  const receiptOwned = receipt && ownedBy(receipt, owner) ? receipt : null;
  if (receipt && !receiptOwned) {
    logger.warn({ bookingId: input.bookingId, paymentIntentId: input.paymentIntentId },
      "A kept capture's receipt names another debtor, so the keep does not collect it (#4516)");
  }
  const state = await readMemberMoneyApplicationState(tx, input.bookingId);
  const totals = memberMoneyApplicationTotals(state);
  const room = receiptOwned ? Math.max(0, receiptOwned.amountCents - (totals.sources.get(receiptOwned.id) ?? 0)) : 0;
  const liveBefore = await readBookingLiveChargeCents(tx, input.bookingId);
  const billedCents = Math.max(0, Math.min(input.amountCents, Number.isSafeInteger(input.billedCents) ? input.billedCents : 0));
  const unbilledCents = input.amountCents - billedCents;
  const liveCharge = liveBefore + unbilledCents;
  const evidence = { paymentIntentId: input.paymentIntentId };
  const source = { kind: "OFFICER_FACT" as const, id: input.paymentIntentId, version: eventKey };
  const obligationKey = receiptOwned && room > 0
    ? (await chargeObligation(tx, context, booking, owner, liveCharge))?.key ?? null
    : null;
  const collect = obligationKey === null ? 0 : Math.max(0, Math.min(input.amountCents, room, Math.max(0, liveCharge - totals.collected)));
  const applications: MemberMoneyApplicationPlan[] = collect > 0 && receiptOwned && obligationKey
    ? [{ key: memberMoneyApplicationKeys.application(eventKey, receiptOwned.id, obligationKey),
      source: { lineId: receiptOwned.id }, obligationKey, amountCents: collect }]
    : [];

  if (unbilledCents === 0) {
    await writeWithLiveCharge(tx, context, { kind: "ZERO", eventKey, origin: "OFFICER", actorMemberId: input.actorMemberId, source,
      reason: "Late capture kept: an invoice already bills it", applications }, { liveChargeCents: liveBefore });
    return true;
  }

  const identity = keptCaptureIdentity(input.bookingId, input.paymentIntentId);
  await writeWithLiveCharge(tx, context, { kind: "ADJUSTMENT", eventKey, origin: "OFFICER", actorMemberId: input.actorMemberId, source,
    reason: "Late capture kept by the treasurer",
    legs: [
      { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: unbilledCents, booking, debtor: owner, evidence },
      // #4632: a booking's charge, so the treatment in force when the booking was made, as every other door posts it.
      { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: unbilledCents, booking,
        taxAnchorDate: await readBookingTaxAnchorDate(tx, input.bookingId, context.zone), chargeIdentity: identity, evidence },
    ],
    applications }, { liveChargeCents: liveCharge });
  return true;
}

/** Reverse the keep, exactly, before an approved reopening posts the capture's return. Nothing when no keep is live. */
export async function reverseKeptCapture(tx: Db, context: BookingJournalContext, input: {
  bookingId: string;
  paymentIntentId: string;
  actorMemberId: string | null;
}): Promise<boolean> {
  if (isBookingJournalInactive(context)) return false;
  if (!(await eventPosted(tx, memberMoneyEventKeys.bookingCharge(input.bookingId)))) return false;
  const eventKey = await keptCaptureKey(tx, input.paymentIntentId);
  const kept = await tx.memberMoneyEvent.findUnique({ where: { eventKey }, select: { journal: { select: { id: true } } } });
  if (!kept?.journal) return false;
  await reverseMemberMoneyJournal(tx, context, { reversesJournalId: kept.journal.id, origin: "OFFICER", actorMemberId: input.actorMemberId,
    source: { kind: "BOOKING", id: input.bookingId, version: memberMoneyEventKeys.reversal(kept.journal.id) },
    reason: "Kept late capture approved for refund: the keep is reversed" });
  return true;
}
