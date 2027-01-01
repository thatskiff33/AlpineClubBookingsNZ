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
 *   3. money back `postMoneyBackHistory` (`-refunds.ts`)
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

import { classifyVoidedBankRefundNote } from "@/lib/bank-refund-void-scan";
import { backPostBooking, lockBookingForBackPost, type BackPostRunContext } from "@/lib/booking-ledger-back-post";
import { judgeBackPost } from "@/lib/booking-ledger-back-post-legacy";
import { BackPostRollback, cannotPost, errorMessage, isLockTimeout } from "@/lib/booking-ledger-back-post-outcome";
import type { BackPostDisagreement } from "@/lib/booking-ledger-back-post-report";
import { CAPTURE_KINDS } from "@/lib/booking-ledger-capture-kinds";
import type { BookingLedgerAcknowledgement } from "@/lib/booking-ledger-projection-census-report";
import { evaluateWithJournal, readBookingLedgerCensusRow } from "@/lib/booking-ledger-projection-census-store";
import { getClubFormat } from "@/lib/club-format-settings";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { MemberMoneyPlanError, MemberMoneyPostingConflictError, MemberMoneyReservationRefused, groupSettlementPopulationIds, readBookingReceiptCensus, readBookingRefundCensus } from "@/lib/member-money";
import {
  isBookingJournalInactive,
  postBookingReceipts,
  readBookingJournalPosition,
  readBookingUnpostedCredit,
  resolveBookingMoneyPostingContext,
  runDeferredJournalChecks,
  type BookingJournalPosition,
} from "@/lib/member-money/doors";
import { HistoryDateUnknown, readReceiptDates } from "@/lib/member-money-back-post-dates";
import { postMoneyBackHistory } from "@/lib/member-money-back-post-refunds";
import type { MemberMoneyTrial, TrialBookingFigures, TrialLeftOut, TrialLock, TrialMoney, TrialNote, TrialOutcome, TrialRefusal } from "@/lib/member-money-back-post-report";

type Tx = Prisma.TransactionClient;

/** Between two bookings, so whatever waits on the club-wide key gets a turn. */
export const TRIAL_PAUSE_MS = 250;

/** What every booking of a run is posted with: the booking-ledger back-post's own context, its whole-history option on. */
export type TrialContext = BackPostRunContext & { wholeHistory: true };

/** Ends a booking's transaction with its outcome. Thrown for every booking, ready or not: this is the rollback. */
class TrialRollback extends Error {
  constructor(readonly outcome: TrialOutcome) {
    super("member-money trial: rolled back");
    this.name = "TrialRollback";
  }
}

const leftOut = (bookingId: string, reason: TrialRefusal, detail: string, figures: TrialBookingFigures | null, gaps: BackPostDisagreement[] = []): TrialLeftOut =>
  ({ kind: "LEFT_OUT", bookingId, reason, detail, gaps, figures });

const gap = (identity: string, columnCents: number, ledgerCents: number): BackPostDisagreement => ({ identity, columnCents, ledgerCents, deltaCents: columnCents - ledgerCents });

// ---------------------------------------------------------------------------
// The steps, in order
// ---------------------------------------------------------------------------

/**
 * Every receipt, oldest first, each on its own day. With account credit still
 * to post, the cash is posted and left uncollected: collected now it would fill
 * the charge, and the credit would later be refused.
 */
export async function postReceiptHistory(tx: Tx, context: TrialContext, input: { bookingId: string; paymentId: string }): Promise<void> {
  const creditFirst = (await readBookingUnpostedCredit(tx, input.bookingId)).rows > 0;
  for (const { transactionId, receivedAt, reversed, reversedAt } of await readReceiptDates(tx, input.bookingId, input.paymentId)) {
    if (reversed && !reversedAt) throw new HistoryDateUnknown(`nothing stored says when the payment on row ${transactionId} was taken back`);
    await postBookingReceipts(tx, context.journal, { paymentId: input.paymentId, decision: {
      transactionIds: [transactionId], effectiveAt: receivedAt, history: { reversedAt },
      ...(creditFirst ? { collect: false, deferred: true } : { collect: true }),
    } });
  }
}

/** The bank refund notes Xero voided that no officer and no later record has answered: whether that money went back is a person's to say. */
async function openHandBackQuestions(tx: Tx, paymentId: string): Promise<{ detail: string; gaps: BackPostDisagreement[] } | null> {
  const links = await tx.xeroObjectLink.findMany({ where: { localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", role: "REFUND_CREDIT_NOTE" }, orderBy: { id: "asc" }, select: { id: true } });
  const open: Array<{ noteId: string; cents: number | null }> = [];
  for (const link of links) {
    const note = await classifyVoidedBankRefundNote(tx, link.id);
    if (!note) continue;
    const { classification } = note;
    if (classification.kind === "not-in-scope" || classification.kind === "handled" || classification.kind === "spare") continue;
    open.push({ noteId: note.link.xeroObjectId, cents: classification.kind === "undo" ? classification.amountCents : classification.kind === "unmatched" ? classification.remainingCents : null });
  }
  if (open.length === 0) return null;
  return {
    detail: `voided Xero note(s) ${open.map((note) => note.noteId).join(", ")} suggest money was paid back by bank. Did that transfer happen?`,
    gaps: open.flatMap((note) => (note.cents === null ? [] : [gap(`Refund on voided note ${note.noteId} (found is what is proved)`, note.cents, 0)])),
  };
}

/** The old ledger's settlement lines of the booking, by where the money moved. */
async function readOldLedgerCash(tx: Tx, bookingId: string) {
  const lines = await tx.bookingLedgerLine.findMany({ where: { bookingId, side: "SETTLEMENT" }, select: { kind: true, amountCents: true } });
  const sum = (kinds: readonly string[]) => lines.filter((line) => kinds.includes(line.kind)).reduce((total, line) => total + line.amountCents, 0);
  return {
    receiptCents: sum(CAPTURE_KINDS),
    cardRefundCents: 0 - sum(["CARD_REFUND"]),
    handBackCents: 0 - sum(["BANK_REFUND"]),
    cardCents: sum(["CARD_CAPTURE", "CARD_REFUND"]),
    bankAndCashCents: sum(["BANK_RECEIPT", "CASH_RECORDED", "BANK_REFUND"]),
  };
}

type Judgement = { kind: "passes"; money: TrialMoney; notes: TrialNote[] } | { kind: "fails"; detail: string; gaps: BackPostDisagreement[] };

/**
 * Whether the journal, as this transaction leaves it, is right for the booking.
 * Two things pass as notes: a refund no stored row names a debt for, and cash
 * left uncollected for account credit still to come. Anything else fails.
 */
export async function judgeHistory(tx: Tx, context: TrialContext, bookingId: string, paymentId: string | null, position: BookingJournalPosition): Promise<Judgement> {
  const gaps: BackPostDisagreement[] = [];
  const problems: string[] = position.capProblems.map((problem) => `cap broken, ${problem}`);
  const evaluation = evaluateWithJournal((await readBookingLedgerCensusRow(tx, bookingId, { handBacks: true }))!);
  const judged = judgeBackPost(evaluation, context.acknowledgements);
  if (judged.kind === "refuse") {
    const census = cannotPost(bookingId, judged.reason, judged.detail, evaluation, judged.stale);
    gaps.push(...census.disagreements);
    problems.push(judged.detail, ...evaluation.integrity.map((finding) => finding.kind), ...census.coverage);
  }
  const cash = await readOldLedgerCash(tx, bookingId);
  if (cash.cardCents !== position.cardCents) gaps.push(gap("Card money (expected is the old ledger, found is the journal)", cash.cardCents, position.cardCents));
  if (cash.bankAndCashCents !== position.bankAndCashCents) gaps.push(gap("Bank and cash money (expected is the old ledger, found is the journal)", cash.bankAndCashCents, position.bankAndCashCents));

  const credit = await readBookingUnpostedCredit(tx, bookingId);
  const notes: TrialNote[] = [];
  let unappliedCents = 0;
  if (paymentId !== null) {
    for (const finding of await readBookingReceiptCensus(tx, paymentId)) {
      if (finding.kind === "UNAPPLIED_RECEIPT_ON_OPEN_CHARGE" && credit.rows > 0) continue;
      problems.push(`${finding.kind} (${finding.identity})`);
      gaps.push(gap(`${finding.kind} (found is what is explained)`, finding.cents, 0));
    }
    for (const finding of await readBookingRefundCensus(tx, paymentId)) {
      if (finding.kind === "UNAPPLIED_CARD_REFUND" || finding.kind === "RESERVATION_SKIPPED_NO_RECEIPT") {
        unappliedCents += finding.cents;
        continue;
      }
      problems.push(`${finding.kind} (${finding.identity})`);
      gaps.push(gap(`${finding.kind} (found is what is explained)`, finding.cents, 0));
    }
  }
  if (gaps.length > 0 || problems.length > 0) {
    return { kind: "fails", detail: `the journal would not agree with the old ledger: ${problems.join("; ") || "the money below"}`, gaps };
  }

  // Credit spent will take the receivable down, and credit given back up, once part 3 posts each.
  const leftOwingCents = position.receivableCents - credit.usedCents + credit.givenBackCents;
  const note = (kind: TrialNote["kind"], cents: number) => { if (cents > 0) notes.push({ kind, cents }); };
  note("UNAPPLIED_REFUND", unappliedCents);
  note("CREDIT_TO_COME", credit.usedCents + credit.givenBackCents);
  note("STILL_OWED", leftOwingCents);
  note("REFUND_STILL_OWED", position.refundPayableCents);
  note("PAID_MORE", -leftOwingCents);
  return { kind: "passes", notes, money: { chargeCents: position.chargeCents, receiptCents: cash.receiptCents, cardRefundCents: cash.cardRefundCents, handBackCents: cash.handBackCents, leftOwingCents } };
}

// ---------------------------------------------------------------------------
// One booking
// ---------------------------------------------------------------------------

async function readFigures(tx: Tx, bookingId: string): Promise<{ paymentId: string | null; figures: TrialBookingFigures }> {
  const booking = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { finalPriceCents: true, payment: { select: { id: true, amountCents: true, refundedAmountCents: true } } } });
  const { payment } = booking;
  return { paymentId: payment?.id ?? null, figures: { priceCents: booking.finalPriceCents, paidCents: payment?.amountCents ?? 0, refundedCents: payment?.refundedAmountCents ?? 0 } };
}

/** A line this transaction wrote has a fresh id each run, so a finding names it by its posting key instead, and two runs read the same. */
async function namingLinesByKey(tx: Tx, bookingId: string, texts: readonly string[]): Promise<string[]> {
  const lines = await tx.bookingLedgerLine.findMany({ where: { bookingId }, select: { id: true, postingKey: true } });
  return texts.map((text) => lines.reduce((words, line) => (line.postingKey ? words.replaceAll(line.id, line.postingKey) : words), text));
}

/**
 * Post one booking's whole money history in the caller's transaction, under its
 * locks, and judge it. Returns what it came to; the caller rolls it back. A
 * failure of the transaction itself is thrown.
 */
export async function postBookingHistory(tx: Tx, bookingId: string, context: TrialContext, onGlobalLock?: () => void): Promise<Exclude<TrialOutcome, { kind: "GROUP_WAITS" }>> {
  if (!(await lockBookingForBackPost(tx, bookingId, onGlobalLock))) {
    return { kind: "NOT_A_SALE", bookingId, movedCents: 0, acknowledgementsGone: context.acknowledgements.filter((entry) => entry.bookingId === bookingId) };
  }
  const { paymentId, figures } = await readFigures(tx, bookingId);
  const before = await readBookingJournalPosition(tx, bookingId);
  let gone: BookingLedgerAcknowledgement[];
  try {
    const charged = await backPostBooking(tx, bookingId, context);
    if (charged.kind === "CANNOT_POST") return leftOut(bookingId, charged.reason, charged.detail, figures, charged.disagreements);
    gone = charged.acknowledgementsGone;
  } catch (error) {
    if (isJournalRefusal(error)) return leftOut(bookingId, "JOURNAL_REFUSED", plainMessage(error, bookingId), figures);
    if (!(error instanceof BackPostRollback) || error.outcome.kind !== "CANNOT_POST") throw error;
    const { reason, detail, integrity, coverage, disagreements, staleAcknowledgements } = error.outcome;
    const found = await namingLinesByKey(tx, bookingId, integrity);
    const signedOff = staleAcknowledgements.flatMap((entry) => entry.foundCents.map((cents) => gap(`${entry.identity ?? entry.class ?? "Signed-off"} difference (expected is what was signed off)`, entry.cents, cents)));
    return leftOut(bookingId, reason, [detail, ...coverage, ...found].join("; "), figures, [...(error.figure ? [error.figure] : []), ...disagreements, ...signedOff]);
  }

  if (paymentId !== null) {
    try {
      await postReceiptHistory(tx, context, { bookingId, paymentId });
      await postMoneyBackHistory(tx, context.journal, { bookingId, paymentId });
    } catch (error) {
      if (isJournalRefusal(error)) return leftOut(bookingId, "JOURNAL_REFUSED", plainMessage(error, bookingId), figures);
      if (!(error instanceof HistoryDateUnknown)) throw error;
      return leftOut(bookingId, "DATE_UNKNOWN", error.message, figures);
    }
    const question = await openHandBackQuestions(tx, paymentId);
    if (question) return leftOut(bookingId, "HAND_BACK_QUESTION", question.detail, figures, question.gaps);
  }

  // After the last posting and before the judging: a refusal here is one the commit would have made.
  try {
    await runDeferredJournalChecks(tx);
  } catch (error) {
    if (isTimeLimit(error)) throw error;
    return leftOut(bookingId, "JOURNAL_REFUSED", `the database's own money checks refuse it at the final save: ${plainMessage(error, bookingId)}`, figures);
  }

  const position = await readBookingJournalPosition(tx, bookingId);
  if (!position.inJournal) {
    const cash = await readOldLedgerCash(tx, bookingId);
    return { kind: "NOT_A_SALE", bookingId, movedCents: cash.receiptCents + cash.cardRefundCents + cash.handBackCents, acknowledgementsGone: gone };
  }
  const judgement = await judgeHistory(tx, context, bookingId, paymentId, position);
  if (judgement.kind === "fails") {
    const [detail] = await namingLinesByKey(tx, bookingId, [judgement.detail]);
    return leftOut(bookingId, "JOURNAL_WOULD_NOT_PASS", detail!, figures, judgement.gaps);
  }
  return { kind: position.journals > before.journals ? "READY" : "ALREADY_POSTED", bookingId, money: judgement.money, notes: judgement.notes, acknowledgementsGone: gone };
}

/** Prisma's answer when a transaction runs past its time limit, or could not start inside it. */
const isTimeLimit = (error: unknown) => (error as { code?: unknown } | null)?.code === "P2028";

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
  if (isTimeLimit(error)) return leftOut(bookingId, "TOOK_TOO_LONG", `it ran past ${LOCK1_HOLDER_TRANSACTION_BUDGET.timeout / 1000} seconds`, null);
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
  const context: TrialContext = { journal, currency: (await getClubFormat()).currencyCode, acknowledgements, wholeHistory: true };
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
  const named = args.bookingIds && args.bookingIds.length > 0 ? args.bookingIds : null;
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
    for (const id of named) {
      await one(await args.client.booking.findUnique({ where: { id }, select: RUN_BOOKING_SELECT }) ?? { id, organiserSettled: false, parentBookingId: null });
    }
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
