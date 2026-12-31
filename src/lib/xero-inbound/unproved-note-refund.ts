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
 * check, and the marker names the task and what of it is owed either way.
 *
 * THE ANSWER. Paid, it was the same refund (`INV-PAY-118` for a request). A
 * declined request, or a task dismissed as raised in error, was a second one, and
 * its notes' cents are counted (`count-second-refund.ts`).
 *
 * Every write here is in its caller's transaction, under `lock(1)`
 * (`INV-LOCK-001` to `INV-LOCK-003`). No key of its own, no provider call. The email goes after
 * the commit (`sendOwedBankRefundHeldAlerts`), or from the inbound cron.
 */
import { BookingEventType, PaymentSource, type Prisma } from "@prisma/client";
import { bookingOwner } from "@/lib/booking-owner";
import { BOOKING_OWNER_NAME_SELECT, bookingOwnerName } from "@/lib/booking-owner-name";
import type { ClubFormat } from "@/lib/club-format";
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
import { prisma } from "@/lib/prisma";
import { carriesHeldCheck } from "@/lib/bank-refund-held-note";
import type { RefundOnRecord } from "@/lib/refunds-on-record-words";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import { notOwedIfSecondCents, readWaitingHeldRequest } from "./held-refund-answers";
import { readUnnamedRefundNotes } from "./note-only-refunds";
import { readNoteOnlyBesideRows, type UnclearRefundNote } from "./note-only-beside-rows";
import { readRefundsOnRecord } from "./refunds-on-record";
import { readUncountedNoteRefunds } from "./uncounted-note-refunds";
import { type OwedAlertScope, type OwedMarkerAlert, sendOwedMarkerAlerts } from "./owed-marker-alerts";

type Tx = Prisma.TransactionClient;

/** What a refund being sized has to leave alone, or have an officer check. */
export type HeldBankRefund = {
  bookingId: string;
  paymentId: string;
  /** Who a held request would be paid to; null where an officer's task pays instead. */
  memberId: string | null;
  /** The held request still waiting, and the refund it promises. */
  waiting: { requestId: string; cents: number } | null;
  /** Gone or promised already, so no refund is sized on it and nothing new is held for it: the waiting request, and `uncountedCents`. */
  spokenForCents: number;
  /** The cash this refund leaves alone: the above, and where the app would pay it, what the unanswered notes may have given back. */
  heldCents: number;
  /** The same if every unanswered note was a second refund, whoever pays. */
  leftAloneIfSecondCents: number;
  /** The notes nobody has answered. */
  notes: UnclearRefundNote[];
  refundRaisedAt: Date | null;
  /** The part of `spokenForCents` the notes prove and the stored total has not caught up with. */
  uncountedCents: number;
  /** The stored total and the rows' refunds `uncountedCents` was measured from (`heldAfterRecount`). */
  asRead: { storedCents: number; rowsCents: number };
};

/**
 * What is held on this payment now, or null when nothing is. `officerPays`: this refund goes out as an officer's task
 * whatever the booking, so its notes are the task's to check. `seen` is the caller's own payment, which answers at once
 * for a card payment; every figure is read again here.
 */
export async function readHeldBankRefund(db: Tx, seen: { id: string; source: PaymentSource }, { officerPays = false }: { officerPays?: boolean } = {}): Promise<HeldBankRefund | null> {
  if (seen.source !== PaymentSource.INTERNET_BANKING) return null;
  const paymentId = seen.id;
  const payment = await db.payment.findUnique({
    where: { id: paymentId },
    select: { bookingId: true, source: true, amountCents: true, refundedAmountCents: true },
  });
  if (!payment || payment.source !== PaymentSource.INTERNET_BANKING) return null;
  const leftCents = Math.max(0, payment.amountCents - payment.refundedAmountCents);
  // Nothing is left to refund, so there is nothing to hold or to check.
  if (leftCents === 0) return null;
  const { unclear, refundRaisedAt } = await readNoteOnlyBesideRows(db, paymentId);
  const waiting = await readWaitingHeldRequest(db, payment.bookingId);
  const notes = unclear.filter((note) => note.answer !== "same");
  const uncounted = await readUncountedNoteRefunds(db, paymentId);
  const uncountedCents = Math.min(leftCents, uncounted.cents);
  const promisedCents = waiting?.cents ?? 0;
  const doubtedCents = Math.max(promisedCents, notes.reduce((sum, note) => sum + note.cents, 0));
  const spokenForCents = Math.min(leftCents, uncountedCents + promisedCents);
  // The caller nets every open task whole; one about these notes would owe less of it if they were a second refund.
  const notOwedCents = await notOwedIfSecondCents(db, payment.bookingId, { notes });
  const leftAloneIfSecondCents = Math.max(spokenForCents, Math.min(leftCents, uncountedCents + doubtedCents - notOwedCents));
  if (leftAloneIfSecondCents === 0) return null;
  const booking = await db.booking.findUniqueOrThrow({ where: { id: payment.bookingId }, select: { memberId: true, organiserSettled: true } });
  const memberId = officerPays || booking.organiserSettled ? null : bookingOwner(booking).memberId;
  return { bookingId: payment.bookingId, paymentId, memberId, waiting, spokenForCents, heldCents: memberId === null ? spokenForCents : leftAloneIfSecondCents, leftAloneIfSecondCents, notes, refundRaisedAt, uncountedCents, asRead: { storedCents: uncounted.storedCents, rowsCents: uncounted.rowsCents } };
}

/**
 * The same reading once the stored total has grown to `refundedAmountCents`. A recount that has since counted a note this
 * reading found uncounted moved its cents onto the total, so they are left alone there and no longer here. What the rows
 * grew by is another refund (a card's, by its webhook), never that note's.
 */
export async function heldAfterRecount(db: Pick<Tx, "paymentTransaction">, held: HeldBankRefund, refundedAmountCents: number): Promise<HeldBankRefund> {
  const grownCents = refundedAmountCents - held.asRead.storedCents;
  if (held.uncountedCents === 0 || grownCents <= 0) return held;
  const rows = await db.paymentTransaction.aggregate({ where: { paymentId: held.paymentId }, _sum: { refundedAmountCents: true } });
  const onRowsCents = Math.max(0, (rows._sum.refundedAmountCents ?? 0) - held.asRead.rowsCents);
  const caughtUpCents = Math.min(held.uncountedCents, Math.max(0, grownCents - onRowsCents));
  const less = (cents: number) => Math.max(0, cents - caughtUpCents);
  return { ...held, spokenForCents: less(held.spokenForCents), heldCents: less(held.heldCents), leftAloneIfSecondCents: less(held.leftAloneIfSecondCents), uncountedCents: held.uncountedCents - caughtUpCents };
}

const noteSnapshots = (notes: readonly UnclearRefundNote[]): BankRefundHeldEventSnapshot["notes"] =>
  notes.map(({ creditNoteId, creditNoteNumber, cents, recordedAt }) => ({ creditNoteId, creditNoteNumber, cents, recordedAt: recordedAt?.toISOString() ?? null }));

/**
 * File a request for what this refund newly holds, or add it to the one waiting, and answer the request as it now
 * stands; null when none waits. Under the caller's `lock(1)`, so one request at a time waits and its number is the next.
 * `fromEdit`: a live booking's edit owes it, which the journal posts apart from a cancel's (`raiseRefundRequestHandBack`).
 */
export async function fileHeldBankRefund(tx: Tx, held: HeldBankRefund, newlyHeldCents: number, { fromEdit }: { fromEdit: boolean }): Promise<{ requestId: string; cents: number } | null> {
  const { bookingId, memberId, waiting } = held;
  if (newlyHeldCents <= 0 || memberId === null) return waiting;
  const cents = (waiting?.cents ?? 0) + newlyHeldCents;
  if (waiting) {
    const raised = await tx.refundRequest.updateMany({ where: { id: waiting.requestId, status: "PENDING", requestedAmountCents: waiting.cents }, data: { requestedAmountCents: cents } });
    if (raised.count !== 1) throw new Error(`Held refund request moved under lock(1) (ALP-1230): ${waiting.requestId}`);
    await raiseHeldMarker(tx, held, waiting.requestId, { cents, fromEditCents: fromEdit ? newlyHeldCents : 0 });
    return { requestId: waiting.requestId, cents };
  }
  const filed = await tx.refundRequest.count({ where: { bookingId, id: exactPrefix(heldRefundRequestIdPrefixOf(bookingId)) } });
  const id = heldRefundRequestId(bookingId, filed + 1);
  await tx.refundRequest.create({ data: { id, bookingId, memberId, reason: HELD_REFUND_REQUEST_REASON, requestedAmountCents: cents } });
  await writeMarker(tx, held, { refundRequestId: id, manualRefundTaskId: null, cents, fromEditCents: fromEdit ? cents : 0, owedIfSecondCents: null });
  return { requestId: id, cents };
}

/** A refund an officer's task pays, with a note to check first. */
export type HeldTaskCheck = { held: HeldBankRefund; owedIfSecondCents: number };

/** Whether that task has to carry a check: only where a second refund would leave less of it owed. */
export function heldTaskCheck(held: HeldBankRefund | null, { payCents, owedIfSecondCents }: { payCents: number; owedIfSecondCents: number }): HeldTaskCheck | null {
  return held && held.memberId === null && held.notes.length > 0 && owedIfSecondCents < payCents ? { held, owedIfSecondCents } : null;
}

/** The task that pays this refund carries the check: its notes are named beside it, and the officers get the same email. */
export async function recordHeldCheckOnTask(tx: Tx, { held, owedIfSecondCents }: HeldTaskCheck, task: { id: string; cents: number }): Promise<void> {
  await writeMarker(tx, held, { refundRequestId: null, manualRefundTaskId: task.id, cents: task.cents, fromEditCents: 0, owedIfSecondCents });
}

async function writeMarker(tx: Tx, held: HeldBankRefund, asked: Pick<BankRefundHeldEventSnapshot, "refundRequestId" | "manualRefundTaskId" | "cents" | "fromEditCents" | "owedIfSecondCents">): Promise<void> {
  const snapshot: BankRefundHeldEventSnapshot = {
    kind: BANK_REFUND_HELD_EVENT_KIND,
    paymentId: held.paymentId,
    ...asked,
    notes: noteSnapshots(held.notes),
    secondRefundCountedAt: null,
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

/**
 * One marker for a request, however often it is raised: the officers are emailed once and read the amount on the page.
 * The email's sender may be claiming it or recording it sent, so each write is conditional on the marker as read.
 */
async function raiseHeldMarker(tx: Tx, held: HeldBankRefund, refundRequestId: string, raised: { cents: number; fromEditCents: number }): Promise<void> {
  const still = noteSnapshots(held.notes);
  await rewriteHeldMarker(tx, () => readHeldMarker(tx, held.bookingId, { refundRequestId }), (seen) => ({
    ...seen,
    cents: raised.cents,
    fromEditCents: seen.fromEditCents + raised.fromEditCents,
    notes: [...seen.notes.filter((note) => !still.some(({ creditNoteId }) => creditNoteId === note.creditNoteId)), ...still],
  }));
}

type HeldMarker = { id: string; snapshot: BankRefundHeldEventSnapshot };

const MARKER_REWRITE_TRIES = 3;

/** Change a marker without losing what its email's sender writes beside us, which takes no lock. */
export async function rewriteHeldMarker(tx: Tx, read: () => Promise<HeldMarker | null>, change: (seen: BankRefundHeldEventSnapshot) => BankRefundHeldEventSnapshot): Promise<void> {
  for (let tries = 0; tries < MARKER_REWRITE_TRIES; tries += 1) {
    const marker = await read();
    if (!marker) break;
    const next = change(marker.snapshot);
    const written = await tx.bookingEvent.updateMany({
      where: { id: marker.id, snapshot: { equals: marker.snapshot as unknown as Prisma.InputJsonValue } },
      data: { amountCents: next.cents, snapshot: next as unknown as Prisma.InputJsonValue },
    });
    if (written.count === 1) return;
  }
  throw new Error("A held refund's marker is missing or kept changing (ALP-1230)");
}

/** The marker of one held request, or of the task that carries its own check. */
export async function readHeldMarker(db: Pick<Tx, "bookingEvent">, bookingId: string, about: { refundRequestId: string } | { manualRefundTaskId: string }): Promise<HeldMarker | null> {
  const [path, id] = "refundRequestId" in about ? ["refundRequestId", about.refundRequestId] : ["manualRefundTaskId", about.manualRefundTaskId];
  const marker = await db.bookingEvent.findFirst({
    where: { bookingId, type: BookingEventType.CANCELLED, snapshot: { path: ["kind"], equals: BANK_REFUND_HELD_EVENT_KIND }, AND: [{ snapshot: { path: [path], equals: id } }] },
    select: { id: true, snapshot: true },
  });
  const snapshot = asBankRefundHeldSnapshot(marker?.snapshot);
  return marker && snapshot ? { id: marker.id, snapshot } : null;
}

/** The notes a held request asks about, for the officers' page, and which of them Xero has since voided. */
export async function readHeldRequestNotes(
  db: Tx,
  { bookingId, refundRequestId }: { bookingId: string; refundRequestId: string },
): Promise<{ refundRaisedAt: string | null; notes: Array<BankRefundHeldEventSnapshot["notes"][number] & { stillInXero: boolean }>; onRecord: RefundOnRecord[] } | null> {
  const marker = await readHeldMarker(db, bookingId, { refundRequestId });
  if (!marker) return null;
  const { unnamed } = await readUnnamedRefundNotes(db, marker.snapshot.paymentId);
  const standing = new Set(unnamed.map((note) => note.linkedNoteId));
  return { refundRaisedAt: marker.snapshot.refundRaisedAt, notes: marker.snapshot.notes.map((note) => ({ ...note, stillInXero: standing.has(note.creditNoteId) })), onRecord: await onRecordFor(db, bookingId, marker.snapshot) };
}

/** What the officer compares with the bank for one question, as it stands now. */
const onRecordFor = (db: Tx, bookingId: string, { paymentId, notes, manualRefundTaskId }: BankRefundHeldEventSnapshot): Promise<RefundOnRecord[]> =>
  readRefundsOnRecord(db, { bookingId, paymentId, aboutNoteIds: notes.map(({ creditNoteId }) => creditNoteId), exceptTaskId: manualRefundTaskId ?? undefined });

/** The same list for each open refund task that carries the check itself, by task id. */
export async function readCheckedTasksOnRecord(db: Tx, tasks: ReadonlyArray<{ id: string; bookingId: string; reason: string | null }>): Promise<Map<string, RefundOnRecord[]>> {
  const onRecord = new Map<string, RefundOnRecord[]>();
  for (const task of tasks.filter(carriesHeldCheck)) {
    const marker = await readHeldMarker(db, task.bookingId, { manualRefundTaskId: task.id });
    if (marker) onRecord.set(task.id, await onRecordFor(db, task.bookingId, marker.snapshot));
  }
  return onRecord;
}

/** Whether what the marker asks still waits for an officer. */
async function stillWaits({ refundRequestId, manualRefundTaskId }: BankRefundHeldEventSnapshot): Promise<boolean> {
  if (refundRequestId) return (await prisma.refundRequest.count({ where: { id: refundRequestId, status: "PENDING" } })) > 0;
  return manualRefundTaskId !== null && (await prisma.manualRefundTask.count({ where: { id: manualRefundTaskId, status: "OPEN" } })) > 0;
}

const bankRefundHeldAlert = (format: ClubFormat): OwedMarkerAlert<BankRefundHeldEventSnapshot> => ({
  kind: BANK_REFUND_HELD_EVENT_KIND,
  name: "the notice of a bank transfer refund on hold (ALP-1230)",
  asSnapshot: asBankRefundHeldSnapshot,
  maxUndelivered: CASH_SETTLEMENT_ALERT_MAX_UNDELIVERED,
  send: async ({ bookingId, snapshot }) => {
    // Answered while its email was still owed: asking again would be wrong, so the notice is closed unsent.
    if (!(await stillWaits(snapshot))) return "no-longer-needed";
    const booking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { checkIn: true, checkOut: true, ...BOOKING_OWNER_NAME_SELECT } });
    const onRecord = await onRecordFor(prisma, bookingId, snapshot);
    return sendAdminBankRefundHeldAlert({ onRecord, memberName: bookingOwnerName(booking), checkIn: booking.checkIn, checkOut: booking.checkOut, bookingId, held: snapshot.refundRequestId !== null, cents: snapshot.cents, notes: snapshot.notes, refundRaisedAt: snapshot.refundRaisedAt }, format);
  },
});

/** Send every owed notice in `scope`; answers how many it recorded sent. */
export const sendOwedBankRefundHeldAlerts = (scope: OwedAlertScope, format: ClubFormat): Promise<number> => sendOwedMarkerAlerts(bankRefundHeldAlert(format), scope);
