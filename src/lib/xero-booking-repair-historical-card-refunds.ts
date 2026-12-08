// #5269: card refunds on a bank-transfer payment that the app never gave a
// credit note. A refund the app noted has its own row, so the repair lists
// what that row does not already cover. While a refund note on the payment
// can still be sent or retried, or Xero holds one the app has not recorded,
// each uncovered refund is a check that names that operation and offers no
// action, so a hand-raised note is never a second one. It never creates the
// Xero note. Recording a note the treasurer raised by hand is
// `xero-booking-repair-historical-card-refund-record.ts`.
import { PaymentSource, type Prisma } from "@prisma/client";

import { cardRefundNoteRowsWhere } from "@/lib/card-refund-paid-another-way-cash";
import { invoiceACardRefundCredits } from "@/lib/card-refund-own-note";
import { readCardRefundNoteShare } from "@/lib/card-refund-own-note-share";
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
import { unrecordedRefundNoteOperationWhere } from "@/lib/xero-refund-note-in-flight";
import { findBlockingRefundCreditNoteOperationId } from "@/lib/xero-refund-note-link-repair";
import { REFUND_CREDIT_NOTE_LINK_WHERE } from "@/lib/xero-refund-note-status";
import { readResolvedRefundCreditNoteCoverage, sumRefundCreditNoteCoverageCents } from "@/lib/xero-resolved-in-xero-fences";
import { recoverRefundCreditNoteLinkAmountCents } from "@/lib/xero-sync";
import type { BookingXeroRepairAction, BookingXeroRepairFinding } from "./xero-booking-repair-types";

/** The action key a dry run prints. The digest is the figures the treasurer reviewed. */
export const HISTORICAL_CARD_REFUND_NOTE_ACTION_PREFIX = "record:historical-card-refund-note:";

export const HISTORICAL_CARD_REFUND_MISSING_NOTE = "HISTORICAL_CARD_REFUND_MISSING_NOTE";
const HISTORICAL_CARD_REFUND_MAYBE_COVERED = "HISTORICAL_CARD_REFUND_MAYBE_COVERED";

type GapDb = Prisma.TransactionClient;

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
  /** Cash a refund note may answer, less the one coverage figure, leaving out a hand-back or a refund-request note. A paid-another-way note stays in. Shared by every refund on the payment. */
  paymentGapCents: number;
  /**
   * What a missing-note finding asks to record: this refund's own gap, or the
   * room left in the payment-wide gap after older refunds, whichever is
   * smaller. For a maybe-covered finding, the own gap.
   */
  amountCents: number;
  /** An older refund on this payment uses the room a note may still answer. No note is asked for until that one is raised. */
  waitingOnOlderRefund: boolean;
  /**
   * A refund-note operation on this payment that can still send a note, or one
   * Xero made that the app has not recorded. Set, the finding is a check only.
   */
  blockingOperationId: string | null;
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
  // A bank payment with no recorded card refund has nothing for this pass to list.
  if (counted.length === 0) return [];
  // Payment-wide, and read again under the lock: a note that can still be sent
  // or retried, or one Xero made that the app has not recorded, must not be
  // listed as missing. The treasurer would raise another, and the retry would
  // raise one too. Name the operation instead of dropping the refund.
  const blockingOperationId = await blockingRefundNoteOperationId(scope.paymentId, db);
  const historical: typeof counted = [];
  for (const refund of counted) {
    if (refund.stripePaymentIntentId === null) continue;
    historical.push(refund);
  }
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
  // The one coverage figure, then only the notes whose cash is not in that
  // eligible figure (a hand-back, a refund request). A paid-another-way close
  // that took a note is in the eligible figure, so its note stays in the cover.
  const cover = await readCardRefundPaymentCover(scope.paymentId, db);
  const unreadable = cover.unreadable;
  const paymentCovered = cover.coveredCents;
  const paymentGapCents = eligibleCashCents - paymentCovered;
  const covering = cover.notes;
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
    // A note that can still be sent blocks every refund on the payment: another hand-raised note would double it.
    const blocked = blockingOperationId !== null;
    const waitingOnOlderRefund = !blocked && !unreadable && paymentGapCents > 0 && roomCents <= 0;
    const maybeCovered = blocked || unreadable || paymentGapCents <= 0 || waitingOnOlderRefund;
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
      blockingOperationId,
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

/** A hand-back or a refund-request settlement. That cash is not in the eligible figure. A paid-another-way close is, so its note is not named here. */
function namesCashOutsideEligible(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    (typeof record.handBackTaskId === "string" && record.handBackTaskId.length > 0) ||
    (typeof record.refundRequestId === "string" && record.refundRequestId.length > 0)
  );
}

/**
 * The same fence the link repair and the unrecorded-note guard use, on this
 * payment: a create still in the executor's lifecycle, a replayable failed or
 * partial create, a requeue that is queued or running, or a note Xero made
 * that the app has not recorded. Any one of those can still put a note on the
 * payment. The id is named on the check; none of its refunds is listed as missing.
 */
async function blockingRefundNoteOperationId(paymentId: string, db: GapDb): Promise<string | null> {
  const blocking = await findBlockingRefundCreditNoteOperationId(paymentId, db);
  if (blocking) return blocking;
  const unrecorded = await db.xeroSyncOperation.findFirst({
    where: unrecordedRefundNoteOperationWhere(paymentId),
    select: { id: true },
  });
  return unrecorded?.id ?? null;
}

interface CoverNote extends HistoricalCardRefundOtherNote {
  outsideEligibleCash: boolean;
}

/** Credit notes whose create row names a hand-back or a refund request, not a paid-another-way close. */
async function outsideEligibleCreditNoteIds(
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
    if (parsed?.kind === "refund" && (parsed.handBackTaskId || parsed.refundRequestId)) ids.add(row.xeroObjectId);
  }
  return ids;
}

async function activeRefundNotes(
  paymentId: string,
  db: Pick<Prisma.TransactionClient, "xeroObjectLink" | "xeroSyncOperation">,
): Promise<CoverNote[]> {
  const links = await db.xeroObjectLink.findMany({
    where: { ...REFUND_CREDIT_NOTE_LINK_WHERE, localId: paymentId, active: true },
    select: { xeroObjectId: true, xeroObjectNumber: true, metadata: true },
  });
  const outsideIds = await outsideEligibleCreditNoteIds(paymentId, db);
  const notes: CoverNote[] = [];
  for (const link of links) {
    notes.push({
      creditNoteId: link.xeroObjectId,
      creditNoteNumber: link.xeroObjectNumber,
      amountCents: await recoverRefundCreditNoteLinkAmountCents(paymentId, link, db),
      outsideEligibleCash: namesCashOutsideEligible(link.metadata) || outsideIds.has(link.xeroObjectId),
    });
  }
  return notes;
}

/**
 * What refund notes already cover on this payment, on the one coverage figure
 * (`readResolvedRefundCreditNoteCoverage` plus `sumRefundCreditNoteCoverageCents`),
 * less a hand-back or a refund-request note among the rows that figure counted.
 * A paid-another-way note stays in, and so does a note resolved by hand that
 * has no active link. An amount that figure cannot read is unreadable: the
 * repair says maybe covered.
 */
async function readCardRefundPaymentCover(
  paymentId: string,
  db: GapDb,
): Promise<{ coveredCents: number; unreadable: boolean; notes: HistoricalCardRefundOtherNote[] }> {
  const resolved = await readResolvedRefundCreditNoteCoverage(paymentId, db);
  const gross = await sumRefundCreditNoteCoverageCents(paymentId, resolved, db);
  const links = await activeRefundNotes(paymentId, db);
  // The rows the coverage reader counted, not a second copy of its filters.
  const resolvedNotes: CoverNote[] = resolved.countedRows.map((row) => ({
    creditNoteId: row.xeroObjectId ?? row.operationId,
    creditNoteNumber: row.xeroObjectNumber,
    amountCents: row.amountCents,
    outsideEligibleCash: Boolean(row.handBackTaskId || row.refundRequestId),
  }));
  const outsideCents = [...links, ...resolvedNotes]
    .filter((note) => note.outsideEligibleCash)
    .reduce((sum, note) => sum + (note.amountCents ?? 0), 0);
  const covering = [...links, ...resolvedNotes].filter((note) => !note.outsideEligibleCash);
  return {
    coveredCents: Math.max(0, gross - outsideCents),
    unreadable: resolved.unreadableOperationIds.length > 0 || covering.some((note) => note.amountCents === null),
    notes: covering.map(({ creditNoteId, creditNoteNumber, amountCents }) => ({ creditNoteId, creditNoteNumber, amountCents })),
  };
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
  if (gap.blockingOperationId) {
    return `A card refund of ${formatCents(gap.refundAmountCents, format)} on ${when} has no Xero credit note of its own. A refund note on this payment can still be sent or retried (operation ${gap.blockingOperationId}). Retry that operation, or mark it resolved, first. Nothing will be recorded from here.`;
  }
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
        blockingOperationId: gap.blockingOperationId,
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
