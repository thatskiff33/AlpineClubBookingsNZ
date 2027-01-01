import "server-only";

/**
 * ONE OLD BOOKING'S WHOLE MONEY HISTORY, POSTED AND JUDGED (#4521, Ledger M9): the steps of the member-money trial run
 * (`member-money-back-post.ts`, which says what they are and always rolls them back). A group's places take the same
 * steps, together (`-group.ts`).
 */
import type { Prisma } from "@prisma/client";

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
import { MemberMoneyPlanError, MemberMoneyPostingConflictError, MemberMoneyReservationRefused, readBookingReceiptCensus, readBookingRefundCensus } from "@/lib/member-money";
import { postBookingReceipts, readBookingCredit, readBookingJournalPosition, readBookingUnpostedCredit, readChargeCutSinceCollectedCents, runDeferredJournalChecks, stripeKeyOfReservation, type BookingJournalPosition } from "@/lib/member-money/doors";
import { HistoryDateUnknown, readReceiptDates, type ReceiptDate } from "@/lib/member-money-back-post-dates";
import { readSaleWithoutCharge } from "@/lib/member-money-back-post-sale";
import { postMoneyBackHistory, readRecordsNotInJournal, readRefundKeysStillToSend } from "@/lib/member-money-back-post-refunds";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { grossCapturedCents } from "@/lib/payment-transaction-status";
import { isTransactionContention } from "@/lib/prisma-errors";
import type { TrialBookingFigures, TrialGap, TrialLeftOut, TrialMoney, TrialNote, TrialOutcome, TrialRefusal } from "@/lib/member-money-back-post-report";

type Tx = Prisma.TransactionClient;

/** What every booking of a run is posted with: the booking-ledger back-post's own context, its whole-history option on, and how an amount is said. */
export type TrialContext = BackPostRunContext & { wholeHistory: true; money: (cents: number) => string };

export const leftOut = (bookingId: string, reason: TrialRefusal, detail: string, figures: TrialBookingFigures | null, gaps: TrialGap[] = []): TrialLeftOut =>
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

/** The bank refund notes Xero voided that no officer and no later record has answered: whether that money went back is a person's to say. */
async function openHandBackQuestions(tx: Tx, paymentId: string): Promise<{ detail: string; gaps: BackPostDisagreement[] } | null> {
  const links = await tx.xeroObjectLink.findMany({ where: { localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", role: "REFUND_CREDIT_NOTE" }, orderBy: { id: "asc" }, select: { id: true } });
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
export function plainMessage(error: unknown, bookingId: string): string {
  return errorMessage(error).replace(/\s+/g, " ").trim().replace(/\bc[a-z0-9]{24}\b/g, (id) => (id === bookingId ? id : "<record>"));
}
