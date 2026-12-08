// #5269: card refunds on a bank-transfer payment that the app never gave a
// credit note: made before the #4312 cutover, or after it but before #4493
// (11 Nov 2026), when an app refund of a sweep-recorded capture was dropped
// from the canonical note. The booking repair lists them. It never creates
// the Xero note. Recording a note the treasurer raised by hand is
// `xero-booking-repair-historical-card-refund-record.ts`.
import { PaymentSource, type Prisma } from "@prisma/client";

import { cardRefundNoteRowsWhere } from "@/lib/card-refund-paid-another-way-cash";
import { invoiceACardRefundCredits } from "@/lib/card-refund-own-note";
import { cardRefundNoteCutoverSeconds, madeSinceCardRefundNoteCutover, readCardRefundNoteShare } from "@/lib/card-refund-own-note-share";
import type { ClubFormat } from "@/lib/club-format";
import { clubCalendarDateOf } from "@/lib/club-time/instant";
import type { ClubTimeZone } from "@/lib/club-time/types";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { creditReleaseReceiptInvoiceId, readCreditReleasePaymentLinks } from "@/lib/credit-release-payment-link";
import { readCreditReleaseReceiptInvoiceId } from "@/lib/credit-release-xero-payment";
import { formatDateOnly } from "@/lib/date-only";
import { findLateCapturePaymentIntents } from "@/lib/late-capture-xero-receipt";
import logger from "@/lib/logger";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import { resolveRefundNoteEligibleCash } from "@/lib/refund-note-eligible-cash";
import { stableDigest } from "@/lib/stable-digest";
import { formatCents } from "@/lib/utils";
import { explainXeroFailure } from "@/lib/xero-failure-explanation";
import { getEffectiveXeroLockDate, getXeroLockDates } from "@/lib/xero-organisation";
import { parsePaymentCreditNoteRetryInput } from "@/lib/xero-payment-credit-note-payload";
import { REFUND_CREDIT_NOTE_LINK_WHERE } from "@/lib/xero-refund-note-status";
import { recoverRefundCreditNoteLinkAmountCents } from "@/lib/xero-sync";
import type { BookingXeroRepairAction, BookingXeroRepairFinding } from "./xero-booking-repair-types";

/** The action key a dry run prints. The digest is the figures the treasurer reviewed. */
export const HISTORICAL_CARD_REFUND_NOTE_ACTION_PREFIX = "record:historical-card-refund-note:";

export const HISTORICAL_CARD_REFUND_MISSING_NOTE = "HISTORICAL_CARD_REFUND_MISSING_NOTE";
const HISTORICAL_CARD_REFUND_MAYBE_COVERED = "HISTORICAL_CARD_REFUND_MAYBE_COVERED";

/**
 * #4493 merged at 10 Nov 2026 17:43:42 UTC (11 Nov in New Zealand, d6cde439e7).
 * From the #4312 cutover until this instant, an app-door refund of a capture
 * the credit-release sweep had recorded stayed in the canonical note and was
 * dropped once that note existed. The app raised no note of its own.
 */
export const CREDIT_RELEASE_REFUND_NOTE_SINCE_SECONDS = Math.floor(Date.parse("2026-11-10T17:43:42.000Z") / 1000);

type GapDb = Prisma.TransactionClient;

/** A refund the app did not note: before the cutover, or in the window until #4493. One made at or after #4493 is the app's. */
function missedBeforeAppRaisedItsNote(
  refund: { stripeCreatedAt: Date | null; createdAt: Date },
  cutoverSeconds: number | null,
): boolean {
  if (!madeSinceCardRefundNoteCutover(refund, cutoverSeconds)) return true;
  const madeAt = refund.stripeCreatedAt ?? refund.createdAt;
  return Math.floor(madeAt.getTime() / 1000) < CREDIT_RELEASE_REFUND_NOTE_SINCE_SECONDS;
}

interface HistoricalCardRefundOtherNote {
  creditNoteId: string;
  creditNoteNumber: string | null;
  amountCents: number | null;
}

/** One historical refund the repair can name. `key` is set only when a note can still be recorded. */
export interface HistoricalCardRefundGap {
  bookingId: string;
  paymentId: string;
  stripeRefundId: string;
  invoiceId: string;
  invoiceNumber: string | null;
  refundAmountCents: number;
  /** This refund's amount less its own notes and less what a failed refund's note already answers. */
  ownGapCents: number;
  /** Cash a refund note may answer, less notes that can cover a card refund. A bank hand-back or paid-another-way note is left out. Shared by every refund on the payment. */
  paymentGapCents: number;
  /**
   * What a missing-note finding asks to record: this refund's own gap, or the
   * room left in the payment-wide gap after older refunds, whichever is
   * smaller. For a maybe-covered finding, the own gap.
   */
  amountCents: number;
  /** An older refund on this payment uses the room a note may still answer. No note is asked for until that one is raised. */
  waitingOnOlderRefund: boolean;
  code: typeof HISTORICAL_CARD_REFUND_MISSING_NOTE | typeof HISTORICAL_CARD_REFUND_MAYBE_COVERED;
  key: string | null;
  clubDate: string | null;
  periodLocked: boolean;
  lockDateKnown: boolean;
  otherCreditNotes: HistoricalCardRefundOtherNote[];
}

function historicalCardRefundNoteKey(gap: Pick<
  HistoricalCardRefundGap,
  "bookingId" | "paymentId" | "stripeRefundId" | "amountCents" | "invoiceId" | "refundAmountCents"
>): string {
  const digest = stableDigest({
    bookingId: gap.bookingId,
    paymentId: gap.paymentId,
    stripeRefundId: gap.stripeRefundId,
    amountCents: gap.amountCents,
    invoiceId: gap.invoiceId,
    refundAmountCents: gap.refundAmountCents,
  });
  return `${HISTORICAL_CARD_REFUND_NOTE_ACTION_PREFIX}${gap.stripeRefundId}:${digest}`;
}

/**
 * Historical card refunds on this bank-transfer payment whose capture the
 * credit-release sweep recorded, and that still have no note of their own.
 *
 * `globalInvoiceRead` calls `readCreditReleaseReceiptInvoiceId` (the report,
 * and any read that holds no lock). A read inside a transaction passes false
 * so the invoice is read on that transaction's client (`INV-LOCK-004`).
 * `decorate` adds the club date and the Xero lock, which are Xero and
 * settings reads and never run under a lock.
 */
export async function readHistoricalCardRefundGaps(
  scope: { bookingId: string; paymentId: string },
  db: GapDb,
  options?: { decorate?: boolean; globalInvoiceRead?: boolean },
): Promise<HistoricalCardRefundGap[]> {
  const payment = await db.payment.findUnique({
    where: { id: scope.paymentId },
    select: { source: true, bookingId: true, refundedAmountCents: true, xeroInvoiceId: true, xeroInvoiceNumber: true },
  });
  if (payment?.source !== PaymentSource.INTERNET_BANKING) return [];

  const refunds = await db.paymentRefund.findMany({
    where: { paymentId: scope.paymentId },
    select: { stripeRefundId: true, amountCents: true, status: true, stripeCreatedAt: true, createdAt: true, stripePaymentIntentId: true },
    orderBy: [{ createdAt: "asc" }, { stripeRefundId: "asc" }],
  });
  const counted = refunds.filter((refund) => isRecordedRefundStatus(refund.status) && refund.amountCents > 0);
  // A bank payment with no recorded card refund has nothing for this pass to
  // list. The cutover is read only to split those refunds, and reading it here
  // would abort the booking's ordinary findings when that read cannot run.
  if (counted.length === 0) return [];
  const cutoverSeconds = await cardRefundNoteCutoverSeconds(db);
  const historical = counted.filter(
    (refund) => refund.stripePaymentIntentId !== null && missedBeforeAppRaisedItsNote(refund, cutoverSeconds),
  );
  if (historical.length === 0) return [];

  const lateCaptures = await findLateCapturePaymentIntents(
    historical.map((refund) => refund.stripePaymentIntentId!),
    db,
  );
  const globalInvoiceRead = options?.globalInvoiceRead !== false;
  const candidates: Array<(typeof historical)[number] & { invoiceId: string }> = [];
  for (const refund of historical) {
    const intent = refund.stripePaymentIntentId!;
    if (lateCaptures.has(intent)) continue;
    // Only a capture the sweep recorded. The invoice named is the one the live
    // note credits: the capture's own receipt when it has one, else the sweep's.
    const sweepInvoiceId = globalInvoiceRead
      ? await readCreditReleaseReceiptInvoiceId(intent)
      : creditReleaseReceiptInvoiceId(await readCreditReleasePaymentLinks(intent, db));
    if (!sweepInvoiceId) continue;
    const invoiceId = await invoiceACardRefundCredits(intent, globalInvoiceRead ? undefined : db);
    if (!invoiceId) continue;
    candidates.push({ ...refund, invoiceId });
  }
  if (candidates.length === 0) return [];

  const { eligibleCashCents } = await resolveRefundNoteEligibleCash(
    { id: scope.paymentId, bookingId: payment.bookingId, refundedAmountCents: payment.refundedAmountCents },
    db,
  );
  const notes = await activeRefundNotes(scope.paymentId, db);
  // A bank hand-back's note, or a paid-another-way close's, answers that bank
  // cash. Counting it here hid the card refund behind a note that does not cover it.
  const covering = notes.filter((note) => !note.answersBankRecord);
  const unreadable = covering.some((note) => note.amountCents === null);
  const paymentCovered = covering.reduce((sum, note) => sum + (note.amountCents ?? 0), 0);
  const paymentGapCents = eligibleCashCents - paymentCovered;
  const decoration = options?.decorate ? await decorateLockAndZone() : null;

  // One payment has one remainder. Older refunds take it first, so the amounts
  // named together stay within the cash a note may answer.
  let roomCents = paymentGapCents;
  const gaps: HistoricalCardRefundGap[] = [];
  for (const refund of candidates) {
    const share = await readCardRefundNoteShare(db, scope.paymentId, refund.stripeRefundId, { skipCutover: true });
    const ownGapCents = share?.uncoveredCents ?? 0;
    if (ownGapCents <= 0) continue;
    const ownNoteIds = await ownNoteIdsOf(scope.paymentId, refund.stripeRefundId, db);
    const hint = covering
      .filter((note) => !ownNoteIds.has(note.creditNoteId))
      .map(({ creditNoteId, creditNoteNumber, amountCents }) => ({ creditNoteId, creditNoteNumber, amountCents }));
    // An amount the app cannot read might already be this refund. Check it; do not raise another note.
    // A later refund waits when an older one has already taken the room.
    const waitingOnOlderRefund = !unreadable && paymentGapCents > 0 && roomCents <= 0;
    const maybeCovered = unreadable || paymentGapCents <= 0 || waitingOnOlderRefund;
    const amountCents = maybeCovered ? ownGapCents : Math.min(ownGapCents, roomCents);
    if (!maybeCovered) roomCents -= amountCents;
    const clubDate = decoration ? clubCalendarDateOf(refund.stripeCreatedAt ?? refund.createdAt, decoration.zone) : null;
    const periodLocked = decoration?.lockDateKnown === true && decoration.lockDate !== null && clubDate !== null && clubDate <= decoration.lockDate;
    const gap: HistoricalCardRefundGap = {
      bookingId: scope.bookingId,
      paymentId: scope.paymentId,
      stripeRefundId: refund.stripeRefundId,
      invoiceId: refund.invoiceId,
      invoiceNumber: await invoiceNumberOf(refund.invoiceId, payment, db),
      refundAmountCents: refund.amountCents,
      ownGapCents,
      paymentGapCents,
      amountCents,
      code: maybeCovered ? HISTORICAL_CARD_REFUND_MAYBE_COVERED : HISTORICAL_CARD_REFUND_MISSING_NOTE,
      waitingOnOlderRefund,
      key: null,
      clubDate,
      periodLocked,
      lockDateKnown: decoration ? decoration.lockDateKnown : true,
      otherCreditNotes: hint,
    };
    if (!maybeCovered) gap.key = historicalCardRefundNoteKey(gap);
    gaps.push(gap);
  }
  return gaps;
}

async function invoiceNumberOf(
  invoiceId: string,
  payment: { xeroInvoiceId: string | null; xeroInvoiceNumber: string | null },
  db: Pick<Prisma.TransactionClient, "xeroObjectLink">,
): Promise<string | null> {
  if (payment.xeroInvoiceId === invoiceId && payment.xeroInvoiceNumber) return payment.xeroInvoiceNumber;
  const links = await db.xeroObjectLink.findMany({
    where: { xeroObjectType: "INVOICE", xeroObjectId: invoiceId },
    select: { xeroObjectNumber: true },
  });
  return links.find((link) => link.xeroObjectNumber)?.xeroObjectNumber ?? null;
}

async function ownNoteIdsOf(paymentId: string, stripeRefundId: string, db: Pick<Prisma.TransactionClient, "xeroSyncOperation">): Promise<Set<string>> {
  const rows = await db.xeroSyncOperation.findMany({
    where: cardRefundNoteRowsWhere(paymentId, stripeRefundId),
    select: { xeroObjectId: true },
  });
  return new Set(rows.flatMap((row) => (row.xeroObjectId ? [row.xeroObjectId] : [])));
}

function namesBankRecord(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    (typeof record.handBackTaskId === "string" && record.handBackTaskId.length > 0) ||
    (typeof record.paidAnotherWayTaskId === "string" && record.paidAnotherWayTaskId.length > 0) ||
    (typeof record.refundRequestId === "string" && record.refundRequestId.length > 0)
  );
}

/** Credit notes whose create row, or hand-made link, names a bank refund rather than a card refund. */
async function bankRecordCreditNoteIds(
  paymentId: string,
  db: Pick<Prisma.TransactionClient, "xeroSyncOperation">,
): Promise<Set<string>> {
  const rows = await db.xeroSyncOperation.findMany({
    where: {
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "Payment",
      localId: paymentId,
    },
    select: { xeroObjectId: true, requestPayload: true },
  });
  const ids = new Set<string>();
  for (const row of rows) {
    if (!row.xeroObjectId) continue;
    const parsed = parsePaymentCreditNoteRetryInput(row);
    if (parsed?.kind === "refund" && (parsed.handBackTaskId || parsed.paidAnotherWayTaskId || parsed.refundRequestId)) {
      ids.add(row.xeroObjectId);
    }
  }
  return ids;
}

async function activeRefundNotes(
  paymentId: string,
  db: Pick<Prisma.TransactionClient, "xeroObjectLink" | "xeroSyncOperation">,
): Promise<Array<HistoricalCardRefundOtherNote & { answersBankRecord: boolean }>> {
  const links = await db.xeroObjectLink.findMany({
    where: { ...REFUND_CREDIT_NOTE_LINK_WHERE, localId: paymentId, active: true },
    select: { xeroObjectId: true, xeroObjectNumber: true, metadata: true },
  });
  const bankNoteIds = await bankRecordCreditNoteIds(paymentId, db);
  const notes: Array<HistoricalCardRefundOtherNote & { answersBankRecord: boolean }> = [];
  for (const link of links) {
    notes.push({
      creditNoteId: link.xeroObjectId,
      creditNoteNumber: link.xeroObjectNumber,
      amountCents: await recoverRefundCreditNoteLinkAmountCents(paymentId, link, db),
      answersBankRecord: namesBankRecord(link.metadata) || bankNoteIds.has(link.xeroObjectId),
    });
  }
  return notes;
}

/** The lock date as a club calendar day, or unknown when Xero could not be read. Never throws. */
async function decorateLockAndZone(): Promise<{ zone: ClubTimeZone; lockDate: string | null; lockDateKnown: boolean }> {
  const zone = await readClubTimeZoneOutsideRequest();
  try {
    const lock = getEffectiveXeroLockDate(await getXeroLockDates());
    return { zone, lockDate: lock ? formatDateOnly(lock) : null, lockDateKnown: true };
  } catch (error) {
    logger.warn({ err: error }, "Could not read the Xero lock date for a historical card refund; the report says the lock date is unknown");
    return { zone, lockDate: null, lockDateKnown: false };
  }
}

/** The sentence an officer already sees when Xero refuses a date in a locked period. */
function lockedPeriodSentence(): string {
  return explainXeroFailure({ code: null, message: "period is locked", entityType: "CREDIT_NOTE" }).headline;
}

function noteList(notes: readonly HistoricalCardRefundOtherNote[], format: ClubFormat): string {
  if (notes.length === 0) return "none are linked on this payment";
  return notes
    .map((note) => {
      const number = note.creditNoteNumber ?? note.creditNoteId;
      const amount = note.amountCents === null ? "an amount the app cannot read" : formatCents(note.amountCents, format);
      return `${number} (${amount})`;
    })
    .join(", ");
}

function gapSummary(gap: HistoricalCardRefundGap, format: ClubFormat): string {
  const when = gap.clubDate ?? "an unknown date";
  const invoice = gap.invoiceNumber ?? gap.invoiceId;
  const amount = formatCents(gap.amountCents, format);
  const lock = gap.periodLocked
    ? ` ${lockedPeriodSentence()} Date the credit note in an open period.`
    : gap.lockDateKnown
      ? ""
      : " The Xero lock date could not be read. If this refund's date is in a locked period, date the credit note in an open period.";
  if (gap.code === HISTORICAL_CARD_REFUND_MAYBE_COVERED) {
    if (gap.waitingOnOlderRefund) {
      return `A card refund of ${formatCents(gap.refundAmountCents, format)} on ${when} has no Xero credit note of its own. An older refund on this payment uses the amount still uncovered. Raise that note first, then run the dry run again. Other credit notes on this payment: ${noteList(gap.otherCreditNotes, format)}. Nothing will be recorded from here.${lock}`;
    }
    return `A card refund of ${formatCents(gap.refundAmountCents, format)} on ${when} may already be in another credit note on this payment (${noteList(gap.otherCreditNotes, format)}). Check those notes in Xero before raising another. Nothing will be recorded from here.${lock}`;
  }
  return `A card refund of ${formatCents(gap.refundAmountCents, format)} on ${when} has no Xero credit note of its own. Other credit notes on this payment: ${noteList(gap.otherCreditNotes, format)}. Raise a credit note for ${amount} against invoice ${invoice} in Xero, then record it with this action.${lock}`;
}

/**
 * The findings and the one record action, for a swept booking. A maybe-covered
 * refund is information only. A missing note is not safe to apply on its own:
 * a plain `--apply` never records it.
 */
export async function historicalCardRefundRepair(
  scope: { bookingId: string; paymentId: string },
  db: GapDb,
  format: ClubFormat,
): Promise<{ findings: BookingXeroRepairFinding[]; actions: BookingXeroRepairAction[] }> {
  const gaps = await readHistoricalCardRefundGaps(scope, db, { decorate: true, globalInvoiceRead: true });
  const actions: BookingXeroRepairAction[] = [];
  const findings: BookingXeroRepairFinding[] = [];
  for (const gap of gaps) {
    const action = gap.key
      ? {
          key: gap.key,
          bookingId: gap.bookingId,
          type: "RECORD_HISTORICAL_CARD_REFUND_NOTE" as const,
          description: "Record a credit note you have already raised in Xero for this historical card refund. The app does not create the note.",
          safeToAutoApply: false,
          payload: {
            bookingId: gap.bookingId,
            paymentId: gap.paymentId,
            stripeRefundId: gap.stripeRefundId,
            invoiceId: gap.invoiceId,
            amountCents: gap.amountCents,
            refundAmountCents: gap.refundAmountCents,
          },
          status: "planned" as const,
          resultMessage: null,
        }
      : null;
    if (action) actions.push(action);
    findings.push({
      code: gap.code,
      severity: gap.code === HISTORICAL_CARD_REFUND_MISSING_NOTE ? "warning" : "info",
      summary: gapSummary(gap, format),
      safeToAutoApply: false,
      details: {
        bookingId: gap.bookingId,
        paymentId: gap.paymentId,
        stripeRefundId: gap.stripeRefundId,
        invoiceId: gap.invoiceId,
        invoiceNumber: gap.invoiceNumber,
        refundAmountCents: gap.refundAmountCents,
        amountCents: gap.amountCents,
        waitingOnOlderRefund: gap.waitingOnOlderRefund,
        clubDate: gap.clubDate,
        periodLocked: gap.periodLocked,
        lockDateKnown: gap.lockDateKnown,
        otherCreditNotes: gap.otherCreditNotes,
      },
      actions: action ? [action] : [],
    });
  }
  return { findings, actions };
}
