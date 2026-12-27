import type { ManualRefundTaskKind, Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { handBackRaisedCents } from "@/lib/manual-refund-task-hand-back-journal";
import { isRefundRequestHandBackTask } from "@/lib/manual-refund-task-settlement-rules";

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
 * later cash (`later-cash-hand-back.ts`). Each cent of a request is recorded once
 * across the payment's tasks (`loweredMetadata`), so its reader only adds up.
 *
 * What it does not know is owed again, never hidden: a put-back before this key or
 * by an older server, the part of a request paid by card, and an entry pruned at
 * the end of its retention (kept as "critical", 7 years at least).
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

/** The cents of a lowered task that one refund request took. A list, not a map: audit redaction matches key names. */
type RequestTook = { requestTaskId: string; cents: number };

/** What one entry records, for the writer and the reader alike. An item of any other shape counts for nothing. */
function requestTookIn(metadata: unknown): RequestTook[] {
  const items = (metadata as { requestTook?: unknown } | null)?.requestTook;
  if (!Array.isArray(items)) return [];
  return (items as Array<Partial<RequestTook> | null>).flatMap((item) => {
    const { requestTaskId, cents } = item ?? {};
    return typeof requestTaskId === "string" && Number.isSafeInteger(cents) && cents! > 0 ? [{ requestTaskId, cents: cents! }] : [];
  });
}

/** Every put-back of these tasks, with what it recorded. A read of committed rows under the caller's locks. */
async function readRequestTook(tx: Prisma.TransactionClient, taskIds: readonly string[]): Promise<Array<RequestTook & { taskId: string | null }>> {
  if (taskIds.length === 0) return [];
  const entries = await tx.auditLog.findMany({
    where: { entityType: "ManualRefundTask", entityId: { in: [...taskIds] }, action: MANUAL_REFUND_TASK_REOPEN_ACTION },
    select: { entityId: true, metadata: true },
  });
  return entries.flatMap(({ entityId, metadata }) => requestTookIn(metadata).map((took) => ({ taskId: entityId, ...took })));
}

const sumCents = (rows: readonly RequestTook[]) => rows.reduce((sum, { cents }) => sum + cents, 0);

/**
 * What a put-back for less records beside its own amounts, or nothing for a task that went back whole. The lowered cents
 * are shared over the payment's refund requests approved since the task was closed, oldest first. One closed by now
 * holds no cash. From each, at most what no put-back of ANY of the payment's tasks has recorded for that same request:
 * two tasks lowered beside one request may not both count its cents. The caller holds `lock(1)`, as every writer of
 * these entries does.
 */
export async function loweredMetadata(
  tx: Prisma.TransactionClient,
  task: { paymentId: string | null; completedAt: Date | null },
  forLess: { dismissedCents: number; reopenedCents: number } | null,
): Promise<{ dismissedAmountCents: number; reopenedAmountCents: number; requestTook: RequestTook[] } | Record<string, never>> {
  if (!forLess) return {};
  const requestTook: RequestTook[] = [];
  const { paymentId, completedAt } = task;
  if (paymentId && completedAt) {
    const tasks = await tx.manualRefundTask.findMany({
      where: { paymentId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, kind: true, status: true, occurrenceKey: true, amountCents: true, raisedAmountCents: true, createdAt: true },
    });
    const requests = tasks.filter((row) => isRefundRequestHandBackTask(row) && row.status !== "DISMISSED" && row.createdAt >= completedAt);
    const recorded = requests.length > 0 ? await readRequestTook(tx, tasks.map((row) => row.id)) : [];
    let leftCents = forLess.dismissedCents - forLess.reopenedCents;
    for (const request of requests) {
      const unrecordedCents = handBackRaisedCents(request) - sumCents(recorded.filter((row) => row.requestTaskId === request.id));
      const cents = Math.min(leftCents, Math.max(0, unrecordedCents));
      if (cents > 0) requestTook.push({ requestTaskId: request.id, cents });
      leftCents -= cents;
    }
  }
  return { dismissedAmountCents: forLess.dismissedCents, reopenedAmountCents: forLess.reopenedCents, requestTook };
}

/** The cents refund requests took from each of these tasks, over all its put-backs. */
export async function readRequestTookCents(tx: Prisma.TransactionClient, taskIds: readonly string[]): Promise<ReadonlyMap<string, number>> {
  const recorded = await readRequestTook(tx, taskIds);
  return new Map(taskIds.map((id) => [id, sumCents(recorded.filter((row) => row.taskId === id))]));
}
