/**
 * THE MONEY HELD WHILE AN OFFICER SAYS WHICH REFUND A CREDIT NOTE IS FOR
 * (ALP-1230, `INV-PAY-195`; owner decision, 31 Dec 2026).
 *
 * A bank transfer's credit note typed into Xero may be the paperwork for a
 * refund already on its rows, or a second one (`note-only-beside-rows.ts`). A
 * cancel or an edit that would pay out what a second one already gave back pays
 * the rest and holds that part: `heldRefundRequestId` files one PENDING refund
 * request for exactly what the policy would have paid, and a marker names the
 * request, the notes and their cents. While it waits its money is promised, so
 * no other refund is sized on it; a later cancel adds to the same request.
 *
 * WHERE AN OFFICER PAYS ANYWAY (an organisation, a group organiser, a cash
 * settlement, a dispute) nothing is held: the task's own reason carries the
 * check, and the marker names the task.
 *
 * THE ANSWER. Approved, it is paid as any approved request is
 * (`INV-PAY-118`). Declined, it was a second refund, so the notes' cents go onto
 * the payment and cannot be asked for again (`countSecondRefund`).
 *
 * Every write here is in its caller's transaction, under `lock(1)` and, on a
 * decline, the booking row and the Payment row (`INV-LOCK-001` to
 * `INV-LOCK-003`). No key of its own, no provider call. The email goes after
 * the commit (`sendOwedBankRefundHeldAlerts`), or from the inbound cron.
 */
import { BookingEventType, BookingStatus, PaymentSource, PaymentStatus, Prisma } from "@prisma/client";
import { BOOKING_OWNER_NAME_SELECT, bookingOwnerName } from "@/lib/booking-owner-name";
import type { ClubFormat } from "@/lib/club-format";
import { refundAppealApprovalCeiling } from "@/lib/edit-refund-hand-back";
import { sendAdminBankRefundHeldAlert } from "@/lib/email";
import { HELD_REFUND_REQUEST_REASON, heldRefundRequestId, heldRefundRequestIdPrefixOf } from "@/lib/held-refund-request";
import {
  asBankRefundHeldSnapshot,
  BANK_REFUND_HELD_EVENT_KIND,
  BANK_REFUND_HELD_EVENT_REASON,
  BANK_REFUND_TO_CHECK_EVENT_REASON,
  type BankRefundHeldEventSnapshot,
  CASH_SETTLEMENT_ALERT_MAX_UNDELIVERED,
} from "@/lib/manual-settlement-reversal-event";
import { writeMirrorRefundIntoLedger } from "@/lib/mirror-refund-fold-write";
import { prisma } from "@/lib/prisma";
import { readSupersededCaptureHeldBack } from "@/lib/superseded-capture-hold-back";
import { readUnnamedRefundNotes } from "./note-only-refunds";
import { readNoteOnlyBesideRows, type UnclearRefundNote } from "./note-only-beside-rows";
import { type OwedAlertScope, type OwedMarkerAlert, sendOwedMarkerAlerts } from "./owed-marker-alerts";
import { decideBankTransferRefundedTotal } from "./retire-unlisted-credit-note-allocations";

type Tx = Prisma.TransactionClient;

/** What a refund being sized has to leave alone, or have an officer check. */
export type HeldBankRefund = {
  bookingId: string;
  paymentId: string;
  /** Who a held request would be paid to; null where an officer's task pays instead. */
  memberId: string | null;
  /** The held request still waiting, and the refund it promises. */
  waiting: { requestId: string; cents: number } | null;
  /** The refundable cash no refund may be sized on: what the unanswered notes may have given back, never less than the waiting request promises. */
  heldCents: number;
  /** The notes nobody has answered. */
  notes: UnclearRefundNote[];
  refundRaisedAt: Date | null;
};

/**
 * What is held on this payment now, or null when nothing is. `officerPays`: this refund goes out as an officer's task
 * whatever the booking, so its notes are the task's to check and only a request already waiting is left alone.
 */
export async function readHeldBankRefund(db: Tx, paymentId: string, { officerPays = false }: { officerPays?: boolean } = {}): Promise<HeldBankRefund | null> {
  const payment = await db.payment.findUnique({
    where: { id: paymentId },
    select: { bookingId: true, source: true, amountCents: true, refundedAmountCents: true, booking: { select: { memberId: true, organiserSettled: true } } },
  });
  // With nothing refunded there is no refund a note could repeat.
  if (!payment || payment.source !== PaymentSource.INTERNET_BANKING || payment.refundedAmountCents <= 0) return null;
  const memberId = officerPays || payment.booking.organiserSettled ? null : payment.booking.memberId;
  const { unclear, refundRaisedAt } = await readNoteOnlyBesideRows(db, paymentId);
  const waiting = await readWaitingHeldRequest(db, payment.bookingId);
  const leftCents = Math.max(0, payment.amountCents - payment.refundedAmountCents);
  const notes = unclear.filter((note) => note.answer !== "same");
  const unansweredCents = memberId === null ? 0 : Math.min(leftCents, notes.reduce((sum, note) => sum + note.cents, 0));
  const heldCents = Math.max(unansweredCents, waiting?.cents ?? 0);
  if (heldCents === 0 && notes.length === 0) return null;
  // Nothing is left to refund, so there is nothing to hold or to check.
  if (leftCents === 0) return null;
  return { bookingId: payment.bookingId, paymentId, memberId, waiting, heldCents, notes, refundRaisedAt };
}

/** The booking's held request still waiting for an answer: at most one, as a second is added to it. */
export async function readWaitingHeldRequest(db: Pick<Tx, "refundRequest">, bookingId: string): Promise<{ requestId: string; cents: number } | null> {
  const request = await db.refundRequest.findFirst({
    where: { bookingId, status: "PENDING", id: { startsWith: heldRefundRequestIdPrefixOf(bookingId) } },
    select: { id: true, requestedAmountCents: true },
  });
  return request && { requestId: request.id, cents: request.requestedAmountCents ?? 0 };
}

/**
 * The refund a request should be for: what the waiting one already promises, plus what this refund would have paid with
 * only that promise left alone, less what it pays with everything held left alone. `refundCents` is the caller's own
 * sizing, asked twice, so the held part is exactly what the policy would have paid.
 */
export function heldRefundCents(held: HeldBankRefund, refundCents: (leftAloneCents: number) => number): number {
  const promisedCents = held.waiting?.cents ?? 0;
  return promisedCents + Math.max(0, refundCents(promisedCents) - refundCents(held.heldCents));
}

const noteSnapshots = (notes: readonly UnclearRefundNote[]): BankRefundHeldEventSnapshot["notes"] =>
  notes.map(({ creditNoteId, creditNoteNumber, cents, recordedAt }) => ({ creditNoteId, creditNoteNumber, cents, recordedAt: recordedAt?.toISOString() ?? null }));

/**
 * File the held refund, or raise the waiting request to it, and answer what this refund newly holds. Under the caller's
 * `lock(1)`, so one request at a time waits and its number is the next one.
 */
export async function fileHeldBankRefund(tx: Tx, held: HeldBankRefund, cents: number): Promise<number> {
  const { bookingId, memberId, waiting } = held;
  const newlyHeldCents = cents - (waiting?.cents ?? 0);
  if (newlyHeldCents <= 0 || memberId === null) return 0;
  if (waiting) {
    const raised = await tx.refundRequest.updateMany({ where: { id: waiting.requestId, status: "PENDING", requestedAmountCents: waiting.cents }, data: { requestedAmountCents: cents } });
    if (raised.count !== 1) throw new Error(`Held refund request moved under lock(1) (ALP-1230): ${waiting.requestId}`);
    await raiseHeldMarker(tx, held, waiting.requestId, cents);
    return newlyHeldCents;
  }
  const filed = await tx.refundRequest.count({ where: { bookingId, id: { startsWith: heldRefundRequestIdPrefixOf(bookingId) } } });
  const id = heldRefundRequestId(bookingId, filed + 1);
  await tx.refundRequest.create({ data: { id, bookingId, memberId, reason: HELD_REFUND_REQUEST_REASON, requestedAmountCents: cents } });
  await writeMarker(tx, held, { refundRequestId: id, manualRefundTaskId: null, cents });
  return newlyHeldCents;
}

/** The task that pays this refund carries the check: its notes are named beside it, and the officers get the same email. */
export async function recordHeldCheckOnTask(tx: Tx, held: HeldBankRefund, task: { id: string; cents: number }): Promise<void> {
  await writeMarker(tx, held, { refundRequestId: null, manualRefundTaskId: task.id, cents: task.cents });
}

async function writeMarker(tx: Tx, held: HeldBankRefund, asked: { refundRequestId: string | null; manualRefundTaskId: string | null; cents: number }): Promise<void> {
  const snapshot: BankRefundHeldEventSnapshot = {
    kind: BANK_REFUND_HELD_EVENT_KIND,
    paymentId: held.paymentId,
    ...asked,
    notes: noteSnapshots(held.notes),
    refundRaisedAt: held.refundRaisedAt?.toISOString() ?? null,
    alertClaimedAt: null,
    alertSentAt: null,
  };
  await tx.bookingEvent.create({
    data: {
      bookingId: held.bookingId,
      type: BookingEventType.CANCELLED,
      actorMemberId: null,
      amountCents: asked.cents,
      reason: asked.refundRequestId ? BANK_REFUND_HELD_EVENT_REASON : BANK_REFUND_TO_CHECK_EVENT_REASON,
      snapshot: snapshot as unknown as Prisma.InputJsonValue,
    },
  });
}

/** One marker for a request, however often it is raised: the officers are emailed once and read the amount on the page. */
async function raiseHeldMarker(tx: Tx, held: HeldBankRefund, refundRequestId: string, cents: number): Promise<void> {
  const marker = await readHeldMarker(tx, held.bookingId, refundRequestId);
  if (!marker) throw new Error(`Held refund request has no marker (ALP-1230): ${refundRequestId}`);
  const still = noteSnapshots(held.notes);
  const gone = marker.snapshot.notes.filter((note) => !still.some(({ creditNoteId }) => creditNoteId === note.creditNoteId));
  const snapshot: BankRefundHeldEventSnapshot = { ...marker.snapshot, cents, notes: [...gone, ...still] };
  await tx.bookingEvent.update({ where: { id: marker.id }, data: { amountCents: cents, snapshot: snapshot as unknown as Prisma.InputJsonValue } });
}

async function readHeldMarker(db: Pick<Tx, "bookingEvent">, bookingId: string, refundRequestId: string): Promise<{ id: string; snapshot: BankRefundHeldEventSnapshot } | null> {
  const marker = await db.bookingEvent.findFirst({
    where: { bookingId, type: BookingEventType.CANCELLED, snapshot: { path: ["kind"], equals: BANK_REFUND_HELD_EVENT_KIND }, AND: [{ snapshot: { path: ["refundRequestId"], equals: refundRequestId } }] },
    select: { id: true, snapshot: true },
  });
  const snapshot = asBankRefundHeldSnapshot(marker?.snapshot);
  return marker && snapshot ? { id: marker.id, snapshot } : null;
}

/**
 * The officer said the note was a SECOND refund: its cents have gone back, so they go onto the payment. The caller has
 * claimed the request as declined and holds `lock(1)`, the booking row and the Payment row. Only a note Xero still holds
 * counts: one voided while the request waited gave nothing back.
 *
 * A live booking's total is decided again, which now adds the note beside the rows. A cancelled one's rows carry the whole
 * total, so the cents are folded onto them, never past what is still refundable (`refundAppealApprovalCeiling`), so a
 * hand-back still open can be paid.
 */
export async function countSecondRefund(tx: Tx, { bookingId, refundRequestId }: { bookingId: string; refundRequestId: string }): Promise<void> {
  const marker = await readHeldMarker(tx, bookingId, refundRequestId);
  if (!marker) throw new Error(`Held refund request has no marker (ALP-1230): ${refundRequestId}`);
  const { paymentId, notes } = marker.snapshot;
  const { booking, ...payment } = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { id: true, bookingId: true, status: true, amountCents: true, refundedAmountCents: true, booking: { select: { status: true } } },
  });
  if (booking.status !== BookingStatus.CANCELLED) {
    await decideBankTransferRefundedTotal(tx, { id: payment.id, invoiceId: null, creditNoteId: null }, true);
    return;
  }
  const { unnamed } = await readUnnamedRefundNotes(tx, payment.id);
  const standing = new Map(unnamed.map((note) => [note.linkedNoteId, note]));
  const secondCents = notes.reduce((sum, { creditNoteId, cents }) => {
    const note = standing.get(creditNoteId);
    return note ? sum + Math.min(note.cents ?? cents, cents) : sum;
  }, 0);
  const { ceilingCents } = await refundAppealApprovalCeiling(tx, { id: payment.id, bookingId });
  const countedCents = Math.min(secondCents, ceilingCents);
  if (countedCents <= 0) return;
  const heldBack = await readSupersededCaptureHeldBack(tx, payment.id);
  const refundedAmountCents = payment.refundedAmountCents + countedCents;
  const status = refundedAmountCents >= payment.amountCents ? PaymentStatus.REFUNDED : PaymentStatus.PARTIALLY_REFUNDED;
  await tx.payment.update({ where: { id: payment.id }, data: { refundedAmountCents, status } });
  await writeMirrorRefundIntoLedger(tx, { id: payment.id, status, refundedAmountCents }, heldBack.byTransaction, { acceptFullyRefunded: true });
}

/** The notes a held request asks about, for the officers' page, and which of them Xero has since voided. */
export async function readHeldRequestNotes(
  db: Tx,
  { bookingId, refundRequestId }: { bookingId: string; refundRequestId: string },
): Promise<{ refundRaisedAt: string | null; notes: Array<BankRefundHeldEventSnapshot["notes"][number] & { stillInXero: boolean }> } | null> {
  const marker = await readHeldMarker(db, bookingId, refundRequestId);
  if (!marker) return null;
  const { unnamed } = await readUnnamedRefundNotes(db, marker.snapshot.paymentId);
  const standing = new Set(unnamed.map((note) => note.linkedNoteId));
  return { refundRaisedAt: marker.snapshot.refundRaisedAt, notes: marker.snapshot.notes.map((note) => ({ ...note, stillInXero: standing.has(note.creditNoteId) })) };
}

const bankRefundHeldAlert = (format: ClubFormat): OwedMarkerAlert<BankRefundHeldEventSnapshot> => ({
  kind: BANK_REFUND_HELD_EVENT_KIND,
  name: "the notice of a bank transfer refund on hold (ALP-1230)",
  asSnapshot: asBankRefundHeldSnapshot,
  maxUndelivered: CASH_SETTLEMENT_ALERT_MAX_UNDELIVERED,
  send: async ({ bookingId, snapshot }) => {
    const booking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { checkIn: true, checkOut: true, ...BOOKING_OWNER_NAME_SELECT } });
    return sendAdminBankRefundHeldAlert({ memberName: bookingOwnerName(booking), checkIn: booking.checkIn, checkOut: booking.checkOut, bookingId, held: snapshot.refundRequestId !== null, cents: snapshot.cents, notes: snapshot.notes, refundRaisedAt: snapshot.refundRaisedAt }, format);
  },
});

/** Send every owed notice in `scope`; answers how many it recorded sent. */
export const sendOwedBankRefundHeldAlerts = (scope: OwedAlertScope, format: ClubFormat): Promise<number> => sendOwedMarkerAlerts(bankRefundHeldAlert(format), scope);
