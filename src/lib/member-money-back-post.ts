import "server-only";

/**
 * THE MEMBER-MONEY TRIAL RUN: WHAT THE JOURNAL WOULD HOLD OF EVERY OLD BOOKING
 * (#4521, Ledger M9 part 2a; design `docs/design/member-money-ledger.md`
 * section 8 and R26). One booking per transaction, posted whole through the live
 * doors, judged, and ALWAYS ROLLED BACK: there is no way to ask it to save.
 *
 *   1. charges    `backPostBooking` with its whole-history option: the old
 *                 ledger's lines, then R01, an R26 for each edit and review, R04
 *   2. receipts   `postBookingReceipts`, one row at a time, oldest first
 *   3. money back `postMoneyBackHistory` (`-refunds.ts`), then each receipt
 *                 collects what the charge still owes, oldest first
 *   4. a voided bank refund note nobody has answered: the booking is left out
 *                 (owner decision D2)
 *   5. the journal's deferred checks, run now: they wait for a commit that never
 *                 comes, so without this a broken entry would read as ready
 *   6. judged by the censuses the live ledger answers to
 *
 * EXAMPLE. $300.00 paid by card in March, cut by $60.00 in April and refunded:
 * charge $240.00, received $300.00, refunded $60.00, left owing $0.00. It is
 * printed, and nothing is saved.
 *
 * NEVER GUESSED. A booking that cannot be proved is left out whole and listed
 * with its reason and both figures. Every event takes the day its own record
 * says (`-dates.ts`), never the day of the run. Where account credit is not in
 * the journal yet, the cash is posted and not collected, so the credit can go
 * first when part 3 posts it.
 *
 * GROUPS WAIT (ALP-1441). A place its organiser paid for is judged with its
 * whole group, so it is not run here: each paid group is listed once.
 *
 * CONCURRENCY (`INV-LOCK-001` to `003`). The locks are the booking-ledger
 * back-post's, taken only through `lockBookingForBackPost`; no new key, no new
 * order, no provider call. It holds the club-wide key about once a booking, so
 * it is for a restored copy, never the live site (`docs/MAINTENANCE.md`).
 */
import type { Prisma, PrismaClient } from "@prisma/client";

import { classifyVoidedBankRefundNote, isCardMoneyVoidReason } from "@/lib/bank-refund-void-scan";
import { backPostBooking, lockBookingForBackPost, type BackPostRunContext } from "@/lib/booking-ledger-back-post";
import { judgeBackPost } from "@/lib/booking-ledger-back-post-legacy";
import { BackPostRollback, cannotPost, errorMessage, figure, isLockTimeout } from "@/lib/booking-ledger-back-post-outcome";
import { acknowledgementName, type BackPostDisagreement } from "@/lib/booking-ledger-back-post-report";
import { CAPTURE_KIND_RECEIPTS, CAPTURE_KINDS } from "@/lib/booking-ledger-capture-kinds";
import type { BookingLedgerAcknowledgement } from "@/lib/booking-ledger-projection-census-report";
import { bookingHasConfirmationLines } from "@/lib/booking-ledger-read";
import { evaluateWithJournal, readBookingLedgerCensusRow } from "@/lib/booking-ledger-projection-census-store";
import { isCapturedPaymentStatus } from "@/lib/booking-payment-state";
import { getClubFormat } from "@/lib/club-format-settings";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { MemberMoneyPlanError, MemberMoneyPostingConflictError, MemberMoneyReservationRefused, groupSettlementPopulationIds, readBookingReceiptCensus, readBookingRefundCensus } from "@/lib/member-money";
import {
  isBookingJournalInactive,
  postBookingReceipts,
  readBookingCredit,
  readBookingJournalPosition,
  readBookingUnpostedCredit,
  resolveBookingMoneyPostingContext,
  readChargeCutSinceCollectedCents,
  runDeferredJournalChecks,
  stripeKeyOfReservation,
  type BookingJournalPosition,
} from "@/lib/member-money/doors";
import { formatCents } from "@/lib/utils";
import { HistoryDateUnknown, readReceiptDates, type ReceiptDate } from "@/lib/member-money-back-post-dates";
import { readSaleWithoutCharge } from "@/lib/member-money-back-post-sale";
import { postMoneyBackHistory, readRecordsNotInJournal, readRefundKeysStillToSend } from "@/lib/member-money-back-post-refunds";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { grossCapturedCents } from "@/lib/payment-transaction-status";
import { REFUND_CREDIT_NOTE_LINK_WHERE, REFUND_NOTE_LINK_ROLES } from "@/lib/xero-refund-note-status";
import { isTransactionContention, isTransactionTimeLimit } from "@/lib/prisma-errors";
import type { MemberMoneyTrial, TrialBookingFigures, TrialGap, TrialLeftOut, TrialLock, TrialMoney, TrialNote, TrialOutcome, TrialRefusal } from "@/lib/member-money-back-post-report";

type Tx = Prisma.TransactionClient;

/** Between two bookings, so whatever waits on the club-wide key gets a turn. */
export const TRIAL_PAUSE_MS = 250;

/** What every booking of a run is posted with: the booking-ledger back-post's own context, its whole-history option on, and how an amount is said. */
export type TrialContext = BackPostRunContext & { wholeHistory: true; money: (cents: number) => string };

/** Ends a booking's transaction with its outcome. Thrown for every booking, ready or not: this is the rollback. */
class TrialRollback extends Error {
  constructor(readonly outcome: TrialOutcome) {
    super("member-money trial: rolled back");
    this.name = "TrialRollback";
  }
}

const leftOut = (bookingId: string, reason: TrialRefusal, detail: string, figures: TrialBookingFigures | null, gaps: TrialGap[] = []): TrialLeftOut =>
  ({ kind: "LEFT_OUT", bookingId, reason, detail, gaps, figures });

// ---------------------------------------------------------------------------
// The steps, in order
// ---------------------------------------------------------------------------

/** One receipt on its own day: posted and held (`deferred`), or collected against what the charge still owes. */
const postReceipt = (tx: Tx, context: TrialContext, paymentId: string, { transactionId, receivedAt, reversedAt }: ReceiptDate, step: { collect: false; deferred: true } | { collect: true }) =>
  postBookingReceipts(tx, context.journal, { paymentId, decision: { transactionIds: [transactionId], effectiveAt: receivedAt, history: { reversedAt }, ...step } });

/**
 * The booking's cash, in and out. Every receipt posts first and is held; then the money back takes what it needs from
 * them; then each receipt collects what the charge still owes. Collected before the money back, an early payment would
 * fill the whole of today's charge, give some up again for its refund, and leave a later payment nothing to collect
 * when it was asked: $300.00 in, $60.00 back, $50.00 more in, on a charge of $290.00. With account credit still to
 * post the cash stays uncollected, or the credit would later be refused.
 */
async function postCashHistory(tx: Tx, context: TrialContext, input: { bookingId: string; paymentId: string }): Promise<{ dayNotProvedCents: number; byHandCents: number }> {
  const receipts = await readReceiptDates(tx, input.bookingId, input.paymentId);
  for (const receipt of receipts) {
    if (receipt.undatable) throw new HistoryDateUnknown(receipt.undatable);
    await postReceipt(tx, context, input.paymentId, receipt, { collect: false, deferred: true });
  }
  const { byHandCents } = await postMoneyBackHistory(tx, context.journal, input);
  if ((await readBookingUnpostedCredit(tx, input.bookingId)).rows === 0) {
    for (const receipt of receipts) await postReceipt(tx, context, input.paymentId, receipt, { collect: true });
  }
  return { byHandCents, dayNotProvedCents: receipts.reduce((sum, { toPost, proved, amountCents }) => sum + (toPost && !proved ? amountCents : 0), 0) };
}

/** The bank refund notes, a refund request's own included (#4391), Xero voided that no officer and no later record has answered: whether that money went back is a person's to say. */
async function openHandBackQuestions(tx: Tx, paymentId: string): Promise<{ detail: string; gaps: BackPostDisagreement[] } | null> {
  const links = await tx.xeroObjectLink.findMany({ where: { ...REFUND_CREDIT_NOTE_LINK_WHERE, role: { in: [...REFUND_NOTE_LINK_ROLES] }, localId: paymentId }, orderBy: { id: "asc" }, select: { id: true } });
  const open: Array<{ noteId: string; cents: number | null; waiting: boolean }> = [];
  for (const link of links) {
    const note = await classifyVoidedBankRefundNote(tx, link.id);
    if (!note) continue;
    const { classification } = note;
    if (classification.kind === "not-in-scope" || classification.kind === "handled" || classification.kind === "spare") continue;
    // A note that recorded a card refund, or its "Paid another way" close, asks nothing: that record says what went back.
    if (classification.kind === "unmatched" && isCardMoneyVoidReason(classification.reason)) continue;
    open.push({ noteId: note.link.xeroObjectId, waiting: classification.kind === "awaiting-heal" || classification.kind === "deferred", cents: classification.kind === "undo" ? classification.amountCents : classification.kind === "unmatched" ? classification.remainingCents : null });
  }
  if (open.length === 0) return null;
  const named = (notes: typeof open) => notes.map((note) => note.noteId).join(", ");
  const [waiting, asked] = [open.filter((note) => note.waiting), open.filter((note) => !note.waiting)];
  return {
    detail: [
      ...(asked.length > 0 ? [`voided Xero note(s) ${named(asked)} suggest money was paid back by bank. Did that transfer happen?`] : []),
      ...(waiting.length > 0 ? [`the app's nightly check has not finished with voided Xero note(s) ${named(waiting)}: run this again on a newer copy once the live site has`] : []),
    ].join("; "),
    gaps: open.flatMap((note) => (note.cents === null ? [] : [figure(`Refund on voided note ${note.noteId} (the second figure is what is proved)`, note.cents, 0)])),
  };
}

/** The old ledger's settlement lines of the booking, by where the money moved. */
async function readOldLedgerCash(tx: Tx, bookingId: string) {
  const lines = await tx.bookingLedgerLine.findMany({ where: { bookingId, side: "SETTLEMENT" }, select: { kind: true, amountCents: true } });
  const capturesTo = (card: boolean) => CAPTURE_KINDS.filter((kind) => (CAPTURE_KIND_RECEIPTS[kind].cash === "STRIPE_CLEARING") === card);
  const sum = (kinds: readonly string[]) => lines.filter((line) => kinds.includes(line.kind)).reduce((total, line) => total + line.amountCents, 0);
  return {
    receiptCents: sum(CAPTURE_KINDS),
    cardRefundCents: 0 - sum(["CARD_REFUND"]),
    handBackCents: 0 - sum(["BANK_REFUND"]),
    cardCents: sum([...capturesTo(true), "CARD_REFUND"]),
    bankAndCashCents: sum([...capturesTo(false), "BANK_REFUND"]),
  };
}

type Judgement = { kind: "passes"; money: TrialMoney; notes: TrialNote[] } | { kind: "fails"; detail: string; gaps: TrialGap[] };

const ledgerFigure = (identity: string, heldCents: number, foundCents: number): TrialGap => ({ ...figure(identity, heldCents, foundCents), holder: "ledger" });

/**
 * How much of a census finding is the live journal's own expected state (`docs/MAINTENANCE.md`), asked only of a booking
 * the journal already held. Two are, and no other: cash collected on a charge cut since, as far as the cut goes, and a
 * reservation for a card refund whose row is still open.
 */
async function expectedOfLiveJournal(tx: Tx, bookingId: string, paymentId: string): Promise<(finding: { kind: string; identity: string; cents: number }) => number> {
  const cutCents = await readChargeCutSinceCollectedCents(tx, bookingId);
  const stillToSend = await readRefundKeysStillToSend(tx, paymentId);
  return ({ kind, identity, cents }) => (kind === "OVER_COLLECTED" ? Math.min(cents, cutCents)
    : kind === "STRANDED_RESERVATION" && stillToSend.has(stripeKeyOfReservation(identity)) ? cents : 0);
}

/**
 * Whether the journal, as this transaction leaves it, is right for the booking.
 * Two things pass as notes: a refund no stored row names a debt for, and cash
 * left uncollected for account credit still to come. For a booking the journal
 * already held (`wasHeld`), so does what `expectedOfLiveJournal` names. Anything
 * else fails.
 * `said` is what the posting itself has to say: days and accounts no record proves.
 */
async function judgeHistory(tx: Tx, context: TrialContext, bookingId: string, paymentId: string | null, position: BookingJournalPosition, said: { dayNotProvedCents: number; byHandCents: number }, wasHeld: boolean): Promise<Judgement> {
  const gaps: TrialGap[] = [];
  const problems: string[] = position.capProblems.map((problem) => `cap broken, ${problem}`);
  const row = (await readBookingLedgerCensusRow(tx, bookingId, { handBacks: true }))!;
  const evaluation = evaluateWithJournal(row);
  const judged = judgeBackPost(evaluation, context.acknowledgements);
  if (judged.kind === "refuse") {
    const census = cannotPost(bookingId, judged.reason, judged.detail, evaluation, judged.stale);
    gaps.push(...census.disagreements);
    problems.push(judged.detail, ...evaluation.integrity.map((finding) => finding.kind), ...census.coverage);
  }
  const cash = await readOldLedgerCash(tx, bookingId);
  if (cash.cardCents !== position.cardCents) gaps.push(ledgerFigure("Card money", cash.cardCents, position.cardCents));
  if (cash.bankAndCashCents !== position.bankAndCashCents) gaps.push(ledgerFigure("Bank and cash money", cash.bankAndCashCents, position.bankAndCashCents));

  const credit = await readBookingUnpostedCredit(tx, bookingId);
  const notes: TrialNote[] = [];
  let unappliedCents = position.unappliedHandBackCents;
  if (paymentId !== null) {
    gaps.push(...await readRecordsNotInJournal(tx, { bookingId, paymentId }, row.handBacks));
    const expected = wasHeld ? await expectedOfLiveJournal(tx, bookingId, paymentId) : () => 0;
    const unexplained = (finding: { kind: string; identity: string; cents: number }) => {
      const explainedCents = expected(finding);
      if (finding.cents !== 0 && explainedCents === finding.cents) return;
      problems.push(`${finding.kind} (${finding.identity})`);
      gaps.push(ledgerFigure(`${finding.kind} (the second figure is what is explained)`, finding.cents, explainedCents));
    };
    for (const finding of await readBookingReceiptCensus(tx, paymentId)) {
      if (finding.kind === "UNAPPLIED_RECEIPT_ON_OPEN_CHARGE" && credit.rows > 0) continue;
      unexplained(finding);
    }
    for (const finding of await readBookingRefundCensus(tx, paymentId)) {
      if (finding.kind === "UNAPPLIED_CARD_REFUND" || finding.kind === "RESERVATION_SKIPPED_NO_RECEIPT") {
        unappliedCents += finding.cents;
        continue;
      }
      unexplained(finding);
    }
  }
  if (gaps.length > 0 || problems.length > 0) {
    return { kind: "fails", detail: `the journal would not agree with the old ledger: ${problems.join("; ") || "the money below"}`, gaps };
  }

  // Credit spent will take the receivable down, and credit given back up, once part 3 posts each.
  const leftOwingCents = position.receivableCents - credit.usedCents + credit.givenBackCents;
  const note = (kind: TrialNote["kind"], cents: number) => { if (cents > 0) notes.push({ kind, cents }); };
  note("UNAPPLIED_REFUND", unappliedCents);
  note("CREDIT_TO_COME", credit.usedCents);
  note("CREDIT_BACK_TO_COME", credit.givenBackCents);
  note("STILL_OWED", leftOwingCents);
  note("REFUND_STILL_OWED", position.refundPayableCents);
  note("PAID_MORE", -leftOwingCents);
  note("DAY_NOT_PROVED", said.dayNotProvedCents);
  note("BANK_ASSUMED", said.byHandCents);
  return { kind: "passes", notes, money: { chargeCents: position.chargeCents, receiptCents: cash.receiptCents, cardRefundCents: cash.cardRefundCents, handBackCents: cash.handBackCents, leftOwingCents } };
}

// ---------------------------------------------------------------------------
// One booking
// ---------------------------------------------------------------------------

async function readFigures(tx: Tx, bookingId: string): Promise<{ paymentId: string | null; awaitingCents: number; figures: TrialBookingFigures }> {
  const booking = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { status: true, finalPriceCents: true, payment: { select: { id: true, source: true, status: true, amountCents: true, refundedAmountCents: true, transactions: { orderBy: [...LEDGER_ROWS_OLDEST_FIRST], select: { status: true, amountCents: true } } } } } });
  const { payment } = booking;
  // A payment from before its rows were kept has only its own total to say what it took.
  const receivedCents = !payment ? 0 : payment.transactions.length > 0 ? grossCapturedCents(payment.transactions) : isCapturedPaymentStatus(payment.status) ? payment.amountCents : 0;
  const credit = await readBookingCredit(tx, bookingId);
  // Asked for by bank transfer and not paid yet: it joins the journal by the live door that takes the payment.
  const awaiting = payment?.source === "INTERNET_BANKING" && payment.status === "PENDING" && booking.status !== "CANCELLED" && booking.status !== "BUMPED";
  return { paymentId: payment?.id ?? null, awaitingCents: awaiting ? payment.amountCents : 0,
    figures: { priceCents: booking.finalPriceCents, payment: payment ? { cents: payment.amountCents, status: payment.status } : null, receivedCents, refundedCents: payment?.refundedAmountCents ?? 0, creditSpentCents: credit.usedCents, creditGivenBackCents: credit.givenBackCents } };
}

/**
 * What a record this transaction wrote is called in the report. Its id is fresh each run, so its own lasting name is
 * used instead, and two runs read the same: a ledger line's posting key, a seeded payment row's Stripe charge, a
 * refund's Stripe id. A key can hold another fresh id, so names are applied until nothing changes.
 */
async function readFreshNames(tx: Tx, bookingId: string): Promise<Map<string, string>> {
  const lines = await tx.bookingLedgerLine.findMany({ where: { bookingId }, orderBy: { id: "asc" }, select: { id: true, postingKey: true } });
  const rows = await tx.paymentTransaction.findMany({ where: { payment: { bookingId } }, orderBy: [...LEDGER_ROWS_OLDEST_FIRST], select: { id: true, kind: true, stripePaymentIntentId: true } });
  const refunds = await tx.paymentRefund.findMany({ where: { payment: { bookingId } }, orderBy: { id: "asc" }, select: { id: true, stripeRefundId: true } });
  return new Map([
    ...lines.flatMap((line) => (line.postingKey ? [[line.id, line.postingKey] as const] : [])),
    ...rows.map((row) => [row.id, `${row.kind} ${row.stripePaymentIntentId ?? "payment"}`] as const),
    ...refunds.map((refund) => [refund.id, refund.stripeRefundId] as const),
  ]);
}

async function inLastingNames(tx: Tx, bookingId: string, known: ReadonlyMap<string, string>, item: TrialLeftOut): Promise<TrialLeftOut> {
  const fresh = [...await readFreshNames(tx, bookingId)].filter(([id]) => !known.has(id));
  const lasting = (text: string): string => {
    const words = fresh.reduce((so, [id, name]) => so.replaceAll(id, name), text);
    return words === text ? text : lasting(words);
  };
  return { ...item, detail: lasting(item.detail), gaps: item.gaps.map((each) => ({ ...each, identity: lasting(each.identity) })) };
}

/**
 * Post one booking's whole money history in the caller's transaction, under its
 * locks, and judge it. Returns what it came to; the caller rolls it back. A
 * failure of the transaction itself is thrown.
 */
export async function postBookingHistory(tx: Tx, bookingId: string, context: TrialContext, onGlobalLock?: () => void): Promise<Exclude<TrialOutcome, { kind: "GROUP_WAITS" }>> {
  if (!(await lockBookingForBackPost(tx, bookingId, onGlobalLock))) {
    return { kind: "NOT_A_SALE", bookingId, receivedCents: 0, givenBackCents: 0, awaitingCents: 0, acknowledgementsGone: context.acknowledgements.filter((entry) => entry.bookingId === bookingId) };
  }
  const { paymentId, awaitingCents, figures } = await readFigures(tx, bookingId);
  const known = await readFreshNames(tx, bookingId);
  const before = await readBookingJournalPosition(tx, bookingId);
  const say = (words: string) => amountsInDollars(words, context.money);
  let gone: BookingLedgerAcknowledgement[];
  try {
    const charged = await backPostBooking(tx, bookingId, context);
    if (charged.kind === "CANNOT_POST") return leftOut(bookingId, charged.reason, say(charged.detail), figures, charged.disagreements);
    gone = charged.acknowledgementsGone;
  } catch (error) {
    if (isJournalRefusal(error)) return leftOut(bookingId, "JOURNAL_REFUSED", plainMessage(error, bookingId), figures);
    if (!(error instanceof BackPostRollback) || error.outcome.kind !== "CANNOT_POST") throw error;
    const { reason, detail, integrity, coverage, disagreements, staleAcknowledgements } = error.outcome;
    // A cancelled sale the old ledger never confirmed: what is missing is its day or its charge, and the differences follow from that.
    const sale = reason === "CENSUS_WOULD_NOT_PASS" && !(await bookingHasConfirmationLines(tx, bookingId)) ? await readSaleWithoutCharge(tx, bookingId, paymentId) : null;
    if (sale) return inLastingNames(tx, bookingId, known, leftOut(bookingId, sale.reason, sale.detail, figures, disagreements));
    const signedOff = staleAcknowledgements.flatMap((entry) => entry.foundCents.map((cents) => figure(`${acknowledgementName(entry)} difference (the first figure is what was signed off)`, entry.cents, cents)));
    return inLastingNames(tx, bookingId, known, leftOut(bookingId, reason, say([detail, ...coverage, ...integrity].join("; ")), figures, [...(error.figure ? [error.figure] : []), ...disagreements, ...signedOff]));
  }

  let said = { dayNotProvedCents: 0, byHandCents: 0 };
  if (paymentId !== null) {
    try {
      said = await postCashHistory(tx, context, { bookingId, paymentId });
    } catch (error) {
      if (isJournalRefusal(error)) return leftOut(bookingId, "JOURNAL_REFUSED", plainMessage(error, bookingId), figures);
      if (!(error instanceof HistoryDateUnknown)) throw error;
      return inLastingNames(tx, bookingId, known, leftOut(bookingId, "DATE_UNKNOWN", error.message, figures));
    }
    const question = await openHandBackQuestions(tx, paymentId);
    if (question) return leftOut(bookingId, "HAND_BACK_QUESTION", question.detail, figures, question.gaps);
  }

  // After the last posting and before the judging: a refusal here is one the commit would have made.
  try {
    await runDeferredJournalChecks(tx);
  } catch (error) {
    // Only a refusal is the journal's; running out of time, or losing a lock, is the transaction's.
    if (isTransactionContention(error) || isLockTimeout(error)) throw error;
    return leftOut(bookingId, "JOURNAL_REFUSED", `the database's own money checks refuse it at the final save: ${plainMessage(error, bookingId)}`, figures);
  }

  const position = await readBookingJournalPosition(tx, bookingId);
  if (!position.inJournal) {
    const sale = await readSaleWithoutCharge(tx, bookingId, paymentId);
    if (sale) return leftOut(bookingId, sale.reason, sale.detail, figures);
    const cash = await readOldLedgerCash(tx, bookingId);
    return { kind: "NOT_A_SALE", bookingId, receivedCents: cash.receiptCents, givenBackCents: cash.cardRefundCents + cash.handBackCents, awaitingCents, acknowledgementsGone: gone };
  }
  const judgement = await judgeHistory(tx, context, bookingId, paymentId, position, said, before.inJournal);
  if (judgement.kind === "fails") {
    return inLastingNames(tx, bookingId, known, leftOut(bookingId, "JOURNAL_WOULD_NOT_PASS", judgement.detail, figures, judgement.gaps));
  }
  return { kind: !before.inJournal || position.journals > before.journals ? "READY" : "ALREADY_POSTED", bookingId, money: judgement.money, notes: judgement.notes, acknowledgementsGone: gone };
}

/**
 * The old back-post's words with each amount in dollars: it writes raw cents, and its own report stays as it is. An
 * amount is a whole number standing alone, so a date, an id, a posting key and an issue number are left as they are.
 */
export const amountsInDollars = (words: string, money: (cents: number) => string) =>
  words.replace(/(?<![\w$#.:|/-])-?\d+(?![\w:|/-]|\.\d)/g, (cents) => money(Number(cents)));

const isJournalRefusal = (error: unknown) =>
  error instanceof MemberMoneyPlanError || error instanceof MemberMoneyReservationRefused || error instanceof MemberMoneyPostingConflictError;

/** An error's message on one line, with every record id but the booking's left out: a rolled-back record's id is fresh each run. */
function plainMessage(error: unknown, bookingId: string): string {
  return errorMessage(error).replace(/\s+/g, " ").trim().replace(/\bc[a-z0-9]{24}\b/g, (id) => (id === bookingId ? id : "<record>"));
}

/** What a transaction that failed says of its booking; a refusal of the journal's own is caught where the booking's dollars are known. */
function outcomeOfFailure(bookingId: string, error: unknown): TrialOutcome {
  const message = plainMessage(error, bookingId);
  if (isLockTimeout(error)) return leftOut(bookingId, "LOCK_TIMEOUT", `another writer held this booking's records too long (${message})`, null);
  if (isTransactionTimeLimit(error)) return leftOut(bookingId, "TOOK_TOO_LONG", `it did not finish within ${LOCK1_HOLDER_TRANSACTION_BUDGET.timeout / 1000} seconds`, null);
  return leftOut(bookingId, "UNEXPECTED_ERROR", message, null);
}

/** One booking, in a transaction that always throws its rollback. The only place this command opens one. */
async function tryBooking(client: Pick<PrismaClient, "$transaction">, bookingId: string, context: TrialContext): Promise<{ outcome: TrialOutcome; lock: TrialLock | null }> {
  let lockedAt: number | null = null;
  const lock = (): TrialLock | null => (lockedAt === null ? null : { bookingId, heldMs: Math.round(performance.now() - lockedAt) });
  try {
    await client.$transaction(async (tx) => {
      throw new TrialRollback(await postBookingHistory(tx, bookingId, context, () => { lockedAt ??= performance.now(); }));
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
    throw new Error("a trial transaction was saved instead of rolled back");
  } catch (error) {
    return { outcome: error instanceof TrialRollback ? error.outcome : outcomeOfFailure(bookingId, error), lock: lock() };
  }
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

type RunClient = Pick<PrismaClient, "$transaction" | "booking" | "groupBookingSettlement">;
type GroupWaiting = Extract<TrialOutcome, { kind: "GROUP_WAITS" }>;

/** Each paid group by its organiser's booking: what its places wait on. */
async function readPaidGroups(client: RunClient): Promise<Map<string, GroupWaiting>> {
  const settlements = await client.groupBookingSettlement.findMany({
    where: { id: { in: await groupSettlementPopulationIds(client as unknown as Tx) } }, orderBy: { id: "asc" },
    select: { id: true, amountCents: true, groupBooking: { select: { organiserBookingId: true } } },
  });
  const groups = new Map<string, GroupWaiting>();
  for (const { id, amountCents, groupBooking: { organiserBookingId } } of settlements) {
    const places = await client.booking.count({ where: { parentBookingId: organiserBookingId, organiserSettled: true } });
    groups.set(organiserBookingId, { kind: "GROUP_WAITS", settlementId: id, organiserBookingId, paidCents: amountCents, places });
  }
  return groups;
}

type RunBooking = { id: string; organiserSettled: boolean; parentBookingId: string | null };
const RUN_BOOKING_SELECT = { id: true, organiserSettled: true, parentBookingId: true } as const satisfies Prisma.BookingSelect;

export async function runMemberMoneyTrial(args: {
  client: RunClient;
  /** These bookings only, in this order; otherwise every booking by id. */
  bookingIds?: readonly string[] | null;
  /** The first so many bookings; a group's places do not count. */
  limit?: number | null;
  /** The owner's acknowledgement file, as the booking-ledger census reads it. */
  acknowledgements?: readonly BookingLedgerAcknowledgement[];
  /** Called as each booking finishes, so a long run shows progress. */
  onOutcome?: (outcome: TrialOutcome) => void;
  pauseMs?: number;
}): Promise<MemberMoneyTrial> {
  const acknowledgements = args.acknowledgements ?? [];
  const journal = await resolveBookingMoneyPostingContext();
  if (isBookingJournalInactive(journal)) throw new Error(`The trial has nothing to try: ${journal.detail}`);
  const format = await getClubFormat();
  const context: TrialContext = { journal, currency: format.currencyCode, acknowledgements, wholeHistory: true, money: (cents) => formatCents(cents, format) };
  const groups = await readPaidGroups(args.client);
  const outcomes: TrialOutcome[] = [];
  const locks: TrialLock[] = [];
  const listed = new Set<string>();
  const report = (outcome: TrialOutcome) => {
    outcomes.push(outcome);
    args.onOutcome?.(outcome);
  };
  const listGroup = (group: GroupWaiting) => {
    if (listed.has(group.settlementId)) return;
    listed.add(group.settlementId);
    report(group);
  };
  const named = args.bookingIds && args.bookingIds.length > 0 ? [...new Set(args.bookingIds)] : null;
  const limit = named ? null : args.limit ?? null;
  const seen = new Set<string>();
  let tried = 0;
  const one = async (booking: RunBooking) => {
    seen.add(booking.id);
    const group = booking.organiserSettled && booking.parentBookingId ? groups.get(booking.parentBookingId) : undefined;
    if (group) return listGroup(group);
    if (tried > 0) await new Promise((resolve) => setTimeout(resolve, args.pauseMs ?? TRIAL_PAUSE_MS));
    tried += 1;
    const { outcome, lock } = await tryBooking(args.client, booking.id, context);
    if (lock) locks.push(lock);
    report(outcome);
  };

  if (named) {
    const found = await args.client.booking.findMany({ where: { id: { in: named } }, orderBy: { id: "asc" }, select: RUN_BOOKING_SELECT });
    const missing = named.filter((id) => !found.some((booking) => booking.id === id));
    if (missing.length > 0) throw new Error(`No booking ${missing.join(", ")} in this database.`);
    for (const id of named) await one(found.find((booking) => booking.id === id)!);
  } else {
    let after: string | null = null;
    while (limit === null || tried < limit) {
      const page: RunBooking[] = await args.client.booking.findMany({ where: after === null ? {} : { id: { gt: after } }, orderBy: { id: "asc" }, take: 500, select: RUN_BOOKING_SELECT });
      if (page.length === 0) break;
      for (const booking of page) {
        if (limit !== null && tried >= limit) break;
        await one(booking);
      }
      after = page[page.length - 1]!.id;
    }
  }
  const whole = named === null && limit === null;
  // A group whose places have all gone still took the money, and is still owed its turn.
  if (whole) for (const group of groups.values()) listGroup(group);
  return { outcomes, locks, acknowledgementsNotFound: whole ? acknowledgements.filter((entry) => !seen.has(entry.bookingId)) : [] };
}
