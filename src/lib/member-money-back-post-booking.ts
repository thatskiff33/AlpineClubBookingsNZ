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
import { postBookingReceipts, postOrganiserExtraReceiptHistory, readBookingCredit, readBookingJournalPosition, readBookingUnpostedCredit, readChargeCutSinceCollectedCents, runDeferredJournalChecks, stripeKeyOfReservation, type BookingJournalPosition } from "@/lib/member-money/doors";
import { HistoryDateUnknown, readReceiptDates, type ReceiptDate } from "@/lib/member-money-back-post-dates";
import { isBookingOver, readSaleWithoutCharge } from "@/lib/member-money-back-post-sale";
import { JoinerRefundNotRecorded, postMoneyBackHistory, readRecordsNotInJournal, readRefundKeysStillToSend } from "@/lib/member-money-back-post-refunds";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { grossCapturedCents } from "@/lib/payment-transaction-status";
import { REFUND_CREDIT_NOTE_LINK_WHERE, REFUND_NOTE_LINK_ROLES } from "@/lib/xero-refund-note-status";
import { isTransactionContention } from "@/lib/prisma-errors";
import type { TrialBookingFigures, TrialGap, TrialLeftOut, TrialBookingOutcome, TrialMoney, TrialNote, TrialRefusal } from "@/lib/member-money-back-post-report";

type Tx = Prisma.TransactionClient;

/** What every booking of a run is posted with: the booking-ledger back-post's own context, its whole-history option on, and how an amount is said. */
export type TrialContext = BackPostRunContext & { wholeHistory: true; money: (cents: number) => string };

export const leftOut = (bookingId: string, reason: TrialRefusal, detail: string, figures: TrialBookingFigures | null, gaps: TrialGap[] = []): TrialLeftOut =>
  ({ kind: "LEFT_OUT", bookingId, reason, detail, gaps, figures });

// ---------------------------------------------------------------------------
// The steps, in order
// ---------------------------------------------------------------------------

type ReceiptStep = { collect: false; deferred: true } | { collect: true };

/** One receipt on its own day: posted and held (`deferred`), or collected against what the charge still owes. */
const postReceipt = (tx: Tx, context: TrialContext, paymentId: string, { transactionId, receivedAt, reversedAt }: ReceiptDate, step: ReceiptStep) =>
  postBookingReceipts(tx, context.journal, { paymentId, decision: { transactionIds: [transactionId], effectiveAt: receivedAt, history: { reversedAt }, ...step } });

/** What went in and out of a booking, posted, with the cash in still uncollected. */
export interface HeldMoney {
  receipts: readonly ReceiptDate[];
  dayNotProvedCents: number;
  byHandCents: number;
}

/**
 * The booking's cash, in and out. Every receipt posts first and is held; then the money back takes what it needs from
 * them; then each receipt collects what the charge still owes (`collectHeldMoney`). Collected before the money back, an
 * early payment would fill the whole of today's charge, give some up again for its refund, and leave a later payment
 * nothing to collect when it was asked: $300.00 in, $60.00 back, $50.00 more in, on a charge of $290.00.
 */
async function postCashHistory(tx: Tx, context: TrialContext, input: { bookingId: string; paymentId: string }): Promise<HeldMoney> {
  const all = await readReceiptDates(tx, input.bookingId, input.paymentId);
  const receipts: ReceiptDate[] = [];
  for (const receipt of all) {
    if (receipt.undatable) throw new HistoryDateUnknown(receipt.undatable);
    if (!receipt.organiserExtra) await postReceipt(tx, context, input.paymentId, receipt, { collect: false, deferred: true });
    // An extra the live ledger posted was collected, or not, by its own door.
    else if (!(await postOrganiserExtraReceiptHistory(tx, context.journal, { ...receipt, step: "hold" }))) continue;
    receipts.push(receipt);
  }
  const { byHandCents } = await postMoneyBackHistory(tx, context.journal, input);
  return { receipts, byHandCents, dayNotProvedCents: all.reduce((sum, { toPost, proved, amountCents }) => sum + (toPost && !proved ? amountCents : 0), 0) };
}

/** Each held receipt collects what the charge still owes, oldest first: after any account credit, which paid its part before the cash was asked for. */
export async function collectHeldMoney(tx: Tx, context: TrialContext, paymentId: string, { receipts }: HeldMoney): Promise<void> {
  for (const receipt of receipts) {
    if (receipt.organiserExtra) await postOrganiserExtraReceiptHistory(tx, context.journal, { ...receipt, step: "collect" });
    else await postReceipt(tx, context, paymentId, receipt, { collect: true });
  }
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
    open.push({ noteId: note.link.xeroObjectId, waiting: classification.kind === "awaiting-heal" || classification.kind === "deferred", cents: classification.kind === "undo" || classification.kind === "asked" ? classification.amountCents : classification.kind === "unmatched" ? classification.remainingCents : null });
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

/** A group joiner's part in the organiser's one payment. */
export interface GroupMoney {
  /** Their share of the receipt: its cash leg names no booking. */
  shareCents: { card: number; bank: number };
  /** Their share of a hand-back to the organiser that is still to pay: the old ledger has it as paid back since the cancel. */
  stillToHandBackCents: number;
}
const NO_GROUP_MONEY: GroupMoney = { shareCents: { card: 0, bank: 0 }, stillToHandBackCents: 0 };

type Judgement = { kind: "passes"; money: TrialMoney; notes: TrialNote[] } | { kind: "fails"; detail: string; gaps: TrialGap[] };

const ledgerFigure = (identity: string, heldCents: number, foundCents: number): TrialGap => ({ ...figure(identity, heldCents, foundCents), holder: "ledger" });

/**
 * How much of a census finding is the journal's own expected state (`docs/MAINTENANCE.md`). Two are, and no other:
 * money or account credit collected on a charge cut since, as far as the cut goes, and, where the journal already held
 * the booking (`wasHeld`), a reservation for a card refund whose row is still open.
 */
async function readExpected(tx: Tx, bookingId: string, paymentId: string, wasHeld: boolean): Promise<(finding: { kind: string; identity: string; cents: number }) => number> {
  const cutCents = await readChargeCutSinceCollectedCents(tx, bookingId);
  const stillToSend = wasHeld ? await readRefundKeysStillToSend(tx, paymentId) : new Set<string>();
  return ({ kind, identity, cents }) => (kind === "OVER_COLLECTED" ? Math.min(cents, cutCents)
    : kind === "STRANDED_RESERVATION" && stillToSend.has(stripeKeyOfReservation(identity)) ? cents : 0);
}

/**
 * Whether the journal, as this transaction leaves it, is right for the booking.
 * A refund no stored row names a debt for passes as a note. For a booking the
 * journal already held (`wasHeld`), and one account credit was spent on, so does
 * what `readExpected` names: credit, unlike this run's cash, collects on the day
 * it was spent, before any later cut. Anything else fails, and so does account
 * credit the journal still lacks: `-credit.ts` posts it before this is asked.
 * `said` is what the posting itself has to say: days and accounts no record proves. `group` is what a group's one payment
 * did for the booking, which the old ledger has on the booking and the journal on no booking, or not yet.
 */
export async function judgeHistory(tx: Tx, context: TrialContext, bookingId: string, paymentId: string | null, position: BookingJournalPosition, said: Pick<HeldMoney, "dayNotProvedCents" | "byHandCents">, wasHeld: boolean, group: GroupMoney = NO_GROUP_MONEY): Promise<Judgement> {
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
  const [cardCents, bankAndCashCents] = [cash.cardCents - group.shareCents.card, cash.bankAndCashCents - group.shareCents.bank + group.stillToHandBackCents];
  if (cardCents !== position.cardCents) gaps.push(ledgerFigure("Card money", cardCents, position.cardCents));
  if (bankAndCashCents !== position.bankAndCashCents) gaps.push(ledgerFigure("Bank and cash money", bankAndCashCents, position.bankAndCashCents));

  const credit = await readBookingCredit(tx, bookingId);
  const hasCredit = credit.usedCents > 0 || credit.givenBackCents > 0;
  const unposted = await readBookingUnpostedCredit(tx, bookingId);
  if (unposted.rows > 0) problems.push(`account credit the journal does not hold: ${context.money(unposted.usedCents)} spent and ${context.money(unposted.givenBackCents)} given back`);
  const notes: TrialNote[] = [];
  let unappliedCents = position.unappliedHandBackCents;
  if (paymentId !== null) {
    gaps.push(...await readRecordsNotInJournal(tx, { bookingId, paymentId }, row.handBacks));
    const expected = wasHeld || hasCredit ? await readExpected(tx, bookingId, paymentId, wasHeld) : () => 0;
    const unexplained = (finding: { kind: string; identity: string; cents: number }) => {
      const explainedCents = expected(finding);
      if (finding.cents !== 0 && explainedCents === finding.cents) return;
      problems.push(`${finding.kind} (${finding.identity})`);
      gaps.push(ledgerFigure(`${finding.kind} (the second figure is what is explained)`, finding.cents, explainedCents));
    };
    for (const finding of await readBookingReceiptCensus(tx, paymentId)) unexplained(finding);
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

  const leftOwingCents = position.receivableCents;
  const note = (kind: TrialNote["kind"], cents: number) => { if (cents > 0) notes.push({ kind, cents }); };
  note("UNAPPLIED_REFUND", unappliedCents);
  note("STILL_OWED", leftOwingCents);
  note("REFUND_STILL_OWED", position.refundPayableCents);
  note("PAID_MORE", -leftOwingCents);
  note("DAY_NOT_PROVED", said.dayNotProvedCents);
  note("BANK_ASSUMED", said.byHandCents);
  return { kind: "passes", notes, money: { chargeCents: position.chargeCents, receiptCents: cash.receiptCents, cardRefundCents: cash.cardRefundCents, handBackCents: cash.handBackCents - group.stillToHandBackCents, leftOwingCents,
    ...(hasCredit ? { credit: { spentCents: credit.usedCents, givenBackCents: credit.givenBackCents } } : {}) } };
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
  const awaiting = payment?.source === "INTERNET_BANKING" && payment.status === "PENDING" && !isBookingOver(booking.status);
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

/** An outcome's words and figures with each record these bookings gained in this transaction called by its lasting name. */
export async function inLastingNames<Item extends { detail: string; gaps: TrialGap[] }>(tx: Tx, starts: readonly Pick<BookingStart, "bookingId" | "names">[], item: Item): Promise<Item> {
  const fresh: Array<readonly [string, string]> = [];
  for (const { bookingId, names } of starts) fresh.push(...[...await readFreshNames(tx, bookingId)].filter(([id]) => !names.has(id)));
  const lasting = (text: string): string => {
    const words = fresh.reduce((so, [id, name]) => so.replaceAll(id, name), text);
    return words === text ? text : lasting(words);
  };
  return { ...item, detail: lasting(item.detail), gaps: item.gaps.map((each) => ({ ...each, identity: lasting(each.identity) })) };
}

/** A booking as its locks found it, before anything of it is posted. */
export interface BookingStart {
  bookingId: string;
  paymentId: string | null;
  awaitingCents: number;
  figures: TrialBookingFigures;
  /** The records it already had, which keep their own ids in the report. */
  names: ReadonlyMap<string, string>;
  journal: BookingJournalPosition;
}

export async function readBookingStart(tx: Tx, bookingId: string): Promise<BookingStart> {
  const { paymentId, awaitingCents, figures } = await readFigures(tx, bookingId);
  return { bookingId, paymentId, awaitingCents, figures, names: await readFreshNames(tx, bookingId), journal: await readBookingJournalPosition(tx, bookingId) };
}

/** Step 1: the old ledger's missing lines and every charge. Its outcome where the booking cannot be proved. */
export async function postChargeHistory(tx: Tx, context: TrialContext, start: BookingStart): Promise<{ kind: "charged"; acknowledgementsGone: BookingLedgerAcknowledgement[] } | TrialLeftOut> {
  const { bookingId, paymentId, figures } = start;
  const say = (words: string) => amountsInDollars(words, context.money);
  try {
    const charged = await backPostBooking(tx, bookingId, context);
    if (charged.kind === "CANNOT_POST") return leftOut(bookingId, charged.reason, say(charged.detail), figures, charged.disagreements);
    return { kind: "charged", acknowledgementsGone: charged.acknowledgementsGone };
  } catch (error) {
    if (isJournalRefusal(error)) return leftOut(bookingId, "JOURNAL_REFUSED", plainMessage(error, bookingId), figures);
    if (!(error instanceof BackPostRollback) || error.outcome.kind !== "CANNOT_POST") throw error;
    const { reason, detail, integrity, coverage, disagreements, staleAcknowledgements } = error.outcome;
    // A cancelled sale the old ledger never confirmed: what is missing is its day or its charge, and the differences follow from that.
    const sale = reason === "CENSUS_WOULD_NOT_PASS" && !(await bookingHasConfirmationLines(tx, bookingId)) ? await readSaleWithoutCharge(tx, bookingId, paymentId) : null;
    if (sale) return inLastingNames(tx, [start], leftOut(bookingId, sale.reason, sale.detail, figures, disagreements));
    const signedOff = staleAcknowledgements.flatMap((entry) => entry.foundCents.map((cents) => figure(`${acknowledgementName(entry)} difference (the first figure is what was signed off)`, entry.cents, cents)));
    return inLastingNames(tx, [start], leftOut(bookingId, reason, say([detail, ...coverage, ...integrity].join("; ")), figures, [...(error.figure ? [error.figure] : []), ...disagreements, ...signedOff]));
  }
}

const NO_MONEY: HeldMoney = { receipts: [], dayNotProvedCents: 0, byHandCents: 0 };

/** Steps 2 to 4: every receipt, held, then what went back. Its outcome where a day, a refund or an officer's answer is missing. */
export async function postHeldMoney(tx: Tx, context: TrialContext, start: BookingStart): Promise<{ kind: "held"; money: HeldMoney } | TrialLeftOut> {
  const { bookingId, paymentId, figures } = start;
  if (paymentId === null) return { kind: "held", money: NO_MONEY };
  try {
    const money = await postCashHistory(tx, context, { bookingId, paymentId });
    const question = await openHandBackQuestions(tx, paymentId);
    return question ? leftOut(bookingId, "HAND_BACK_QUESTION", question.detail, figures, question.gaps) : { kind: "held", money };
  } catch (error) {
    if (isJournalRefusal(error)) return leftOut(bookingId, "JOURNAL_REFUSED", plainMessage(error, bookingId), figures);
    if (error instanceof JoinerRefundNotRecorded) {
      const dollars = (cents: readonly number[]) => (cents.length === 0 ? "none" : cents.map(context.money).join(" and "));
      const held = error.inJournalCents.length === 0 ? "" : `, ${dollars(error.inJournalCents)} of it in the journal already`;
      return leftOut(bookingId, "GROUP_REFUND_NOT_RECORDED", `no record says which card refund paid which debt: ${dollars(error.closedDebtCents)} owed back and closed, ${dollars([...error.refundCents, ...error.inJournalCents])} refunded${held}`, figures);
    }
    if (!(error instanceof HistoryDateUnknown)) throw error;
    return inLastingNames(tx, [start], leftOut(bookingId, "DATE_UNKNOWN", error.message, figures));
  }
}

/** A failure of the transaction itself, never of what was posted in it: out of time (`isTransactionContention` covers P2028), a write conflict, or a lock not given. */
export const isTransactionFailure = (error: unknown): boolean => isTransactionContention(error) || isLockTimeout(error);

/** Step 5, after the last posting and before the judging: why the database would refuse the save, or null. */
export async function readFinalSaveRefusal(tx: Tx, ...ids: string[]): Promise<string | null> {
  try {
    await runDeferredJournalChecks(tx);
    return null;
  } catch (error) {
    // Only a refusal is the journal's; running out of time, or losing a lock, is the transaction's.
    if (isTransactionFailure(error)) throw error;
    return `the database's own money checks refuse it at the final save: ${plainMessage(error, ...ids)}`;
  }
}

/** A booking with its charges and money in the journal and its receipts still held. */
export interface HeldBooking {
  kind: "HELD";
  start: BookingStart;
  money: HeldMoney;
  acknowledgementsGone: BookingLedgerAcknowledgement[];
}

/** Steps 1 to 4. Its outcome where the booking cannot be proved. */
export async function holdBookingHistory(tx: Tx, context: TrialContext, start: BookingStart): Promise<HeldBooking | TrialLeftOut> {
  const charged = await postChargeHistory(tx, context, start);
  if (charged.kind === "LEFT_OUT") return charged;
  const held = await postHeldMoney(tx, context, start);
  return held.kind === "LEFT_OUT" ? held : { kind: "HELD", start, money: held.money, acknowledgementsGone: charged.acknowledgementsGone };
}

/** The held receipts collect; the booking's outcome where the journal refuses, else null. */
export async function collectBookingHistory(tx: Tx, context: TrialContext, { start: { bookingId, paymentId, figures }, money }: HeldBooking): Promise<TrialLeftOut | null> {
  try {
    if (paymentId !== null) await collectHeldMoney(tx, context, paymentId, money);
    return null;
  } catch (error) {
    if (!isJournalRefusal(error)) throw error;
    return leftOut(bookingId, "JOURNAL_REFUSED", plainMessage(error, bookingId), figures);
  }
}

/** Step 6: what the booking comes to, once everything is posted and the deferred checks have run. */
export async function judgeBookingHistory(tx: Tx, context: TrialContext, { start, money, acknowledgementsGone }: HeldBooking): Promise<TrialBookingOutcome> {
  const { bookingId, paymentId, awaitingCents, figures } = start;
  const position = await readBookingJournalPosition(tx, bookingId);
  if (!position.inJournal) {
    const sale = await readSaleWithoutCharge(tx, bookingId, paymentId);
    if (sale) return leftOut(bookingId, sale.reason, sale.detail, figures);
    const cash = await readOldLedgerCash(tx, bookingId);
    return { kind: "NOT_A_SALE", bookingId, receivedCents: cash.receiptCents, givenBackCents: cash.cardRefundCents + cash.handBackCents, awaitingCents, acknowledgementsGone };
  }
  const judgement = await judgeHistory(tx, context, bookingId, paymentId, position, money, start.journal.inJournal);
  if (judgement.kind === "fails") return inLastingNames(tx, [start], leftOut(bookingId, "JOURNAL_WOULD_NOT_PASS", judgement.detail, figures, judgement.gaps));
  return { kind: postedMore(start.journal, position) ? "READY" : "ALREADY_POSTED", bookingId, money: judgement.money, notes: judgement.notes, acknowledgementsGone };
}

/**
 * Post one booking's whole money history in the caller's transaction, under its
 * locks, and judge it. Returns what it came to; the caller rolls it back. A
 * failure of the transaction itself is thrown. One with account credit on it is
 * posted with its member's (`-credit.ts`), never here.
 */
export async function postBookingHistory(tx: Tx, bookingId: string, context: TrialContext, onGlobalLock?: () => void): Promise<TrialBookingOutcome> {
  if (!(await lockBookingForBackPost(tx, bookingId, onGlobalLock))) {
    return { kind: "NOT_A_SALE", bookingId, receivedCents: 0, givenBackCents: 0, awaitingCents: 0, acknowledgementsGone: context.acknowledgements.filter((entry) => entry.bookingId === bookingId) };
  }
  const start = await readBookingStart(tx, bookingId);
  const held = await holdBookingHistory(tx, context, start);
  if (held.kind === "LEFT_OUT") return held;
  const uncollected = await collectBookingHistory(tx, context, held);
  if (uncollected) return uncollected;
  const refusal = await readFinalSaveRefusal(tx, bookingId);
  return refusal ? leftOut(bookingId, "JOURNAL_REFUSED", refusal, start.figures) : judgeBookingHistory(tx, context, held);
}

/** Whether this transaction posted anything of the booking. */
export const postedMore = (before: BookingJournalPosition, after: BookingJournalPosition): boolean => !before.inJournal || after.journals > before.journals;

/**
 * The old back-post's words with each amount in dollars: it writes raw cents, and its own report stays as it is. An
 * amount is a whole number standing alone, so a date, an id, a posting key and an issue number are left as they are.
 */
export const amountsInDollars = (words: string, money: (cents: number) => string) =>
  words.replace(/(?<![\w$#.:|/-])-?\d+(?![\w:|/-]|\.\d)/g, (cents) => money(Number(cents)));

export const isJournalRefusal = (error: unknown) =>
  error instanceof MemberMoneyPlanError || error instanceof MemberMoneyReservationRefused || error instanceof MemberMoneyPostingConflictError;

/** An error's message on one line, with every record id but these left out: a rolled-back record's id is fresh each run. */
export function plainMessage(error: unknown, ...ids: string[]): string {
  return errorMessage(error).replace(/\s+/g, " ").trim().replace(/\bc[a-z0-9]{24}\b/g, (id) => (ids.includes(id) ? id : "<record>"));
}
