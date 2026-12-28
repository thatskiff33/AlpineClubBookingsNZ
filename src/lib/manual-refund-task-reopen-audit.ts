import type { ManualRefundTaskKind, Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { isLaterTransfersTask } from "@/lib/late-cash-task-marks";
import { putsReceiptBack } from "@/lib/manual-refund-task-audit";
import { handBackRaisedCents, olderThan } from "@/lib/manual-refund-task-hand-back-journal";
import { isCancellationOwnHandBack } from "@/lib/manual-refund-task-hand-back-population";
import { isRefundRequestHandBackTask } from "@/lib/manual-refund-task-settlement-rules";
import { approvedAppeals, closedAt, isClosedAsNeverArrived, isDismissed, LATE_CASH_TASK_SELECT, type LateCashTaskRow, raisedCentsOf } from "@/lib/xero-inbound/late-cash-closed-tasks";

/** A reopen's entry, as every reader of one asks for it. */
export const MANUAL_REFUND_TASK_REOPEN_ACTION = "booking-payment.manual-refund-task.reopen";

/**
 * What putting a DISMISSED money task back on the queue records, and the one
 * place that entry is composed (`INV-SSOT`). Two doors reopen a task: an
 * officer (`manual-refund-task-reopen.ts`, #3498) and the inbound Xero sync
 * when a later PAID event reaches a part-payment review whose covered cash is
 * not known (`part-payment-review-cover.ts`, #3643, `INV-PAY-108`). Both write
 * this entry, so "who undid which dismissal, and why" reads the same way
 * whoever did it; the sync's has no acting member.
 *
 * WHO TOOK THE CENTS OF A TASK PUT BACK FOR LESS (ALP-1218, `INV-PAY-188`). A
 * put-back lowers a task to the cash still free on its payment. Where an approved
 * refund request took that cash, those cents are dealt with, even once the request
 * is closed. Where an invoice correction took it, nobody gave them back. The
 * entry says which: `requestTook`, the cents each request took, for the reading of
 * later cash (`later-cash-hand-back.ts`), which only adds them up. Each cent of a
 * request is recorded once across the payment's tasks, and never one the request
 * paid of another closed task, or took again after an earlier request that is
 * closed now: both count already (`shareLowered`).
 *
 * THE LIMIT (ALP-1218): a request's part stays dealt with even if the request is
 * closed without being paid. No later transfer's task raises it again: what is
 * still owed then goes through a further refund appeal.
 *
 * What the entries do not say is owed again: a put-back before this key or by an
 * older server, one of a task closed as never arrived, the part of a request paid
 * by card, a request approved, or last put back, before the task was last closed,
 * a second lowering of a task whose first one was named late, by another task's
 * put-back, and an entry pruned at the end of its retention (kept as "critical", 7
 * years at least).
 *
 * An older server ignores `requestTook`, so during a deploy or after a rollback it
 * can raise a named part again. The next transfer is then measured against that
 * task too, and may raise less than its own cents, so the total raised stays
 * right. One case is short for a while: that server raised the part on a payment
 * typed in Xero by mistake, and the task is then closed as never arrived. While the
 * mistake is still listed, the next transfer can be owed less by the named part.
 * Once it leaves the invoice, the next reading owes the rest.
 *
 * Not `server-only`, because the inbound sync also runs from scripts.
 */
export async function recordManualRefundTaskReopenAudit({
  task,
  subjectMemberId,
  actingMemberId,
  summary,
  details,
  extraMetadata = {},
  store,
}: {
  task: {
    id: string;
    bookingId: string;
    kind: ManualRefundTaskKind | null;
    amountCents: number | null;
    raisedAmountCents: number | null;
    completedByMemberId: string | null;
    completedAt: Date | null;
    note: string | null;
  };
  /** The booking OWNER, null when it is owned by an Organisation (#3369). */
  subjectMemberId: string | null;
  /** Null when the system reopened it, never an invented actor. */
  actingMemberId: string | null;
  summary: string;
  details: string;
  extraMetadata?: Record<string, string | number | null | RequestTook[]>;
  store: Prisma.TransactionClient;
}): Promise<void> {
  await createAuditLog(
    {
      action: MANUAL_REFUND_TASK_REOPEN_ACTION,
      ...(actingMemberId
        ? { memberId: actingMemberId, actorMemberId: actingMemberId }
        : {}),
      subjectMemberId,
      targetId: task.bookingId,
      entityType: "ManualRefundTask",
      entityId: task.id,
      category: "payment",
      // The same severity as the closure it undoes: it moves no money itself,
      // and it puts a money question back in front of the club.
      severity: "important",
      outcome: "success",
      summary,
      details,
      metadata: {
        taskId: task.id,
        bookingId: task.bookingId,
        kind: task.kind,
        amountCents: task.amountCents,
        raisedAmountCents: task.raisedAmountCents,
        // WHOSE decision was undone, and when they took it. Cleared from the
        // row by the reopen's claim, so this entry is the only place either
        // survives - which is the whole reason they are recorded here.
        dismissedByMemberId: task.completedByMemberId,
        dismissedAt: task.completedAt?.toISOString() ?? null,
        dismissalNote: task.note,
        ...extraMetadata,
      },
    },
    store,
  );
}

/** The cents of one lowered task that one refund request took. A list, not a map: audit redaction matches key names. */
type RequestTook = { taskId: string; requestTaskId: string; cents: number };

/** What one entry records, for the writer and the reader alike. An item of any other shape counts for nothing. */
function requestTookIn(metadata: unknown): RequestTook[] {
  const items = (metadata as { requestTook?: unknown } | null)?.requestTook;
  if (!Array.isArray(items)) return [];
  return (items as Array<Partial<RequestTook> | null>).flatMap((item) => {
    const { taskId, requestTaskId, cents } = item ?? {};
    return typeof taskId === "string" && typeof requestTaskId === "string" && Number.isSafeInteger(cents) && cents! > 0 ? [{ taskId, requestTaskId, cents: cents! }] : [];
  });
}

/** A close of a task that was put back for less: the requests that took its cents were approved between the two. */
type Lowering = { taskId: string; closedAt: Date; putBackAt: Date | null; cents: number };

/**
 * The lowering one entry records, or none: it went back whole, or the entry does not say from when. None either for a
 * task closed because its money never arrived: no request can have paid from money the club was not holding. An older
 * server's entry does not say so, but leaves the task's figure (`shareLowered`) until this release finishes that
 * put-back. Its money counts as held again then, and a later put-back may name it.
 */
function loweringIn({ entityId, createdAt, metadata }: ReopenEntry): Lowering[] {
  if (putsReceiptBack(metadata)) return [];
  const { dismissedAt, dismissedAmountCents, reopenedAmountCents } = (metadata ?? {}) as Record<string, unknown>;
  const closed = typeof dismissedAt === "string" ? new Date(dismissedAt) : null;
  const cents = Number(dismissedAmountCents) - Number(reopenedAmountCents);
  return entityId !== null && closed && !Number.isNaN(closed.getTime()) && cents > 0 ? [{ taskId: entityId, closedAt: closed, putBackAt: createdAt, cents }] : [];
}

type ReopenEntry = { entityId: string | null; createdAt: Date; metadata: Prisma.JsonValue };

/** Every put-back of these tasks. A read of committed rows under the caller's locks. */
async function readReopenEntries(tx: Prisma.TransactionClient, taskIds: readonly string[]): Promise<ReopenEntry[]> {
  if (taskIds.length === 0) return [];
  return tx.auditLog.findMany({
    where: { entityType: "ManualRefundTask", entityId: { in: [...taskIds] }, action: MANUAL_REFUND_TASK_REOPEN_ACTION },
    select: { entityId: true, createdAt: true, metadata: true },
  });
}

/** A request with the moment it took its cash as its date: its approval, or its latest put-back, which takes it afresh. */
function datedByItsCash(request: LateCashTaskRow, entries: readonly ReopenEntry[]): LateCashTaskRow {
  const createdAt = entries.filter((entry) => entry.entityId === request.id).reduce((latest, entry) => (entry.createdAt > latest ? entry.createdAt : latest), request.createdAt);
  return { ...request, createdAt };
}

const sumCents = (rows: readonly { cents: number }[]) => rows.reduce((sum, { cents }) => sum + cents, 0);

/**
 * Who took the lowered cents, over the payment's approved refund requests, by when each took its cash. One closed by now
 * holds none.
 *
 * A request first pays what was closed before it and still is: the payment's own tasks, whose cents count whole, and
 * what an entry names an earlier request for, whose close freed those cents to be asked for again. So only what it has
 * left can be a lowered task's. Cents recorded already pay nothing more. From the rest, `lowered` first, then what an
 * earlier put-back lowered and no entry has named yet: its request may have been paying the task that goes back now.
 * But not once a later transfer's task was raised since that put-back, or at its very moment: that task may owe
 * those cents again already, and naming them now would count them twice. In doubt they are owed again. No cent of a request or of a task is named twice.
 */
function shareLowered(lowered: Lowering, tasks: readonly LateCashTaskRow[], entries: readonly ReopenEntry[]): RequestTook[] {
  const own = tasks.filter((task) => isCancellationOwnHandBack(task) && !isClosedAsNeverArrived(task));
  const owedAgain = ({ putBackAt }: Lowering) => putBackAt !== null && tasks.some((task) => isLaterTransfersTask(task) && task.createdAt >= putBackAt);
  const lowerings = [lowered, ...entries.flatMap(loweringIn).filter((earlier) => !owedAgain(earlier) && own.some((task) => task.id === earlier.taskId && task.neverArrivedReceiptCents === null))];
  const recorded = entries.flatMap((entry) => requestTookIn(entry.metadata).map((took) => ({ ...took, putBackAt: entry.createdAt })));
  const recordedForCents = (request: LateCashTaskRow) => sumCents(recorded.filter((row) => row.requestTaskId === request.id && own.some((task) => task.id === row.taskId)));
  const closedRequests = tasks.filter((task) => isRefundRequestHandBackTask(task) && isDismissed(task));
  const named: RequestTook[] = [];
  let paidClosedCents = 0;
  const requests = approvedAppeals(tasks).map((request) => datedByItsCash(request, entries)).sort((a, b) => (olderThan(a, b) ? -1 : 1));
  for (const request of requests) {
    const closedBefore = (task: LateCashTaskRow) => closedAt(task).createdAt <= request.createdAt;
    const closedCents = raisedCentsOf(own.filter((task) => isDismissed(task) && closedBefore(task))) + closedRequests.filter(closedBefore).reduce((sum, closed) => sum + recordedForCents(closed), 0);
    const unrecordedCents = Math.max(0, handBackRaisedCents(request) - sumCents(recorded.filter((row) => row.requestTaskId === request.id)));
    const paysClosedCents = Math.min(unrecordedCents, Math.max(0, closedCents - paidClosedCents));
    paidClosedCents += paysClosedCents;
    let leftCents = unrecordedCents - paysClosedCents;
    for (const { taskId, closedAt: closed, putBackAt, cents } of lowerings) {
      if (request.createdAt < closed || (putBackAt !== null && request.createdAt > putBackAt)) continue;
      const namedCents = sumCents(recorded.filter((row) => row.taskId === taskId && row.putBackAt >= closed)) + sumCents(named.filter((row) => row.taskId === taskId));
      const tookCents = Math.min(leftCents, cents - namedCents);
      if (tookCents <= 0) continue;
      named.push({ taskId, requestTaskId: request.id, cents: tookCents });
      leftCents -= tookCents;
    }
  }
  return named;
}

/**
 * What a put-back for less records beside its own amounts, or nothing for a task that went back whole. The caller holds
 * `lock(1)`, as every writer of these entries does, and has put the task back already.
 */
export async function loweredMetadata(
  tx: Prisma.TransactionClient,
  task: { id: string; paymentId: string | null; completedAt: Date | null; neverArrivedReceiptCents: number | null },
  forLess: { dismissedCents: number; reopenedCents: number } | null,
): Promise<{ dismissedAmountCents: number; reopenedAmountCents: number; requestTook: RequestTook[] } | Record<string, never>> {
  if (!forLess) return {};
  const amounts = { dismissedAmountCents: forLess.dismissedCents, reopenedAmountCents: forLess.reopenedCents };
  const { paymentId, completedAt } = task;
  if (!paymentId || !completedAt || task.neverArrivedReceiptCents != null) return { ...amounts, requestTook: [] };
  const tasks = await tx.manualRefundTask.findMany({ where: { paymentId }, select: LATE_CASH_TASK_SELECT });
  if (approvedAppeals(tasks).length === 0) return { ...amounts, requestTook: [] };
  const lowered = { taskId: task.id, closedAt: completedAt, putBackAt: null, cents: forLess.dismissedCents - forLess.reopenedCents };
  return { ...amounts, requestTook: shareLowered(lowered, tasks, await readReopenEntries(tx, tasks.map((row) => row.id))) };
}

/** The cents refund requests took from each of these tasks, by all their put-backs. */
export async function readRequestTookCents(tx: Prisma.TransactionClient, taskIds: readonly string[]): Promise<ReadonlyMap<string, number>> {
  const recorded = (await readReopenEntries(tx, taskIds)).flatMap(({ metadata }) => requestTookIn(metadata));
  return new Map(taskIds.map((id) => [id, sumCents(recorded.filter((row) => row.taskId === id))]));
}
