/**
 * Raising a booking change's queued supplementary invoice in place, so a change
 * still has one invoice when its settled total grows. Kept apart from
 * `xero-supplementary-invoice-enqueue.ts`, the only caller of the restate, which
 * takes the per-anchor key first: nothing here takes a lock or imports the enqueue.
 *
 * No `server-only`: the booking-vs-Xero repair's command line reaches the enqueue.
 */
import type { Prisma } from "@prisma/client";
import { supplementaryInvoiceBilledCents } from "@/lib/xero-operation-outbox-payload";
import { sameStoredRequest } from "@/lib/xero-outbox-pending-request";
import { billedChangeIdsOfPayload, queuedRowMayHaveBeenSent, readSupplementaryInvoiceAttempts, sameChanges } from "@/lib/xero-supplementary-invoice-attempts";
import { buildXeroSupplementaryInvoiceKey, type XeroSupplementaryInvoiceAnchorModel } from "@/lib/xero-supplementary-invoice-key";
import { readOfficerMarkedMoney } from "@/lib/xero-supplementary-invoice-officer-marks";
import { RESTATABLE_SUPPLEMENTARY_INVOICE_STATUSES, restatableSupplementaryInvoiceOperationsWhere } from "@/lib/xero-supplementary-invoice-statuses";

export interface SupplementaryInvoiceRestate {
  bookingModificationId: string;
  /**
   * The anchor's model, because `localId` alone does not identify a row.
   *
   * Defaults to `BookingModification`, which is every edit-review caller and was
   * the hard-coded value. It is a parameter because
   * `enqueueXeroSupplementaryInvoiceOperation` also anchors on the BOOKING when
   * no modification id is supplied: passing that booking id under a hard-coded
   * `BookingModification` matched nothing by construction, so the enqueue's own
   * docblock claim that a queued operation asking for LESS is raised was false
   * on exactly that branch - quietly, because "nothing matched" and "nothing
   * needed raising" return the same zeroes.
   *
   * `ManualRefundTask` is #3193's second ask. A raise there is only ever a
   * no-op: a settled share is a terminal, fixed figure, so a repeat arrives with
   * the amount already queued and is counted as `alreadyCovering`. It is passed
   * through rather than special-cased because the enqueue's decision is one
   * decision for all three anchors, and a carve-out would be a second answer to
   * the same question.
   */
  localModel?: XeroSupplementaryInvoiceAnchorModel;
  priceDiffCents: number;
  changeFeeCents: number;
  /** ALP-1125: the changes the amount is for. A row that bills others too is never raised, nor read as covering it. */
  billedChangeIds?: readonly string[];
}

/**
 * #3170 (epic #2797): raise what an already-queued supplementary invoice will
 * bill, in place, instead of queueing a second one for the same booking edit.
 *
 * ONE EDIT, ONE ASK. A booking edit whose money could not be valued can raise TWO
 * review tasks, and an officer may settle both as money owed to the club. The
 * owner's 30 Aug 2026 decision on #3170 is that both contribute to a single
 * request for the total, so the Xero leg has to move with it: the supplementary
 * invoice must bill $230, not $200 and then $30.
 *
 * QUEUEING THE SECOND ONE DOES NOT WORK, which is why this exists rather than a
 * second `enqueueXeroSupplementaryInvoiceOperation` call.
 * `enqueueXeroSupplementaryInvoiceOperation` refuses an anchor that already has
 * an active `SUPPLEMENTARY_INVOICE` link and returns a message rather than an
 * error, so the second share would be dropped in silence; and where it did NOT
 * refuse, the club would send two invoices for one edit while the member's card
 * is asked for one combined figure.
 *
 * ONLY OPERATIONS THAT HAVE NOT RUN. PENDING and WAITING_PAYMENT are the two
 * states in which nothing has reached Xero yet, so restating the amount changes
 * what will be billed rather than contradicting what was. An operation in any
 * other state - RUNNING, SUCCEEDED, FAILED - is left alone, and the caller's
 * pre-claim refusal (`REVIEW_CHARGE_REQUEST_CLOSED_MESSAGE`) is what stops a
 * share reaching an ask that has already gone out.
 *
 * THE STATUS FILTER IS ON THE READ **AND** ON THE WRITE (#3170 fix round, F3).
 * It was on the read alone, which is a check-then-act: an operation that left
 * PENDING between the two statements was rewritten anyway, contradicting the
 * paragraph above. The write is now an `updateMany` carrying the same status
 * predicate, so a row that has moved on matches nothing and is counted as not
 * restated.
 *
 * THE STATUS GUARD ONLY MEANS ANYTHING BECAUSE THE WORKER RE-READS AFTER ITS
 * CLAIM (#3170 fix round, F1). The guard alone was not enough and the gap was
 * not the one previously documented here. `processQueuedXeroOutboxOperations`
 * loaded each operation's `requestPayload` in its SCAN and claimed the row only
 * when the loop reached it - one Xero round trip per row later. In that window
 * the row is still PENDING, so a restate MATCHES and WRITES and honestly reports
 * `restated: 1`, while the send that follows uses the scanned figure. Its caller
 * then returns early believing the combined total is billed. On the
 * internet-banking route, where the supplementary invoice IS the ask, that
 * invoiced $200 of a $230 edit and left the $30 recorded nowhere. The worker now
 * re-reads the payload after the claim commits, so a restate either lands and is
 * sent, or matches nothing and reports `restated: 0`. There is no third outcome.
 *
 * WHAT IS STILL NOT GUARANTEED, STATED RATHER THAN IMPLIED: that a restate can
 * always land at all. Once the worker has claimed the row it is RUNNING, and
 * once the invoice exists the anchor carries an active `SUPPLEMENTARY_INVOICE`
 * link; a share settled after either point meets an ask that has left the
 * building. This function reports `restated: 0` and `alreadyCovering: 0`, the
 * caller falls through to the ordinary enqueue, and the enqueue refuses to queue
 * a second invoice behind the first. That refusal is correct - two invoices for
 * one edit is the failure this whole round exists to remove - but it is not
 * free: the invoice bills the earlier figure, and the club has to collect the
 * difference by hand. The settlement path therefore reads the enqueue's own
 * verdict and writes an audit row when the ask is short
 * (`recordUncollectedEditReviewChargeShare`, leg `xero-invoice`), which is the
 * only reason this residual is a recoverable shortfall rather than lost money.
 *
 * IT NEVER LOWERS AN ASK. The combined total is derived from settled shares and
 * a settled share is terminal, so the figure only ever grows and a SMALLER one is
 * always the older answer. Two settlements racing can compute their totals in
 * either order, so without this comparison the stale run's restate could land
 * last and take a queued $230 invoice back down to $200 - and its caller would
 * then return early, having "restated", so nothing re-queued the difference. An
 * operation already asking for at least this much is counted in
 * `alreadyCovering` instead: nothing is written, and the caller still knows not
 * to queue a second invoice behind it.
 *
 * NOR ONE THAT MAY HAVE BEEN SENT (ALP-1154, `INV-PAY-183`): a raise would send
 * it again under a new key. It is left as it is, and counted in neither.
 *
 * NOR ONE BESIDE MONEY AN OFFICER MARKED (ALP-1225): the larger total holds the
 * part that is theirs. It is left and counted the same way.
 *
 * The correlation key moves with the amount, because it is built FROM the amount:
 * leaving it stale would let a later enqueue for the new total find no match and
 * queue a duplicate.
 *
 * Returns how many operations this raised and how many already asked for at least
 * this much. `restated + alreadyCovering === 0` means "nothing is queued for this
 * edit", which is the FIRST share's ordinary answer and tells the caller to
 * enqueue normally.
 */
export async function restateQueuedSupplementaryInvoiceAmount(store: Prisma.TransactionClient, {
  bookingModificationId,
  localModel = "BookingModification",
  priceDiffCents,
  changeFeeCents,
  billedChangeIds = [bookingModificationId],
}: SupplementaryInvoiceRestate): Promise<{ restated: number; alreadyCovering: number }> {
  // #3947: the one read, shared with the review charge's route chooser.
  const operations = await store.xeroSyncOperation.findMany({
    where: restatableSupplementaryInvoiceOperationsWhere({
      localModel,
      localId: bookingModificationId,
    }),
  });

  // The SAME shape the enqueue mints, prefix included: it derives the prefix
  // from the anchor's model, so restating a Booking-anchored operation under a
  // `booking-mod` prefix would leave the row describing an anchor it does not
  // have. #3193 collapsed the three copies of that shape into one mint rather
  // than adding a fourth anchor to each of them (`INV-SSOT`).
  const correlationKey = buildXeroSupplementaryInvoiceKey({
    localModel,
    localId: bookingModificationId,
    priceDiffCents,
    changeFeeCents,
  });

  const requestedNetCents = priceDiffCents + changeFeeCents;
  const attempts = operations.length > 0 ? await readSupplementaryInvoiceAttempts(store, { localModel, changeIds: billedChangeIds }) : null;
  let restated = 0;
  let alreadyCovering = 0;
  for (const operation of operations) {
    const payload = supplementaryInvoicePayload(operation.requestPayload);
    if (!payload || !sameChanges(billedChangeIdsOfPayload(bookingModificationId, payload), billedChangeIds)) continue;
    // What the queued invoice would BILL (`supplementaryInvoiceBilledCents`, the
    // one reading of it). Comparing the net rather than one component is what
    // makes "never lower" mean what it says on a queued row carrying a change
    // fee. An unreadable row bills nothing, so it is raised to this total.
    const queuedNetCents = supplementaryInvoiceBilledCents(operation.requestPayload) ?? 0;
    if (queuedNetCents >= requestedNetCents) {
      // Already asking for at least this much: an exact replay, or a stale,
      // smaller total arriving after a larger one. Neither may write.
      alreadyCovering += 1;
      continue;
    }
    if (!attempts || queuedRowMayHaveBeenSent(operation, attempts.rows)) continue;
    if (await readOfficerMarkedMoney(store, { localModel, changeIds: billedChangeIds }, attempts)) continue;
    // `updateMany` rather than `update`, carrying the same status predicate the
    // read used: an operation the outbox claimed between the two statements
    // matches nothing and is left exactly as the worker found it.
    const raised = await store.xeroSyncOperation.updateMany({
      where: {
        id: operation.id,
        status: { in: [...RESTATABLE_SUPPLEMENTARY_INVOICE_STATUSES] },
        // The whole request it read: not one a supersession moved since (#3403, C1), nor one claimed, sent and given back since (ALP-1154).
        requestPayload: sameStoredRequest(operation.requestPayload),
      },
      data: {
        requestPayload: {
          ...payload,
          priceDiffCents,
          changeFeeCents,
        } as Prisma.InputJsonValue,
        idempotencyKey: correlationKey,
        correlationKey,
      },
    });
    if (raised.count === 1) restated += 1;
  }

  return { restated, alreadyCovering };
}

/** The operation's payload as an object, or `null` if it is not one. */
export function supplementaryInvoicePayload(
  requestPayload: Prisma.JsonValue | null,
): Record<string, unknown> | null {
  return requestPayload &&
    typeof requestPayload === "object" &&
    !Array.isArray(requestPayload)
    ? (requestPayload as Record<string, unknown>)
    : null;
}
