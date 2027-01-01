/**
 * WHAT THE OFFICERS WERE ASKED ABOUT AN UNCLEAR REFUND NOTE, AND WHAT THEY
 * ANSWERED (ALP-1230, `INV-PAY-196`), per note. The question is a durable
 * marker (`BANK_REFUND_HELD_EVENT_KIND`) naming the notes; the answer is the
 * state of what it raised, never copied, so the two cannot disagree:
 *
 * - a held refund request: approved is the same refund, declined a second one;
 * - a refund task that carried the check itself: paid is the same refund. It is
 *   a second one only where its dismissal said so and counted the note
 *   (`secondRefundCountedAt`, `count-second-refund.ts`). Dismissed for any other
 *   reason (the member declined it, say), nobody has answered.
 *
 * Reads only.
 */
import { BookingEventType, type Prisma } from "@prisma/client";
import { HELD_REFUND_REQUEST_ID_PREFIX, heldRefundRequestIdPrefixOf } from "@/lib/held-refund-request";
import type { CardShortfallTaskStatuses } from "@/lib/cancelled-refund-states";
import { isDeclinedHandBackTask } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { refundRequestHandBackOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import { asBankRefundHeldSnapshot, BANK_REFUND_HELD_EVENT_KIND } from "@/lib/manual-settlement-reversal-event";

type HeldRefundAnswerDb = Pick<Prisma.TransactionClient, "bookingEvent" | "refundRequest" | "manualRefundTask">;

export type HeldRefundAnswer = {
  answer: "waiting" | "same" | "second";
  /** The cents the question was about. */
  cents: number;
  /** What every "second refund" answer about it has put on the payment's total (`count-second-refund.ts`). */
  countedCents: number;
};

const REQUEST_ANSWER = { PENDING: "waiting", APPROVED: "same", REJECTED: "second" } as const;
const TASK_ANSWER = { OPEN: "waiting", COMPLETED: "same", DISMISSED: "waiting" } as const;
const ANSWER_ORDER = { waiting: 0, same: 1, second: 2 } as const;

/** By Xero credit note id. A note asked about twice is answered as soon as either question is. */
export async function readHeldRefundAnswers(db: HeldRefundAnswerDb, bookingId: string): Promise<Map<string, HeldRefundAnswer>> {
  const markers = await db.bookingEvent.findMany({
    where: { bookingId, type: BookingEventType.CANCELLED, snapshot: { path: ["kind"], equals: BANK_REFUND_HELD_EVENT_KIND } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { snapshot: true },
  });
  const asked = markers.flatMap((marker) => asBankRefundHeldSnapshot(marker.snapshot) ?? []);
  if (asked.length === 0) return new Map();
  const requestIds = asked.flatMap(({ refundRequestId }) => refundRequestId ?? []);
  const taskIds = asked.flatMap(({ manualRefundTaskId }) => manualRefundTaskId ?? []);
  const requests = requestIds.length === 0 ? [] : await db.refundRequest.findMany({ where: { id: { in: requestIds } }, select: { id: true, status: true } });
  const tasks = taskIds.length === 0 ? [] : await db.manualRefundTask.findMany({ where: { id: { in: taskIds } }, select: { id: true, status: true } });
  const answers = new Map<string, HeldRefundAnswer["answer"]>([
    ...requests.map(({ id, status }) => [id, REQUEST_ANSWER[status]] as const),
    ...tasks.map(({ id, status }) => [id, TASK_ANSWER[status]] as const),
  ]);
  const byNote = new Map<string, HeldRefundAnswer>();
  for (const { refundRequestId, manualRefundTaskId, notes, secondRefundCountedAt } of asked) {
    const answer = secondRefundCountedAt ? "second" : (answers.get(refundRequestId ?? manualRefundTaskId ?? "") ?? "waiting");
    for (const { creditNoteId, cents, countedCents: counted = 0 } of notes) {
      const known = byNote.get(creditNoteId);
      const countedCents = (known?.countedCents ?? 0) + counted;
      byNote.set(creditNoteId, !known || ANSWER_ORDER[answer] >= ANSWER_ORDER[known.answer] ? { answer, cents, countedCents } : { ...known, countedCents });
    }
  }
  return byNote;
}

/**
 * What is still promised by the other questions about these notes that nobody would owe if one of them is a second
 * refund: of an open task, all but its own `owedIfSecondCents`; of a waiting request, all of it (`withRequests`, for a
 * caller that nets the request apart from the notes). Never more than the notes in common. A refund sized or counted as
 * if the note were a second one adds this back, so it does not depend on which question is answered first.
 */
export async function notOwedIfSecondCents(
  db: HeldRefundAnswerDb,
  bookingId: string,
  { notes, exceptMarkerId, withRequests = false }: { notes: ReadonlyArray<{ creditNoteId: string }>; exceptMarkerId?: string; withRequests?: boolean },
): Promise<number> {
  if (notes.length === 0) return 0;
  const about = new Set(notes.map(({ creditNoteId }) => creditNoteId));
  const markers = await db.bookingEvent.findMany({
    where: { bookingId, type: BookingEventType.CANCELLED, ...(exceptMarkerId ? { id: { not: exceptMarkerId } } : {}), snapshot: { path: ["kind"], equals: BANK_REFUND_HELD_EVENT_KIND } },
    select: { snapshot: true },
  });
  const asked = markers.flatMap(({ snapshot }) => {
    const other = asBankRefundHeldSnapshot(snapshot);
    const sharedCents = other?.notes.reduce((sum, note) => (about.has(note.creditNoteId) ? sum + note.cents : sum), 0) ?? 0;
    return other && sharedCents > 0 ? [{ ...other, sharedCents }] : [];
  });
  const ofTasks = new Map(asked.flatMap((one) => (one.manualRefundTaskId ? [[one.manualRefundTaskId, one] as const] : [])));
  const ofRequests = new Map(asked.flatMap((one) => (withRequests && one.refundRequestId ? [[one.refundRequestId, one] as const] : [])));
  const tasks = ofTasks.size === 0 ? [] : await db.manualRefundTask.findMany({ where: { id: { in: [...ofTasks.keys()] }, status: "OPEN" }, select: { id: true, amountCents: true, raisedAmountCents: true } });
  const requests = ofRequests.size === 0 ? [] : await db.refundRequest.findMany({ where: { id: { in: [...ofRequests.keys()] }, status: "PENDING" }, select: { id: true, requestedAmountCents: true } });
  const taskCents = tasks.reduce((sum, { id, amountCents, raisedAmountCents }) => {
    const { sharedCents, owedIfSecondCents } = ofTasks.get(id)!;
    const owedCents = amountCents ?? 0;
    // Measured from what it was raised for, as a lost dispute may have lowered it since.
    return sum + Math.min(owedCents, sharedCents, Math.max(0, (raisedAmountCents ?? owedCents) - (owedIfSecondCents ?? 0)));
  }, 0);
  return requests.reduce((sum, { id, requestedAmountCents }) => sum + Math.min(requestedAmountCents ?? 0, ofRequests.get(id)!.sharedCents), taskCents);
}

/** The booking's held request still waiting for an answer: at most one, as a second is added to it. */
export async function readWaitingHeldRequest(db: Pick<Prisma.TransactionClient, "refundRequest">, bookingId: string): Promise<{ requestId: string; cents: number } | null> {
  const request = await db.refundRequest.findFirst({
    where: { bookingId, status: "PENDING", id: exactPrefix(heldRefundRequestIdPrefixOf(bookingId)) },
    select: { id: true, requestedAmountCents: true },
  });
  return request && { requestId: request.id, cents: request.requestedAmountCents ?? 0 };
}

/** What a held request still waiting promises on a payment, for a cap on another refund; `exceptId` is the one being answered. */
export async function waitingHeldRefundCents(db: Pick<Prisma.TransactionClient, "refundRequest">, paymentId: string, exceptId?: string): Promise<number> {
  const waiting = await db.refundRequest.aggregate({
    where: { booking: { payment: { id: paymentId } }, status: "PENDING", id: { ...exactPrefix(HELD_REFUND_REQUEST_ID_PREFIX), ...(exceptId ? { not: exceptId } : {}) } },
    _sum: { requestedAmountCents: true },
  });
  return waiting._sum.requestedAmountCents ?? 0;
}

/**
 * Where the booking's latest held refund stands, for its story on the booking page and the payment link: waiting, already
 * refunded, approved with nothing left to pay, or still owed and then what became of its refund task (paid, declined by the member, or closed).
 */
export async function readHeldRefundState(
  db: Pick<Prisma.TransactionClient, "refundRequest" | "manualRefundTask">,
  bookingId: string,
): Promise<CardShortfallTaskStatuses["heldRefund"]> {
  const request = await db.refundRequest.findFirst({
    where: { bookingId, id: exactPrefix(heldRefundRequestIdPrefixOf(bookingId)) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, status: true, approvedAmountCents: true },
  });
  if (!request) return undefined;
  if (request.status !== "APPROVED") return request.status === "PENDING" ? "waiting" : "already_refunded";
  // Approved at $0: no task was raised, and none will be.
  if (request.approvedAmountCents === 0) return "nothing_left";
  const task = await db.manualRefundTask.findUnique({
    where: { occurrenceKey: refundRequestHandBackOccurrenceKey(request.id) },
    select: { status: true, dismissalOutcome: true },
  });
  if (task?.status === "COMPLETED") return "paid";
  if (task?.status === "DISMISSED") return isDeclinedHandBackTask(task) ? "declined" : "closed";
  return "still_owed";
}
