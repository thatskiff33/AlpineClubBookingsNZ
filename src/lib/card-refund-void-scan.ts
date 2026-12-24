/**
 * #6010 (owner decision, 24 Dec 2026, `INV-ADDPAY-069`): THE CARD REFUNDS
 * WHOSE XERO CREDIT NOTE WAS VOIDED OR RETIRED - who is still to be asked, and
 * the nightly tidy-up of the notes nobody needs to be asked about.
 * `card-refund-void-hold.ts` says how much of a payment's gap each note holds
 * back; this reads it across every card payment that has one, whether or not
 * the booking was ever invoiced in Xero (a kept late capture has an invoice of
 * its own), and with no grace period: an officer is told as soon as the app
 * has found the void.
 *
 * SPARES. A voided note the payment's other notes already cover holds nothing
 * today, but it would hold back the payment's NEXT refund, and an officer would
 * be asked about a note long since replaced. So each night, before the
 * missing-note list is read, such a note is marked `spare`
 * (`markSpareCardRefundVoids`), "none needed" ones included: that answer was
 * about a refund another note now covers. Until that run, a new refund on such
 * a payment may be asked about rather than raised.
 *
 * HOLDING NOTHING IS NOT BEING COVERED, and the mark is for good. A note can
 * hold nothing because another voided note took the gap, or because a refund
 * failed or a receipt was retired, so there is less for a note to answer. Such
 * a note stays unmarked, and may be asked about later: being asked twice is
 * the safer error (`readTidyWork`).
 *
 * "NONE NEEDED" OUTLIVED. A "none needed" note keeps the amount it was about
 * until something on this release trims it. An older release, back after a
 * rollback or still running during a deploy, can raise a note for that money,
 * or record a refund's failure, without trimming: the answer would then hold
 * back the next refund, and nobody would be asked. So the same nightly run
 * settles every such note (`settleOutlivedNoneNeeded`). A new
 * refund that lands before that run is the stated limit.
 */
import type { Prisma } from "@prisma/client";

import { writeBankRefundVoidMarker } from "@/lib/bank-refund-void-follow-up";
import { readBankRefundVoidMarker, readCardRefundVoidAnswerTakenBack } from "@/lib/bank-refund-void-marker";
import { readVoidedBankRefundNoteLinkIds } from "@/lib/bank-refund-void-scan";
import { formatBookingReference } from "@/lib/booking-reference";
import { readPaidAnotherWayCash, readPaidAnotherWayCloseShare } from "@/lib/card-refund-paid-another-way-cash";
import { readCardRefundVoidHold, type CardRefundVoidedNote } from "@/lib/card-refund-void-hold";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import logger from "@/lib/logger";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { isPostgresLockNotAvailable } from "@/lib/prisma-errors";
import { readPendingCardRefundReversalCents } from "@/lib/xero-card-refund-reversal-outbox";
import { retiredNotFoundInXero } from "@/lib/xero-missing-refund-note";
import { readRefundCreditNoteGap, type RefundCreditNoteGap } from "@/lib/xero-refund-credit-note-gap";

type Reader = Prisma.TransactionClient;

/** One voided or retired card refund note an officer is asked about. */
export interface CardRefundVoidToAnswer {
  linkId: string;
  paymentId: string;
  bookingId: string;
  bookingReference: string;
  creditNoteNumber: string | null;
  /** The refund money no note covers because of this void: what the answer is about. */
  heldCents: number;
  /** The note's own amount, or null when it cannot be read. */
  noteAmountCents: number | null;
  /** When the app found the note voided - not Xero's own void time. */
  foundVoidedAt: string;
  /** #5233: an operator retired the note because Xero does not hold it; Xero never voided it. */
  retiredNotFoundInXero: boolean;
  /** The member was paid back by bank, not by card (`CardRefundVoidedNote`). */
  paidByBank: boolean;
  /** An officer said it was handed back in cash (`CardRefundVoidedNote.noteWording`). */
  paidInCash: boolean;
  /** Why an officer said none was needed, before a refund on the payment failed and that answer was taken back; null when none was. */
  noneNeededBefore: { reason: string | null } | null;
}

/** The card payments with a voided note not marked done with, oldest first. */
async function readCandidatePaymentIds(db: Reader, options?: { includeNoneNeeded?: boolean }): Promise<string[]> {
  const linkIds = await readVoidedBankRefundNoteLinkIds(db, { source: "STRIPE", ...options });
  if (linkIds.length === 0) return [];
  const links = await db.xeroObjectLink.findMany({
    where: { id: { in: linkIds } },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    select: { localId: true },
  });
  return [...new Set(links.map((link) => link.localId))];
}

interface PaymentVoids {
  payment: { id: string; bookingId: string; refundedAmountCents: number };
  gap: RefundCreditNoteGap;
  notes: CardRefundVoidedNote[];
}

/** A payment's voided notes and what each holds, measured from its gap as it stands. */
export async function readPaymentVoids(db: Reader, paymentId: string): Promise<PaymentVoids | null> {
  const payment = await db.payment.findUnique({ where: { id: paymentId }, select: { id: true, bookingId: true, refundedAmountCents: true } });
  if (!payment) return null;
  const gap = await readRefundCreditNoteGap(payment, db);
  const hold = await readCardRefundVoidHold(db, paymentId, gap.cardGapCents);
  return { payment, gap, notes: hold.notes };
}

/**
 * Every voided or retired card refund note waiting on an officer's answer, and
 * the payments that could not be measured, so one of them never hides the
 * rest from the nightly alert. No lock, no write, no provider call.
 */
export async function readCardRefundVoidsToAnswer(): Promise<{ items: CardRefundVoidToAnswer[]; unreadPaymentIds: string[] }> {
  const reader = prisma as unknown as Reader;
  const items: CardRefundVoidToAnswer[] = [];
  const unreadPaymentIds: string[] = [];
  for (const paymentId of await readCandidatePaymentIds(reader)) {
    let voids: Awaited<ReturnType<typeof readPaymentVoids>>;
    try {
      voids = await readPaymentVoids(reader, paymentId);
    } catch (err) {
      logger.error({ err, paymentId }, "Could not measure a card payment's voided refund notes (#6010)");
      unreadPaymentIds.push(paymentId);
      continue;
    }
    for (const note of voids?.notes ?? []) {
      if (!voids || note.awaitingOfficerCents <= 0) continue;
      const takenBack = readCardRefundVoidAnswerTakenBack(note.link.metadata);
      items.push({
        linkId: note.link.id,
        paymentId,
        bookingId: voids.payment.bookingId,
        bookingReference: formatBookingReference(voids.payment.bookingId),
        creditNoteNumber: note.link.xeroObjectNumber ?? null,
        heldCents: note.awaitingOfficerCents,
        noteAmountCents: note.amountCents,
        foundVoidedAt: note.link.updatedAt.toISOString(),
        retiredNotFoundInXero: retiredNotFoundInXero(note.link),
        paidByBank: note.paidByBank,
        paidInCash: note.noteWording === "cash",
        noneNeededBefore: takenBack && { reason: takenBack.note ?? null },
      });
    }
  }
  return { items, unreadPaymentIds };
}

/** The same rows for a screen, which says it could not load rather than show a short list. */
export async function listCardRefundVoidsToAnswer(): Promise<CardRefundVoidToAnswer[]> {
  const { items, unreadPaymentIds } = await readCardRefundVoidsToAnswer();
  if (unreadPaymentIds.length > 0) throw new Error(`Could not measure the voided refund notes of ${unreadPaymentIds.length} card payment(s)`);
  return items;
}

/** How many wait: the Stuck States dashboard's count for a viewer without the list. */
export async function countCardRefundVoidsToAnswer(): Promise<number> {
  return (await listCardRefundVoidsToAnswer()).length;
}

/**
 * Whether live notes cover every card refund the payment ever made, so no card
 * gap is left, and the money no note answers any more is covered too: refunds
 * that failed, those of captures Xero has no receipt for, a close still
 * waiting for its receipt, and what the refunded total holds beyond its refund
 * rows. Without those a gap that closed because its refund went away would read
 * as one a note filled. The rows are added up here, not taken from the gap's
 * cash, which is never more than the refunded total: that can fall short (#3640).
 *
 * STATED LIMIT: a voided note may never be marked on a payment with a failed
 * refund, a refund of a capture Xero never received, account credit, or money
 * handed back for an edit: no live note answers those. None is taken off. The
 * booking's credit, for one, is over-stated on old bookings
 * (`ACCOUNT_CREDIT_DISPOSITION_WHERE`), and here that would mark a note for good
 * that nothing replaced.
 */
async function liveNotesCoverEveryCardRefund(db: Reader, { payment, gap }: PaymentVoids): Promise<boolean> {
  if (gap.cashRefundCents <= 0) return false;
  const paidAnotherWay = await readPaidAnotherWayCash(db, payment.id);
  const refunds = await db.paymentRefund.findMany({ where: { paymentId: payment.id }, select: { amountCents: true, status: true } });
  const sumCents = (rows: typeof refunds) => rows.reduce((sum, row) => sum + row.amountCents, 0);
  const failedCents = sumCents(refunds.filter((row) => !isRecordedRefundStatus(row.status)));
  const onRefundRowsCents = sumCents(refunds) - failedCents + paidAnotherWay.notedCents + paidAnotherWay.awaitingReceiptCents;
  const onRefundedTotalCents = payment.refundedAmountCents - paidAnotherWay.unnotedCents;
  return gap.coveredCents + gap.paidAnotherWayUncoveredCents >= Math.max(onRefundRowsCents, onRefundedTotalCents) + failedCents;
}

/** Whether a "Paid another way" close's own live notes answer all of what it paid back. */
async function ownNotesCoverClose(db: Reader, paymentId: string, closeId: string): Promise<boolean> {
  const share = await readPaidAnotherWayCloseShare(db, paymentId, closeId);
  return share !== null && share.uncoveredCents === 0 && share.amountCents > share.cardNoteCoversCents;
}

interface TidyWork {
  /** Replaced: its own pool (the card refunds, or its close) has no gap, and live notes are why. */
  spares: CardRefundVoidedNote[];
  /** The other card refunds' "none needed" notes, where the answer was about more than the note now holds. */
  outlived: CardRefundVoidedNote[];
  /** Refunds are left out of the gap for want of a receipt in Xero, which can still be recorded. */
  cashMayReturn: boolean;
}

const NO_TIDY_WORK: TidyWork = { spares: [], outlived: [], cashMayReturn: false };

/**
 * What the nightly run does to one payment's voided notes, among those turned
 * off by #4161's heal, whose record is final. Nothing at all while a card refund's
 * reversal is on its way to Xero (`INV-PAY-151`): it takes cover away when it lands,
 * so it is looked for before the cover is measured.
 */
async function readTidyWork(db: Reader, paymentId: string): Promise<TidyWork> {
  if ((await readPendingCardRefundReversalCents(db, paymentId, { leaveOutResolvedByHand: true })) > 0) return NO_TIDY_WORK;
  const voids = await readPaymentVoids(db, paymentId);
  if (!voids) return NO_TIDY_WORK;
  const covered = new Map<string | null, boolean>();
  const spares: CardRefundVoidedNote[] = [];
  const outlived: CardRefundVoidedNote[] = [];
  for (const note of voids.notes) {
    if (note.link.active) continue;
    const pool = note.paidAnotherWayTaskId;
    if (!covered.has(pool)) covered.set(pool, pool === null ? await liveNotesCoverEveryCardRefund(db, voids) : await ownNotesCoverClose(db, paymentId, pool));
    const answered = readBankRefundVoidMarker(note.link.metadata);
    if (covered.get(pool)) spares.push(note);
    // A close's own record caps what its note can hold, so it never holds back a later refund.
    else if (pool === null && answered && note.capCents !== note.noneNeededCents) outlived.push(note);
  }
  return { spares, outlived, cashMayReturn: voids.gap.lateCaptureExcludedCents + voids.gap.neverReceivedExcludedCents > 0 };
}

const hasTidyWork = ({ spares, outlived }: TidyWork) => spares.length + outlived.length > 0;

/**
 * How long cover rests on an officer's fresh resolve before a note is marked
 * spare on it: the request that made the mark can still withdraw it and its
 * note (`withdrawResolveRecordingRefundNote`), and a spare is never unmarked.
 */
const RESOLVE_SETTLING_MS = 60 * 60 * 1000;

async function resolvedJustNow(db: Reader, paymentId: string, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - RESOLVE_SETTLING_MS);
  return (await db.xeroSyncOperation.count({ where: { localModel: "Payment", localId: paymentId, manuallyResolvedAt: { gt: since } } })) > 0;
}

/**
 * Mark one payment's spare voided notes and settle its outlived "none needed"
 * ones, under `lock(1)` and its Payment row,
 * its gap read again under both; each link row is taken `NOWAIT`, last
 * (`writeBankRefundVoidMarker`, `settleOutlivedNoneNeeded`). A busy one leaves the whole payment to the
 * next run. Resolving a failed row that already names its note takes neither
 * lock (`claimResolvedInXeroMark`), nor does taking that back
 * (`withdrawResolvedInXeroMark`). So a fresh resolve is looked for after the
 * cover is read, which sees one that commits in between, and the cover is read
 * again after that, which sees one withdrawn in between: only a note that is
 * spare in both reads, or holds the same in both, is written.
 * Returns how many were. Exported for the realdb suite.
 */
export async function markSpareCardRefundVoidsOnPayment(paymentId: string, now: Date): Promise<number> {
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await lockPaymentForRefundedTotal(tx, paymentId);
      const first = await readTidyWork(tx, paymentId);
      if (!hasTidyWork(first) || (await resolvedJustNow(tx, paymentId, now))) return 0;
      const again = await readTidyWork(tx, paymentId);
      const spares = again.spares.filter(({ link }) => first.spares.some((note) => note.link.id === link.id));
      const outlived = again.outlived.filter((note) => first.outlived.some(({ link, noneNeededCents }) => link.id === note.link.id && noneNeededCents === note.noneNeededCents));
      let marked = 0;
      for (const { link } of spares) {
        const answered = readBankRefundVoidMarker(link.metadata);
        // The answer's amount stays: the late capture's re-note still counts the void at no more (`askedCapOfVoidedNotes`).
        const spare = { outcome: "spare" as const, at: now.toISOString(), ...(answered ? { amountCents: answered.amountCents } : {}) };
        const written = await writeBankRefundVoidMarker(tx, link.id, spare, answered ? { replaces: answered.outcome } : undefined);
        if (written) marked += 1;
      }
      // A dynamic import: the settling reads this module's `readPaymentVoids`.
      const { settleOutlivedNoneNeeded } = await import("@/lib/card-refund-void-settle");
      await settleOutlivedNoneNeeded(tx, paymentId, outlived, again.cashMayReturn);
      return marked + outlived.length;
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  } catch (error) {
    if (!isPostgresLockNotAvailable(error)) throw error;
    logger.warn({ paymentId }, "Left a card payment's spare voided notes to the next run: a link row was busy (#6010)");
    return 0;
  }
}

/**
 * THE NIGHTLY SPARE MARKING, over its own list: a payment its other notes
 * already cover never reaches the missing-note list. It settles the outlived
 * "none needed" notes too. Each payment is read
 * unlocked first, so only one with a note to write opens the locked
 * transaction. One that fails is logged and left to the next run.
 */
export async function markSpareCardRefundVoids(now: Date = new Date()): Promise<number> {
  const reader = prisma as unknown as Reader;
  let marked = 0;
  for (const paymentId of await readCandidatePaymentIds(reader, { includeNoneNeeded: true })) {
    try {
      if (!hasTidyWork(await readTidyWork(reader, paymentId))) continue;
      marked += await markSpareCardRefundVoidsOnPayment(paymentId, now);
    } catch (err) {
      logger.error({ err, paymentId }, "Could not mark a card payment's spare voided refund notes (#6010)");
    }
  }
  if (marked > 0) logger.info({ marked }, "Marked voided card refund notes another note already covers, or settled a \"none needed\" one (#6010)");
  return marked;
}
