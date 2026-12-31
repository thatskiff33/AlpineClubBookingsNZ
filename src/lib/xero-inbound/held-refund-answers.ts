/**
 * WHAT THE OFFICERS WERE ASKED ABOUT AN UNCLEAR REFUND NOTE, AND WHAT THEY
 * ANSWERED (ALP-1230, `INV-PAY-195`), per note. The question is a durable
 * marker (`BANK_REFUND_HELD_EVENT_KIND`) naming the notes; the answer is the
 * state of what it raised, never copied, so the two cannot disagree:
 *
 * - a held refund request: approved is the same refund, declined a second one;
 * - a refund task that carried the check itself: paid is the same refund,
 *   dismissed a second one.
 *
 * Reads only.
 */
import { BookingEventType, type Prisma } from "@prisma/client";
import { heldRefundRequestIdPrefixOf } from "@/lib/held-refund-request";
import { asBankRefundHeldSnapshot, BANK_REFUND_HELD_EVENT_KIND } from "@/lib/manual-settlement-reversal-event";

type HeldRefundAnswerDb = Pick<Prisma.TransactionClient, "bookingEvent" | "refundRequest" | "manualRefundTask">;

export type HeldRefundAnswer = {
  answer: "waiting" | "same" | "second";
  /** The cents the question was about. */
  cents: number;
};

const REQUEST_ANSWER = { PENDING: "waiting", APPROVED: "same", REJECTED: "second" } as const;
const TASK_ANSWER = { OPEN: "waiting", COMPLETED: "same", DISMISSED: "second" } as const;

/** By Xero credit note id. A note asked about twice is answered by the later question. */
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
  return new Map(
    asked.flatMap(({ refundRequestId, manualRefundTaskId, notes }) => {
      const answer = answers.get(refundRequestId ?? manualRefundTaskId ?? "") ?? "waiting";
      return notes.map(({ creditNoteId, cents }) => [creditNoteId, { answer, cents }] as const);
    }),
  );
}

/** Where the booking's latest held refund request stands, for a page that holds none of its requests. */
export async function latestHeldRefundStatus(db: Pick<Prisma.TransactionClient, "refundRequest">, bookingId: string) {
  const request = await db.refundRequest.findFirst({
    where: { bookingId, id: { startsWith: heldRefundRequestIdPrefixOf(bookingId) } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { status: true },
  });
  return request?.status;
}
