/**
 * WHAT ONLY A XERO REFUND NOTE SAYS A PAYMENT GAVE BACK (ALP-1245, `INV-PAY-192`):
 * the one answer (`INV-SSOT`) for every reader that sizes a late bank transfer.
 *
 * A refund paid by bank transfer usually leaves a completed hand-back task, and
 * its credit note names that task. Some leave only the note: one raised by hand
 * in Xero, say. No task counts such a refund, so whoever adds up what a payment
 * gave back from its tasks and credits has to add these cents too.
 *
 * WHAT COUNTS. The payment's live `REFUND_CREDIT_NOTE` notes, and the ones an
 * officer resolved by hand, that name no hand-back. Never an invoice correction
 * or account credit (their notes have other roles), and never a card refund's.
 *
 * WHAT IS NOT PROVED. `doubt` names the first reason a note's cents cannot be
 * trusted. They are then left out of `cents`, never guessed: the caller raises no
 * more than the transfer's own cash and tells the officers of the rest.
 *
 * Reads only, on the caller's transaction, under the locks the caller holds.
 */
import type { Prisma } from "@prisma/client";
import { noteHandBackTaskId, refundNoteHandBackTasks } from "@/lib/bank-refund-void-scan";
import { cardRefundIdOfNoteRow } from "@/lib/card-refund-own-note-share";
import { LATE_CASH_NOTE_REFUND_DOUBTS, type LateCashNoteRefundDoubt } from "@/lib/late-cash-after-cancel-note";
import { CANCELLATION_HAND_BACK_WHERE, isEditRefundHandBackTask, NON_CANCELLATION_HAND_BACK_WHERE } from "@/lib/manual-refund-task-settlement-rules";
import { handBackNamedInPayload } from "@/lib/refund-note-hand-back-keys";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { isStandingRetirement } from "@/lib/xero-missing-refund-note";
import { readCashRefundMethod } from "@/lib/xero-payment-credit-note-payload";
import {
  isCoveredByExistingNoteRow,
  isRefundCreditNoteLinkCancelledInXero,
  readRefundNoteLinks,
  recordedRefundNoteAmountCents,
  refundNoteIdSetsOf,
} from "@/lib/xero-refund-note-status";
import { paymentRefundNoteCreateRowsWhere, readResolvedRefundCreditNoteCoverage } from "@/lib/xero-resolved-in-xero-fences";
import { asRecord } from "@/lib/xero-json";
import { readFailedLaterCardRefunds } from "@/lib/xero-inbound/failed-card-refund-recount";
import { noCashModificationNoteIds, readModificationNoteCash } from "@/lib/xero-inbound/account-credit-modification-notes";

export type NoteOnlyRefunds = {
  /** The proved cents only a note records. */
  cents: number;
  /** The first reason some note's cents are left out, or null when every note is accounted for. */
  doubt: LateCashNoteRefundDoubt | null;
};

type Tx = Prisma.TransactionClient;
type NoteRef = Parameters<typeof noteHandBackTaskId>[2];

/** Whether a payment's refund note names no hand-back, so no task on the payment is known to record its refund. */
export async function namesNoHandBack(tx: Tx, paymentId: string, note: NoteRef): Promise<boolean> {
  return (await noteHandBackTaskId(tx, paymentId, note)) === null;
}

/** Whether a note's raising row says it was for a card refund. */
const isCardRefundRow = (row: { requestPayload: unknown; correlationKey?: string | null } | null): boolean =>
  row !== null && (cardRefundIdOfNoteRow(row) !== null || readCashRefundMethod(asRecord(row.requestPayload)) === "card");

/**
 * The row whose note this is, and whether the app raised it (ALP-1230, `INV-PAY-195`). A row that only closed as covered by
 * a note carries its id too, though somebody typed that note into Xero; a row that raised it is taken first.
 */
async function readNoteRow(tx: Tx, paymentId: string, creditNoteId: string) {
  const rows = await tx.xeroSyncOperation.findMany({
    where: { entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: paymentId, xeroObjectId: creditNoteId },
    orderBy: { createdAt: "asc" },
    select: { id: true, requestPayload: true, responsePayload: true, correlationKey: true },
  });
  const raiser = rows.find((row) => !isCoveredByExistingNoteRow(row));
  return { row: raiser ?? rows[0] ?? null, raisedByApp: raiser !== undefined };
}

/** Whether a booking change's live note records a refund that was paid, rather than a correction, a credit or one still owed. */
async function hasPaidEditRefundNote(tx: Tx, bookingId: string): Promise<boolean> {
  const edits = await tx.bookingModification.findMany({ where: { bookingId }, select: { id: true } });
  if (edits.length === 0) return false;
  const links = await tx.xeroObjectLink.findMany({
    where: { localModel: "BookingModification", localId: { in: edits.map((edit) => edit.id) }, xeroObjectType: "CREDIT_NOTE", role: MODIFICATION_CREDIT_NOTE_ROLE, active: true },
    select: { xeroObjectId: true, metadata: true },
  });
  const ids = links.filter((link) => !isRefundCreditNoteLinkCancelledInXero(link.metadata)).map((link) => link.xeroObjectId);
  if (ids.length === 0) return false;
  const [cash, noCash] = [await readModificationNoteCash(ids, tx), await noCashModificationNoteIds(ids, tx)];
  // A note with no row of its own on record says nothing about its cash, so it is a doubt too.
  return ids.some((id) => !noCash.has(id) && (cash.get(id) ?? "refund") === "refund");
}

/**
 * Whether something the payment already records could be the refund a note that names nothing was raised for. Beside a
 * card refund every such note could be: a row that says "bank transfer" may only have taken that from the payment.
 */
async function mayBeRecordedAlready(tx: Tx, paymentId: string, namedTaskIds: ReadonlySet<string>): Promise<boolean> {
  for (const taskId of (await refundNoteHandBackTasks(tx, paymentId)).keys()) if (!namedTaskIds.has(taskId)) return true;
  return (await tx.paymentTransaction.count({ where: { paymentId, source: "STRIPE", refundedAmountCents: { gt: 0 } } })) > 0;
}

/**
 * When the first hand-back still open, that no note names, was raised, or null. A note made since may be that refund, sent
 * by hand before anyone marked it paid. One already there when it was raised is not: a late transfer's item is sized less
 * the notes it finds.
 *
 * EVERY KIND WHOSE MONEY THE SETTLE ALREADY COUNTS (`INV-PAY-117`): a cancellation's own, an approved refund request's
 * (it pays a closed item's money) and the re-confirmation of a voided note's refund (its completed item still counts). A
 * note made for one of those would count that money twice. Not a booking change's: the settle counts none of its money,
 * so a note for it is counted once, and doubting that note would give the money back again. A card refund's "Paid
 * another way" record is never open.
 */
async function firstOpenHandBackAt(tx: Tx, paymentId: string, namedTaskIds: ReadonlySet<string>): Promise<Date | null> {
  const open = await tx.manualRefundTask.findMany({ where: { paymentId, status: "OPEN", OR: [CANCELLATION_HAND_BACK_WHERE, NON_CANCELLATION_HAND_BACK_WHERE] }, select: { id: true, kind: true, occurrenceKey: true, createdAt: true } });
  const raised = open.flatMap((task) => (!isEditRefundHandBackTask(task) && !namedTaskIds.has(task.id) ? [task.createdAt] : []));
  return raised.reduce<Date | null>((first, at) => (first === null || at < first ? at : first), null);
}

/** A standing refund note that names no hand-back: its cents, null where they cannot be read, and since when it is on record. */
export type UnnamedRefundNote = {
  /** The note's id in Xero, or null for one an officer resolved by hand with no live link of its own. */
  linkedNoteId: string | null;
  number: string | null;
  cents: number | null;
  since: Date | null;
  /** Whether a row of the app's raised it; false for one typed into Xero, which a row may since have closed against. */
  raisedByApp: boolean;
};

export type NoteOnlyReading = NoteOnlyRefunds & {
  /**
   * Every standing note that names no hand-back, before any doubt leaves one out. With them, each note typed into Xero that
   * a card refund's row closed against, where Stripe failed a card refund later: it may be that money sent by bank instead.
   * `cents` never holds one of those, as nothing proves it.
   */
  unnamed: UnnamedRefundNote[];
  /** The doubt that is about every unnamed note, since nothing says which one it is about. */
  aboutEveryNote: Extract<LateCashNoteRefundDoubt, "may-be-recorded" | "hold-released"> | null;
  /** The notes whose raising row says they were a card refund's, voided ones too, with the refund it names, if any. */
  cardNotes: Array<{ cardRefundId: string | null; cents: number | null }>;
  /** Notes that name nothing and no longer stand (voided, retired or set aside). */
  fallenNotes: Array<{ cents: number | null; since: Date }>;
};

/** What the payment gave back that only its refund notes record, and the first reason any of it is not proved. */
export async function readNoteOnlyRefunds(tx: Tx, paymentId: string): Promise<NoteOnlyRefunds> {
  const { cents, doubt } = await readUnnamedRefundNotes(tx, paymentId);
  return { cents, doubt };
}

/** The one reading (`INV-SSOT-001`) behind the answer above and the one beside a live payment's own rows (`note-only-beside-rows.ts`). */
export async function readUnnamedRefundNotes(tx: Tx, paymentId: string): Promise<NoteOnlyReading> {
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { bookingId: true, internetBankingHoldReleasedAt: true } });
  const links = await readRefundNoteLinks(paymentId, tx);
  const { live } = refundNoteIdSetsOf(links);
  const rows = await tx.xeroSyncOperation.findMany({
    where: paymentRefundNoteCreateRowsWhere(paymentId),
    select: { id: true, xeroObjectId: true, requestPayload: true, responsePayload: true, correlationKey: true, status: true, manuallyResolvedAt: true },
  });
  const { countedRows } = await readResolvedRefundCreditNoteCoverage(paymentId, tx);
  const countedByHand = new Map(countedRows.map((counted) => [counted.operationId, counted]));
  const doubts = new Set<LateCashNoteRefundDoubt>();
  // Only a row that made a note, was resolved by hand or is still queued gives its hand-back one: not one that failed, was
  // cancelled, or was closed as covered by an existing note.
  const hasNote = (row: (typeof rows)[number]) =>
    !isCoveredByExistingNoteRow(row) && (row.xeroObjectId !== null || countedByHand.has(row.id) || row.status === "PENDING" || row.status === "RUNNING");
  const named = new Set(rows.flatMap((row) => (hasNote(row) ? (handBackNamedInPayload(row.requestPayload) ?? []) : [])));
  const notesCountedByHand = new Set(rows.flatMap((row) => (countedByHand.has(row.id) && row.xeroObjectId ? [row.xeroObjectId] : [])));

  const everyUnnamed: UnnamedRefundNote[] = [];
  const cardNotes: NoteOnlyReading["cardNotes"] = [];
  const fallenNotes: NoteOnlyReading["fallenNotes"] = [];
  const typedBesideFailure: UnnamedRefundNote[] = [];
  for (const link of links) {
    const { row, raisedByApp } = await readNoteRow(tx, paymentId, link.xeroObjectId);
    const typedForCard = !raisedByApp && isCardRefundRow(row) && live.has(link.xeroObjectId) && !asRecord(link.metadata)?.handBackTaskId;
    if (typedForCard && (await readFailedLaterCardRefunds([paymentId], tx)).length > 0) {
      typedBesideFailure.push({ linkedNoteId: link.xeroObjectId, number: link.xeroObjectNumber ?? null, cents: await recordedRefundNoteAmountCents(paymentId, link, tx), since: link.createdAt, raisedByApp });
      doubts.add("may-be-recorded");
      continue;
    }
    const taskId = await noteHandBackTaskId(tx, paymentId, link);
    if (taskId !== null) {
      named.add(taskId);
      continue;
    }
    if (isCardRefundRow(row)) {
      cardNotes.push({ cardRefundId: cardRefundIdOfNoteRow(row!), cents: await recordedRefundNoteAmountCents(paymentId, link, tx) });
      continue;
    }
    if (!live.has(link.xeroObjectId)) fallenNotes.push({ cents: await recordedRefundNoteAmountCents(paymentId, link, tx), since: link.createdAt });
    if (live.has(link.xeroObjectId)) everyUnnamed.push({ linkedNoteId: link.xeroObjectId, number: link.xeroObjectNumber ?? null, cents: await recordedRefundNoteAmountCents(paymentId, link, tx), since: link.createdAt, raisedByApp });
    else if (isStandingRetirement(link)) doubts.add("retired");
    else if (isRefundCreditNoteLinkCancelledInXero(link.metadata)) doubts.add("voided");
    // Another note took its place as the payment's one note: its own refund, or a second note for the same one.
    else if (!notesCountedByHand.has(link.xeroObjectId)) doubts.add("set-aside");
  }
  for (const counted of countedRows) {
    const row = rows.find((one) => one.id === counted.operationId) ?? null;
    // Counted above: a link switched off between the two reads would count it twice.
    if (row?.xeroObjectId && live.has(row.xeroObjectId)) continue;
    if (isCardRefundRow(row) || counted.refundRequestId !== null || handBackNamedInPayload(row?.requestPayload) !== null) continue;
    everyUnnamed.push({ linkedNoteId: null, number: null, cents: counted.amountCents, since: row?.manuallyResolvedAt ?? null, raisedByApp: false });
  }

  let unnamed = everyUnnamed;
  const openSince = unnamed.length > 0 ? await firstOpenHandBackAt(tx, paymentId, named) : null;
  if (openSince !== null) {
    const before = unnamed.filter(({ since }) => since !== null && since < openSince);
    if (before.length < unnamed.length) doubts.add("may-be-recorded");
    unnamed = before;
  }
  if (unnamed.some(({ cents }) => cents === null)) doubts.add("no-amount");
  if (await hasPaidEditRefundNote(tx, payment.bookingId)) doubts.add("edit-refund");
  let cents = unnamed.reduce((sum, one) => sum + Math.max(0, one.cents ?? 0), 0);
  // These two put every unnamed note in doubt, since nothing says which one it is about.
  let aboutEveryNote: NoteOnlyReading["aboutEveryNote"] = null;
  if (everyUnnamed.length + typedBesideFailure.length > 0) {
    if (payment.internetBankingHoldReleasedAt) aboutEveryNote = "hold-released";
    if (await mayBeRecordedAlready(tx, paymentId, named)) aboutEveryNote = "may-be-recorded";
  }
  if (unnamed.length > 0) {
    if (payment.internetBankingHoldReleasedAt) doubts.add("hold-released");
    if (aboutEveryNote !== null) {
      doubts.add(aboutEveryNote);
      cents = 0;
    }
  }
  return { cents, doubt: LATE_CASH_NOTE_REFUND_DOUBTS.find((doubt) => doubts.has(doubt)) ?? null, unnamed: [...everyUnnamed, ...typedBesideFailure], aboutEveryNote, cardNotes, fallenNotes };
}
