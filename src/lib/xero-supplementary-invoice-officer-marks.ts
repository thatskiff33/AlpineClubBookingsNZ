import type { Prisma, XeroSyncOperation } from "@prisma/client";

import { keptInvoiceBillsChangeCapture } from "@/lib/additional-capture-receipt-link";
import { editReviewChargeShareTaskSelect, editReviewChargeShareTaskWhere } from "@/lib/edit-financial-review-charge-shape";
import { parseEditFinancialReviewContext } from "@/lib/edit-financial-review-context";
import {
  isActiveAttempt,
  markedMadeByHand,
  markedNonReplayable,
  reachedXero,
  readSupplementaryInvoiceAttempts,
  sameChanges,
  sharesKey,
  unansweredSend,
  type SupplementaryInvoiceAttempts,
} from "@/lib/xero-supplementary-invoice-attempts";
import type { XeroSupplementaryInvoiceAnchorModel } from "@/lib/xero-supplementary-invoice-key";

/**
 * ALP-1225 (`INV-PAY-183`): MONEY AN OFFICER MARKED IS THE OFFICER'S, NOT THE APP'S.
 *
 * Xero refused a change's $90.00 invoice, an officer raised it by hand and marked
 * the failed operation, and a $30.00 share settled next. The app billed the
 * change's full $120.00, so the member was asked for $210.00. Every step that
 * queues a change's full total, or raises a queued request to it, asks here
 * first, holding the change's own key, which is the key a mark is written under.
 * An officer's Retry asks here too (ALP-1258), among its own rules
 * (`planSupplementaryInvoiceRetry`) and again just before it sends (`askBeforeSend`).
 *
 * No `server-only`: the booking-vs-Xero repair's command line reaches the enqueue.
 */

/** Every attempt at one Xero request: a retry's row beside the row it replays, one amount between them. */
const requestsOf = (attempts: SupplementaryInvoiceAttempts) =>
  attempts.rows.reduce<XeroSyncOperation[][]>((requests, row) => {
    const request = requests.find((rows) => sharesKey(rows[0]!, row));
    if (request) request.push(row);
    else requests.push([row]);
    return requests;
  }, []);

/** An officer's mark on a request, either way. */
const markOn = (request: XeroSyncOperation[]) => markedMadeByHand(request, undefined, new Date(0)) ?? markedNonReplayable(request[0]!, request);

/** The attempt an officer marked, either way, of a request with no invoice standing in Xero. Where one stands, the app billed it. */
function officerMarkedAttempt(attempts: SupplementaryInvoiceAttempts): XeroSyncOperation | undefined {
  for (const request of requestsOf(attempts)) {
    if (request.some(attempts.standsInXero)) continue;
    const marked = markOn(request);
    if (marked) return marked;
  }
  return undefined;
}

/**
 * What these attempts bill between them, each request once: an invoice standing
 * in Xero, an officer's marked one, and a share's own invoice still on its way.
 * Null where that cannot be said for certain: an amount not known, a request for
 * other changes as well, a send Xero never answered, an invoice voided since or
 * not the app's, a refused request nobody marked, or a change's own invoice still
 * on its way, whose amount may still be raised.
 */
function accountedCentsOf(attempts: SupplementaryInvoiceAttempts, anchor: { localModel: XeroSupplementaryInvoiceAnchorModel; changeId: string | null }): number | null {
  if (attempts.links.some((link) => !attempts.rows.some((row) => row.localId === link.localId && row.xeroObjectId === link.xeroObjectId && attempts.standsInXero(row)))) return null;
  let total = 0;
  for (const request of requestsOf(attempts)) {
    if (request.some((row) => unansweredSend(row, attempts.rows) !== "none")) return null;
    if (anchor.changeId !== null && request.some((row) => !sameChanges(attempts.billedChangeIds(row), [anchor.changeId!]))) return null;
    const standing = request.some(attempts.standsInXero);
    if (!standing && request.some(reachedXero)) return null;
    const active = request.some(isActiveAttempt);
    if (active && anchor.localModel !== "ManualRefundTask") return null;
    if (!standing && !active && !markOn(request)) {
      if (request.some((row) => row.status === "FAILED")) return null;
      continue; // Withdrawn, waived or with nothing to bill: it bills nothing.
    }
    const [cents, ...others] = new Set(request.map(attempts.cents));
    if (cents === null || cents === undefined || others.length > 0) return null;
    total += cents;
  }
  return total;
}

/** The settled shares of `changeIds` that may have been billed on an invoice of their own, by review task. */
async function shareTaskIds(tx: Prisma.TransactionClient, changeIds: readonly string[]): Promise<string[]> {
  const tasks = await tx.manualRefundTask.findMany({
    where: { ...editReviewChargeShareTaskWhere, booking: { modifications: { some: { id: { in: [...changeIds] } } } } },
    select: editReviewChargeShareTaskSelect,
  });
  return tasks.filter((task) => changeIds.includes(parseEditFinancialReviewContext(task.reviewContext)?.bookingModificationId ?? "")).map((task) => task.id);
}

/** Every attempt to bill a settled share of `changeIds` on an invoice of its own; null where there is none. */
export async function readShareInvoiceAttempts(tx: Prisma.TransactionClient, changeIds: readonly string[]): Promise<SupplementaryInvoiceAttempts | null> {
  const taskIds = await shareTaskIds(tx, changeIds);
  return taskIds.length > 0 ? readSupplementaryInvoiceAttempts(tx, { localModel: "ManualRefundTask", changeIds: taskIds }) : null;
}

/** The booking change a share's own invoice belongs to: its key stands over the marks on that invoice too. */
export async function changeOfShareTask(tx: Prisma.TransactionClient, reviewTaskId: string): Promise<string | null> {
  const task = await tx.manualRefundTask.findUnique({ where: { id: reviewTaskId }, select: { reviewContext: true } });
  return parseEditFinancialReviewContext(task?.reviewContext)?.bookingModificationId ?? null;
}

/**
 * The keys a mark or a Retry of `operation` takes: the changes it bills and, for
 * one share's own invoice, that share's change too. What the change may still
 * bill, and whether it may be resolved, turns on the share's invoice as well.
 */
export async function keysOfAttempt(tx: Prisma.TransactionClient, operation: Pick<XeroSyncOperation, "localModel" | "localId">, billedChangeIds: readonly string[]): Promise<readonly string[]> {
  const changeId = operation.localModel === "ManualRefundTask" ? await changeOfShareTask(tx, operation.localId!) : null;
  return changeId ? [...billedChangeIds, changeId] : billedChangeIds;
}

export interface OfficerMarkedMoney {
  /** The attempt that carries the mark. */
  operationId: string;
  /** What the app has billed and officers have marked, together; null where that is not certain, so nothing may be billed beside it. */
  accountedCents: number | null;
}

/**
 * The money an officer marked on any attempt to bill `changeIds`, a share's own
 * second invoice included; null where nothing is marked. The caller holds their
 * keys. Asked of a booking, or of one share's own invoice, it says only whether
 * that anchor's attempts are marked: what may go beside those is a change's question.
 */
export async function readOfficerMarkedMoney(
  tx: Prisma.TransactionClient,
  { localModel, changeIds }: { localModel: XeroSupplementaryInvoiceAnchorModel; changeIds: readonly string[] },
  attempts?: SupplementaryInvoiceAttempts,
): Promise<OfficerMarkedMoney | null> {
  const own = attempts ?? (await readSupplementaryInvoiceAttempts(tx, { localModel, changeIds }));
  const shares = localModel === "BookingModification" ? await readShareInvoiceAttempts(tx, changeIds) : null;
  const marked = officerMarkedAttempt(own) ?? (shares ? officerMarkedAttempt(shares) : undefined);
  if (!marked) return null;

  const [changeId, ...otherChanges] = new Set(changeIds);
  if (localModel !== "BookingModification" || changeId === undefined || otherChanges.length > 0 || (await keptInvoiceBillsChangeCapture(tx, changeId))) return { operationId: marked.id, accountedCents: null };
  const billed = accountedCentsOf(own, { localModel, changeId });
  const billedAlone = shares ? accountedCentsOf(shares, { localModel: "ManualRefundTask", changeId: null }) : 0;
  return { operationId: marked.id, accountedCents: billed === null || billedAlone === null ? null : billed + billedAlone };
}
