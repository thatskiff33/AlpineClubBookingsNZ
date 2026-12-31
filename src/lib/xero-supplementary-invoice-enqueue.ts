/**
 * Queueing a booking change's supplementary invoice, and the per-anchor
 * advisory key that makes "one supplementary invoice per anchor" true (#3170,
 * #3641). Moved out of `xero-operation-outbox.ts` unchanged (#4930): the
 * primary-invoice gap check and the change-capture receipt both queue through
 * here, and the outbox worker's booking-invoice handler reaches both, so while
 * this lived in the outbox the worker and its own handlers imported each other
 * in a loop (INV-SSOT-008). The outbox imports this module; nothing here imports
 * the outbox. The lock is the same statement on the same key, taken by the same
 * callers on the same transaction client (docs/CONCURRENCY_AND_LOCKING.md,
 * "Xero supplementary invoice per anchor").
 */
import { resolveOrganiserBilling } from "@/lib/organiser-billing";
import { organiserExtraWaivedBeforeRaised } from "@/lib/organiser-extra-state";
import { Prisma } from "@prisma/client";
import { getClubFormat } from "@/lib/club-format-settings";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { buildXeroSupplementaryInvoiceKey, type XeroSupplementaryInvoiceAnchorModel } from "@/lib/xero-supplementary-invoice-key";
import { asRecord } from "@/lib/xero-json";
import { closeShortfallTasksForInvoice, findPrimaryInvoiceReviewTasks, resolvedByAPerson, SHORTFALL_BILLABLE_BOOKING } from "@/lib/xero-primary-invoice-review-task";
import { startXeroSyncOperation } from "@/lib/xero-sync";
import { returnReceiptsWaitingForGapInvoice } from "@/lib/additional-capture-receipt-requeue";
import { isPrimaryInvoiceGapPayload, primaryInvoiceGapPayload } from "@/lib/additional-capture-receipt-payload";
import { anchorCaptureHasReceipt, bookingHasUnattributedCaptures, keptInvoiceBillsChangeCapture } from "@/lib/additional-capture-receipt-link";
import { XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { isActiveAttempt, queuedRowMayHaveBeenSent, queuedRowMayStillGo, readSupplementaryInvoiceAttempts, sameChanges, unansweredSend } from "@/lib/xero-supplementary-invoice-attempts";
import { readOfficerMarkedMoney } from "@/lib/xero-supplementary-invoice-officer-marks";
import { NOT_QUEUED_MAY_BE_IN_XERO_REASON, NOT_QUEUED_MAY_STILL_GO_REASON, OFFICER_MARKED_REASON } from "@/lib/xero-supplementary-invoice-refusals";
import { restateQueuedSupplementaryInvoiceAmount, type SupplementaryInvoiceRestate } from "@/lib/xero-supplementary-invoice-restate";
import type { XeroSupplementaryInvoiceEnqueueOutcome } from "@/lib/xero-supplementary-invoice-statuses";

/**
 * Single-flights the link-check -> queued-check -> raise-or-create transaction
 * (#3170). All callers, composed lock orders and the transaction client's P2002
 * constraint are documented in docs/CONCURRENCY_AND_LOCKING.md under
 * "Xero supplementary invoice per anchor". Keep that inventory authoritative:
 * some callers enqueue inside an existing transaction, after its other locks.
 */
const XERO_SUPPLEMENTARY_INVOICE_LOCK_NAMESPACE = "xero-supplementary-invoice";

/**
 * TAKE THE PER-ANCHOR SUPPLEMENTARY-INVOICE LOCK, the one spelling of it
 * (#3641 review round). The anchor is the operation's `localId`: the
 * BookingModification id, or the review task id for a second ask. The enqueue
 * below and the late-capture re-queue
 * (`xero-supplementary-invoice-late-capture.ts`) both call this, so they cannot
 * drift onto two different keys and stop contending without anyone noticing.
 */
export async function lockSupplementaryInvoiceAnchor(
  tx: Prisma.TransactionClient,
  anchorId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${XERO_SUPPLEMENTARY_INVOICE_LOCK_NAMESPACE}), hashtext(${anchorId}))`;
}

/**
 * Whether an invoice might record a card payment no booking change can be read
 * from: one that records a payment, names no capture, and is not a gap invoice,
 * which decides its own cash. It decides whether the booking's key comes first.
 */
export const mayRecordUnnamedCapture = (invoice: { recordPayment: boolean; paymentIntentId: string | null | undefined; isPrimaryInvoiceGap: boolean }) =>
  invoice.recordPayment && !invoice.isPrimaryInvoiceGap && !invoice.paymentIntentId;

/**
 * TAKE EVERY KEY ONE SUPPLEMENTARY INVOICE NEEDS, in the one order (ALP-1125):
 * the booking's where its payment might be a capture no change can be read from,
 * then each change it bills, sorted. The enqueue, an officer's retry of the
 * invoice and the send gate all come through here, so no two of them can take
 * the keys in different orders.
 *
 * #3953 round 7: such a capture's receipt decides under the BOOKING's key.
 * Round 9: only for an invoice that names no capture, the one kind that might
 * record it.
 */
export async function lockSupplementaryInvoiceAnchors(
  tx: Prisma.TransactionClient,
  invoice: { bookingId: string; billedChangeIds: readonly string[]; mayRecordUnnamedCapture: boolean },
): Promise<void> {
  if (invoice.mayRecordUnnamedCapture && !invoice.billedChangeIds.includes(invoice.bookingId) && (await bookingHasUnattributedCaptures(tx, invoice.bookingId))) {
    await lockSupplementaryInvoiceAnchor(tx, invoice.bookingId);
  }
  for (const anchorId of [...new Set(invoice.billedChangeIds)].sort()) await lockSupplementaryInvoiceAnchor(tx, anchorId);
}

/**
 * THE SECOND ASK (#3193, epic #2797): raise a settled review share's OWN small
 * supplementary invoice, because the booking change's invoice had already left
 * the queue and could not be raised to include it.
 *
 * The owner decided on 31 Aug 2026 that the difference is billed through the
 * system rather than chased by hand. That NARROWS #3170's "one booking edit, one
 * ask" rather than overturning it: while the invoice is still in the queue a
 * second settlement RAISES it and the member is asked once, which remains the
 * ordinary case. Only once the invoice has been claimed for sending or sent -
 * the window where the alternative was billing the member too little - does the
 * difference become its own ask.
 *
 * WHY IT CANNOT DOUBLE-BILL, which is the whole design and not a caveat:
 *
 *   * IT BILLS THE SHARE, NEVER THE TOTAL. This function is reached only when
 *     `enqueueXeroSupplementaryInvoiceOperation` answered `short-sent`: an
 *     invoice EXISTS and its amount is fixed forever, and a restate found
 *     nothing restatable or already covering - so this share is provably NOT in it.
 *     Or it answered `officer-marked` (ALP-1225): the change's invoice is the
 *     officer's. Then this function itself asks, under the change's key, that what
 *     was billed and marked before comes to exactly the settled total less this
 *     share (`readOfficerMarkedMoney`), and queues nothing where it does not: the
 *     share is then recorded for an officer. Every settled share is therefore
 *     billed by the app at most once: by the change's invoice if it was in it, by
 *     its own invoice if it was not. The shares sum
 *     to the derived total by construction, with no figure read back off a sent
 *     invoice and no difference computed from anything the club would have to
 *     guess.
 *   * IT ANCHORS ON THE TASK, NOT THE CHANGE. The outbox row and the resulting
 *     `XeroObjectLink` sit on `ManualRefundTask/<taskId>`, so the link-check and
 *     the queued-check below fence THIS SHARE'S ask - one per share, whatever
 *     order shares settle in and however many there are. Two shares racing after
 *     the invoice went out are two different keys doing two independent, correct
 *     things; they cannot both bill the same difference, because neither of them
 *     bills a difference at all.
 *   * IT IS INVISIBLE TO THE ORDINARY PATH, and that is load-bearing rather than
 *     tidy. A pending second ask found by the change's own restate would be
 *     RAISED to the combined total - $30 becoming $230 on top of a $200 invoice
 *     already sent. It cannot be found there, because every one of those reads is
 *     scoped to `BookingModification/<modificationId>`.
 *
 * Safe to run twice, which a settlement's fire-and-forget dispatch needs: a
 * second call for the same task finds its own queued operation or its own active
 * link and queues nothing.
 *
 * A NAMED PATH, not a relaxation of the refusal. It reaches the same locked
 * decision the ordinary enqueue makes - one transaction, one advisory key, one
 * link-check -> queued-check -> write - with a different anchor, so there is
 * still exactly one place that answers "does this ask already have an invoice
 * going out?".
 */
export async function enqueueXeroSecondSupplementaryInvoiceOperation(
  params: {
    bookingId: string;
    bookingModificationId: string;
    /** The review task whose settled share this invoice bills. The anchor. */
    reviewTaskId: string;
    /** That share, and only that share. Never the edit's combined total. */
    shareCents: number;
    /**
     * ALP-1225: the change's settled total, this share included, to compare with
     * what was billed and marked before it. Null where this share must not be
     * billed beside an officer's mark at all: a card request already asks for it.
     */
    settledTotalCents: number | null;
  },
  options?: { createdByMemberId?: string }
) {
  return enqueueSupplementaryInvoiceForAnchor(
    {
      bookingId: params.bookingId,
      priceDiffCents: params.shareCents,
      changeFeeCents: 0,
      bookingModificationId: params.bookingModificationId,
    },
    {
      createdByMemberId: options?.createdByMemberId,
      /**
       * UNPAID AND SENT NOW, on both routes, and the card route is the one worth
       * arguing. `short-sent` on the card route requires the change's invoice to
       * have left WAITING_PAYMENT, which only the additional payment confirming
       * can do - so the card has already been taken at the EARLIER figure and
       * this share is genuinely unbilled. Recording a payment against it would
       * invent money nobody sent, and waiting for a payment would wait for a
       * confirmation that has already happened.
       */
      recordPayment: false,
      waitForConfirmedAdditionalPayment: false,
      paymentIntentId: null,
      shortfallReviewTaskId: params.reviewTaskId,
      settledTotalCents: params.settledTotalCents,
    }
  );
}

interface XeroSupplementaryInvoiceEnqueueParams {
  bookingId: string;
  priceDiffCents: number;
  changeFeeCents: number;
  bookingModificationId?: string;
}

interface XeroSupplementaryInvoiceEnqueueOptions {
  createdByMemberId?: string;
  paymentIntentId?: string | null;
  waitForConfirmedAdditionalPayment?: boolean;
  recordPayment?: boolean;
  /**
   * #3953 (`INV-PAY-139`): a #3980 gap invoice, and the captures its own payment takes (none when unpaid).
   * #4324 (4384-R2): `billedChangeIds`, every racing edit its combined amount bills (its anchors); stored on the row (ALP-1070).
   */
  primaryInvoiceGap?: {
    coveredCaptures: ReadonlyArray<{ paymentIntentId: string; cents: number }>;
    billedChangeIds?: readonly string[];
    /** ALP-1257: the primary invoice that fell short. Its treasurer's task is closed for this invoice, or, resolved by a person, stops it. */
    shortfallOfInvoiceId: string;
  };
}

/**
 * QUEUE THE BOOKING CHANGE'S OWN SUPPLEMENTARY INVOICE.
 *
 * The public entry point, and it cannot be asked for a task-anchored invoice
 * (#3193 fix round, `INV-SSOT`). The anchor flag used to be an option on THIS
 * signature, with a docblock asserting that only the second-ask wrapper set it -
 * true of the code as written, and policed by nothing: any caller could have
 * passed a review task id together with the edit's COMBINED total and got a
 * second invoice for the whole amount on top of one already sent. It is now a
 * parameter of the module-private implementation below, which the wrapper is the
 * only thing that can reach, so the misuse is unrepresentable rather than
 * discouraged - but only because the options are forwarded FIELD BY FIELD
 * below, which is the half that actually closes it.
 */
export async function enqueueXeroSupplementaryInvoiceOperation(
  params: XeroSupplementaryInvoiceEnqueueParams,
  options?: XeroSupplementaryInvoiceEnqueueOptions
) {
  /**
   * NOT `options` (#3193 fix round, second pass). Narrowing the parameter to a
   * type without `shortfallReviewTaskId` does NOT stop a value reaching the
   * implementation: TypeScript's excess-property check fires only on a FRESH
   * OBJECT LITERAL at the call site. A caller that assembles its options into a
   * variable first - the ordinary shape as soon as one field is conditional -
   * or spreads one, passes the check with the flag still on the object, and
   * forwarding the object wholesale then hands it straight to the private
   * implementation, which reads the key. Verified against this project's own
   * `tsc --strict`: both a pre-built variable and a spread compile clean.
   *
   * The cost of that is the whole reason the flag is fenced. A caller reaching
   * it with an edit's COMBINED total gets a task-anchored invoice for the whole
   * amount - invisible to every change-scoped read by design - on top of the one
   * already sent: $560 billed for a $280 edit. Listing the four legitimate
   * options is what makes the misuse unrepresentable rather than merely typed
   * against.
   *
   * Each is passed as `undefined` when absent, which every read below treats
   * identically to omitting it (`?? default`).
   */
  return enqueueSupplementaryInvoiceForAnchor(params, {
    createdByMemberId: options?.createdByMemberId,
    paymentIntentId: options?.paymentIntentId,
    waitForConfirmedAdditionalPayment: options?.waitForConfirmedAdditionalPayment,
    recordPayment: options?.recordPayment,
    primaryInvoiceGap: options?.primaryInvoiceGap,
  });
}

/**
 * #3947 (owner decision 22 Oct 2026): a review charge's `invoice` route queues the
 * edit's invoice for its combined total, unpaid (it IS the ask), inside the
 * completion's transaction - so the next share, behind it on `lock(1)`, sees it.
 * The same anchor-locked decision as every caller; the kick is after the commit.
 */
export async function enqueueEditReviewChargeInvoiceInTransaction(
  params: { bookingId: string; bookingModificationId: string; totalCents: number; createdByMemberId: string },
  store: Prisma.TransactionClient,
) {
  return enqueueSupplementaryInvoiceForAnchor(
    { bookingId: params.bookingId, bookingModificationId: params.bookingModificationId, priceDiffCents: params.totalCents, changeFeeCents: 0 },
    { createdByMemberId: params.createdByMemberId, paymentIntentId: null, waitForConfirmedAdditionalPayment: false, recordPayment: false },
    store,
  );
}

/**
 * The one implementation behind both entry points, so there is still exactly one
 * place that answers "does this ask already have an invoice going out?".
 *
 * Module-private: the only way to reach its `shortfallReviewTaskId` is
 * `enqueueXeroSecondSupplementaryInvoiceOperation`, which supplies the share and
 * the anchor together.
 */
async function enqueueSupplementaryInvoiceForAnchor(
  params: XeroSupplementaryInvoiceEnqueueParams,
  options?: XeroSupplementaryInvoiceEnqueueOptions & {
    /**
     * #3193: anchor this invoice on a review task instead of the booking change,
     * because it bills that task's settled share alone. Reachable only through
     * `enqueueXeroSecondSupplementaryInvoiceOperation` above, which is where the
     * reasoning lives.
     */
    shortfallReviewTaskId?: string;
    /** ALP-1225: read only with it, and documented there. */
    settledTotalCents?: number | null;
  },
  /** #3947: the caller's transaction (`enqueueEditReviewChargeInvoiceInTransaction`); absent, its own. */
  store?: Prisma.TransactionClient,
) {
  const {
    bookingId,
    priceDiffCents,
    changeFeeCents,
    bookingModificationId,
  } = params;

  // Net-based guard (#1356): the components are signed, and a supplementary
  // invoice exists only to bill a positive net. A mixed-sign edit whose net is
  // not positive settles via the credit-note paths; queueing it here would
  // gross-bill the fee while dropping the larger reduction.
  if (priceDiffCents + changeFeeCents <= 0) {
    return {
      queueOperationId: null,
      outcome: "none" as XeroSupplementaryInvoiceEnqueueOutcome,
      message: "No supplementary invoice is required for this modification.",
    };
  }

  const booking = await (store ?? prisma).booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      organiserSettled: true,
      parentBookingId: true,
      payment: {
        select: {
          xeroInvoiceId: true,
          source: true,
        },
      },
    },
  });

  if (!booking) {
    throw new Error(`Booking not found: ${bookingId}`);
  }

  const organiserBilling = await resolveOrganiserBilling(store ?? prisma, booking);
  if (!booking.payment?.xeroInvoiceId && !organiserBilling) {
    return {
      queueOperationId: null,
      outcome: "none" as XeroSupplementaryInvoiceEnqueueOutcome,
      message: "No original Xero invoice exists for this booking.",
    };
  }

  // #3193: a second ask anchors on the review task whose share it bills, so
  // every read below - the link check, the queued check, the advisory key - is
  // scoped to that share rather than to the booking change's own invoice.
  const shortfallReviewTaskId = options?.shortfallReviewTaskId ?? null;
  const localModel: XeroSupplementaryInvoiceAnchorModel = shortfallReviewTaskId
    ? "ManualRefundTask"
    : bookingModificationId
      ? "BookingModification"
      : "Booking";
  const localId = shortfallReviewTaskId ?? bookingModificationId ?? bookingId;

  const correlationKey = buildXeroSupplementaryInvoiceKey({
    localModel,
    localId,
    priceDiffCents,
    changeFeeCents,
  });

  /**
   * ONE SUPPLEMENTARY INVOICE PER ANCHOR, decided under a lock (#3170 fix round).
   *
   * Two things changed here and they only work together. The lock
   * (`XERO_SUPPLEMENTARY_INVOICE_LOCK_NAMESPACE`) serialises the whole
   * attempts-check -> write against another settlement of the same edit; and the
   * check is scoped to the CHANGES BILLED rather than to a `correlationKey` that
   * embeds the amount, so a second share arriving with a larger total FINDS the
   * first invoice instead of queueing a second one beside it. Either alone
   * leaves a way to send two invoices for one edit. ALP-1125: an officer's retry
   * and a combined invoice anchored on another change are found too
   * (`readSupplementaryInvoiceAttempts`).
   *
   * Finding one does not mean leaving it alone: an operation asking for LESS is
   * raised to this total through the one restate function, so the second share is
   * billed rather than silently dropped. That function refuses to LOWER, so a
   * stale, smaller total arriving second changes nothing.
   */
  // ALP-1257: a gap is asked about at every scheduled run, and its check logs a new task itself, so what it waits on is no warning each time.
  const logNotQueued = (fields: Record<string, unknown>, message: string) => logger[options?.primaryInvoiceGap ? "info" : "warn"]({ bookingId, localModel, localId, priceDiffCents, changeFeeCents, ...fields }, message);
  const decide = async (tx: Prisma.TransactionClient) => {
    // #4324 (4384-R2, `INV-PAY-144`): a gap invoice bills every anchor its amount covers, so each one's key is taken before asking whether a kept capture's own invoice bills any of them.
    const billedChangeIds = [...new Set([localId, ...(options?.primaryInvoiceGap?.billedChangeIds ?? [])])].sort();
    // ALP-1225: a share's own invoice also depends on its change's marks, so it takes the change's key too.
    const lockedAnchorIds = shortfallReviewTaskId && bookingModificationId ? [...billedChangeIds, bookingModificationId] : billedChangeIds;
    await lockSupplementaryInvoiceAnchors(tx, { bookingId, billedChangeIds: lockedAnchorIds, mayRecordUnnamedCapture: mayRecordUnnamedCapture({ recordPayment: options?.recordPayment ?? true, paymentIntentId: options?.paymentIntentId, isPrimaryInvoiceGap: Boolean(options?.primaryInvoiceGap) }) });
    // #4299 S1 (`INV-PAY-148`): a waiver retired this organiser extra whole before it was raised; nothing is owed, so no row raises it.
    if (organiserBilling && localModel === "BookingModification" && (await organiserExtraWaivedBeforeRaised(tx, localId))) {
      return { queueOperationId: null, outcome: "none" as XeroSupplementaryInvoiceEnqueueOutcome, refusedBy: "organiser-extra-waived" as const, message: "This organiser extra was waived whole before it was raised, so no invoice is queued." };
    }

    if (options?.primaryInvoiceGap) {
      const standsDown = await shortfallTaskStopsInvoice(tx, bookingId, options.primaryInvoiceGap.shortfallOfInvoiceId);
      if (standsDown) return shortfallLeftToTask(standsDown.taskId);
    }

    const attempts = await readSupplementaryInvoiceAttempts(tx, { localModel, changeIds: billedChangeIds });
    // ALP-1225: read under the keys a mark is written under, so one is seen here or waits for this.
    const marked = await readOfficerMarkedMoney(tx, { localModel, changeIds: billedChangeIds }, attempts);
    const officerMarkedMessage = (operationId: string) => {
      logNotQueued({ operationId }, "No supplementary Xero invoice was queued: an officer marked an earlier attempt for this booking change, so that part is theirs (ALP-1225)");
      return OFFICER_MARKED_REASON(operationId);
    };

    // ALP-1125: read before the links, because a send writes its row's outcome
    // and its link together: a row no longer active here has its link below.
    const [active, ...otherActive] = attempts.rows.filter(isActiveAttempt);
    if (active) {
      // Raised only where this row is the one attempt there is, was queued for
      // exactly these changes and has not been claimed. Anything else is left as
      // it is, and covers the request only where it already asks for all of it.
      // ALP-1257: a gap is billed only by its own invoice, so no other row covers it or is raised to it.
      const mayCarry = (row: (typeof attempts.rows)[number]) => !options?.primaryInvoiceGap || isPrimaryInvoiceGapPayload(asRecord(row.requestPayload));
      const raisable =
        otherActive.length === 0 &&
        mayCarry(active) &&
        active.localId === localId &&
        active.queueType === XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE &&
        sameChanges(attempts.billedChangeIds(active), billedChangeIds);
      const covering = [active, ...otherActive].find((row) => mayCarry(row) && attempts.covers(row, { localId, changeIds: billedChangeIds, cents: priceDiffCents + changeFeeCents }));
      if (marked && !covering) return { queueOperationId: null, outcome: "officer-marked" as XeroSupplementaryInvoiceEnqueueOutcome, message: officerMarkedMessage(marked.operationId) };
      const raised =
        raisable && !covering
          ? await restateQueuedSupplementaryInvoiceAmount(tx, {
              bookingModificationId: localId,
              // `localId` is the BOOKING id when no modification id was supplied, so
              // the model has to travel with it. Hard-coding `BookingModification`
              // there matched nothing and silently skipped the raise (#3170 fix round,
              // nit 3).
              localModel,
              priceDiffCents,
              changeFeeCents,
              billedChangeIds,
            })
          : { restated: 0, alreadyCovering: 0 };
      // Raised, or already asking for at least this much: either way that invoice
      // bills the requested net. Otherwise it is being sent for the earlier
      // figure, or bills other changes as well, and this money is not in it.
      //
      // `short-in-flight`, NOT `short-sent`, and the difference is load-bearing
      // rather than descriptive: it is not known to have reached Xero, a queued
      // row can be returned to PENDING un-attempted, and the next settlement
      // would then raise it to the combined total. A separate invoice raised on
      // the strength of this answer would be billed a second time inside that
      // raise. The outcome type above carries the worked example.
      const coversTotal = Boolean(covering) || raised.restated + raised.alreadyCovering > 0;
      return {
        queueOperationId: (covering ?? active).id,
        outcome: (coversTotal
          ? "covers-total"
          : "short-in-flight") as XeroSupplementaryInvoiceEnqueueOutcome,
        message:
          raised.restated > 0
            ? "Xero supplementary invoice already queued for this change was raised to the combined amount."
            : coversTotal
              ? "Xero supplementary invoice is already queued for background processing."
              : active.status === "PENDING" && queuedRowMayHaveBeenSent(active, attempts.rows)
                ? // ALP-1154: inside Xero's memory of its key the queue sends it again, so nobody is sent to raise it by hand yet.
                  (queuedRowMayStillGo(active, attempts.rows) ? NOT_QUEUED_MAY_STILL_GO_REASON : NOT_QUEUED_MAY_BE_IN_XERO_REASON)(active.id)
                : "Xero supplementary invoice for this change is already being sent and could not be raised.",
      };
    }

    // ALP-1225: before the links and an unanswered send. Once a part is the officer's, neither says this money may be queued.
    if (marked) return { queueOperationId: null, outcome: "officer-marked" as XeroSupplementaryInvoiceEnqueueOutcome, message: officerMarkedMessage(marked.operationId) };

    if (attempts.links.length > 0) {
      // `short-sent`, not `covers-total`, and the caller acts on the difference.
      // The invoice has been SENT, so what it bills is whatever the payload said
      // when the worker picked it up. That row still holds the figure (the handler
      // adds the Xero invoice body beside it), but this read does not look at it. An
      // edit-review share only reaches here after failing to restate, which on
      // that path means the ask went out before this share was settled; treating
      // that as covered would be the silent drop the whole round removed.
      //
      // THIS IS THE DURABLE HALF of what used to be one `short`. An active link
      // means an invoice exists and what it bills can never change again, which
      // is exactly what makes a second, separate invoice for this share safe.
      return {
        queueOperationId: null,
        outcome: "short-sent" as XeroSupplementaryInvoiceEnqueueOutcome,
        message: "Xero supplementary invoice already linked for this modification.",
      };
    }

    // ALP-1125: a send Xero never answered may have raised its invoice, so nothing
    // is queued beside it, at any age or amount (ALP-1154). Not `short-sent`: no one knows that it did.
    const maybeSent = attempts.rows.find((row) => unansweredSend(row, attempts.rows) !== "none");
    if (maybeSent) {
      logNotQueued({ operationId: maybeSent.id }, "No supplementary Xero invoice was queued: an earlier attempt for this booking change may already be in Xero (ALP-1125)");
      return {
        queueOperationId: null,
        outcome: "short-in-flight" as XeroSupplementaryInvoiceEnqueueOutcome,
        message: NOT_QUEUED_MAY_BE_IN_XERO_REASON(maybeSent.id),
      };
    }

    // ALP-1257: a refused invoice nobody marked may still be retried, so no gap invoice goes beside it: both would bill the gap.
    const mayBeRetried = options?.primaryInvoiceGap ? attempts.rows.find((row) => row.status === "FAILED") : undefined;
    if (mayBeRetried) {
      logNotQueued({ operationId: mayBeRetried.id }, "No supplementary Xero invoice was queued for the primary invoice's gap: an earlier attempt for this booking change failed and may still be retried (ALP-1257)");
      return {
        queueOperationId: null,
        outcome: "short-in-flight" as XeroSupplementaryInvoiceEnqueueOutcome,
        message: `Xero operation ${mayBeRetried.id} for this booking change failed and may still be retried, so nothing more was queued beside it.`,
      };
    }

    // ALP-1225: beside a mark, a share goes alone only where all that was billed and marked before it is exactly the rest of the settled total.
    if (shortfallReviewTaskId && bookingModificationId) {
      const beside = await readOfficerMarkedMoney(tx, { localModel: "BookingModification", changeIds: [bookingModificationId] });
      const settledTotalCents = options?.settledTotalCents ?? null;
      if (beside && (settledTotalCents === null || beside.accountedCents !== settledTotalCents - (priceDiffCents + changeFeeCents))) {
        return { queueOperationId: null, outcome: "officer-marked" as XeroSupplementaryInvoiceEnqueueOutcome, message: officerMarkedMessage(beside.operationId) };
      }
    }

    // #4324 (`INV-PAY-144`): a change its kept late capture's own invoice bills gets no second invoice, paid or unpaid.
    let keptBilledChangeId: string | undefined;
    for (const id of localModel === "BookingModification" ? billedChangeIds : []) if (!keptBilledChangeId && (await keptInvoiceBillsChangeCapture(tx, id))) keptBilledChangeId = id;
    if (keptBilledChangeId) return { queueOperationId: null, outcome: "none" as XeroSupplementaryInvoiceEnqueueOutcome, refusedBy: "kept-late-capture-invoice" as const, keptBilledChangeId, message: "A kept late card payment's own Xero invoice already bills this booking change." };
    // #3953 round 6: a capture its own receipt records (or is recording) is never recorded again here; a gap invoice decides its own cash.
    const recordPayment = (options?.recordPayment ?? true) && (Boolean(options?.primaryInvoiceGap) || !(await anchorCaptureHasReceipt(tx, { bookingId, bookingModificationId: localModel === "BookingModification" ? localId : null, paymentIntentId: options?.paymentIntentId ?? null })));
    const queuedOperation = await startXeroSyncOperation({
      direction: "OUTBOUND",
      entityType: "INVOICE",
      operationType: "CREATE",
      localModel,
      localId,
      status: options?.waitForConfirmedAdditionalPayment ? "WAITING_PAYMENT" : "PENDING",
      idempotencyKey: correlationKey,
      correlationKey,
      requestPayload: {
        queueType: XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE,
        bookingId,
        priceDiffCents,
        changeFeeCents,
        bookingModificationId: bookingModificationId ?? null,
        recordPayment,
        paymentIntentId: options?.paymentIntentId ?? null,
        waitForConfirmedAdditionalPayment:
          options?.waitForConfirmedAdditionalPayment ?? false,
        // #3193: the handler reads this to anchor the link, scope the Xero
        // idempotency key and tell the member why they are being asked twice.
        shortfallReviewTaskId,
        ...primaryInvoiceGapPayload(options?.primaryInvoiceGap),
      },
      createdByMemberId: options?.createdByMemberId ?? null,
      store: tx,
    });

    return {
      queueOperationId: queuedOperation.id,
      outcome: "covers-total" as XeroSupplementaryInvoiceEnqueueOutcome,
      message: options?.waitForConfirmedAdditionalPayment
        ? "Xero supplementary invoice is waiting for confirmed additional payment."
        : "Xero supplementary invoice queued for background processing.",
    };
  };
  // ALP-1257: a gap's invoice and its task's close stand or fall together.
  if (options?.primaryInvoiceGap) return queueForShortfallTask({ bookingId, xeroInvoiceId: options.primaryInvoiceGap.shortfallOfInvoiceId, gapCents: priceDiffCents + changeFeeCents }, decide);
  // #3947: a caller's transaction holds lock(1); this key comes after it, last.
  return store ? decide(store) : prisma.$transaction(decide);
}

const shortfallLeftToTask = (shortfallTaskId: string | null) => ({
  queueOperationId: null,
  outcome: "none" as XeroSupplementaryInvoiceEnqueueOutcome,
  refusedBy: "shortfall-task" as const,
  shortfallTaskId,
  message: shortfallTaskId
    ? `Xero operation ${shortfallTaskId} asked a person to bill this shortfall, and it is theirs, so no invoice was queued.`
    : "The booking was cancelled or deleted before its shortfall was billed, so no invoice was queued.",
});

/** Rolls the queued invoice back: a person resolved the shortfall's task first. */
class ShortfallTaskResolvedError extends Error {
  constructor(readonly taskId: string) {
    super("A person resolved the shortfall's task, so its invoice is not queued");
  }
}

/**
 * ALP-1257 (`INV-PAY-136`): what stops the shortfall's invoice, or null. A task
 * a PERSON resolved always does. A cancelled or deleted booking does whether or
 * not it has one (ALP-1294, `INV-PAY-194`): nothing new is billed there. The
 * answer names the task the money is on, if any.
 */
async function shortfallTaskStopsInvoice(tx: Prisma.TransactionClient, bookingId: string, xeroInvoiceId: string): Promise<{ taskId: string | null } | null> {
  const tasks = await findPrimaryInvoiceReviewTasks({ kind: "UNDERBILLED", bookingId, xeroInvoiceId }, tx);
  const resolved = tasks.find(resolvedByAPerson);
  if (resolved) return { taskId: resolved.id };
  const billable = await tx.booking.findFirst({ where: { id: bookingId, ...SHORTFALL_BILLABLE_BOOKING }, select: { id: true } });
  return billable ? null : { taskId: tasks[0]?.id ?? null };
}

/**
 * ALP-1257: THE GAP'S INVOICE AND ITS TASK'S CLOSE, ONE TRANSACTION. The close is
 * a guarded `updateMany` that a person's Resolve races on the task's row. Where
 * the Resolve won, the whole transaction rolls back and nothing is queued; where
 * this won, the Resolve is refused and told the app is billing it. Card receipts
 * refused for want of this invoice go back to wait for it here too.
 */
async function queueForShortfallTask<Answer extends { outcome: XeroSupplementaryInvoiceEnqueueOutcome; queueOperationId: string | null }>(
  shortfall: { bookingId: string; xeroInvoiceId: string; gapCents: number },
  decide: (tx: Prisma.TransactionClient) => Promise<Answer>,
): Promise<Answer | ReturnType<typeof shortfallLeftToTask>> {
  // Read before the transaction, so no second connection is asked for inside it.
  const format = await getClubFormat();
  return prisma
    .$transaction(async (tx) => {
      const answer = await decide(tx);
      if (answer.outcome !== "covers-total" || !answer.queueOperationId) return answer;
      const { resolvedTaskId } = await closeShortfallTasksForInvoice(tx, { ...shortfall, queueOperationId: answer.queueOperationId }, format);
      if (resolvedTaskId) throw new ShortfallTaskResolvedError(resolvedTaskId);
      await returnReceiptsWaitingForGapInvoice(tx, shortfall);
      return answer;
    })
    .catch((error: unknown) => {
      if (error instanceof ShortfallTaskResolvedError) return shortfallLeftToTask(error.taskId);
      throw error;
    });
}

/**
 * `restateQueuedSupplementaryInvoiceAmount` for every caller but the enqueue,
 * after its commit. It takes the changes' keys itself, in a short transaction of
 * its own, so an officer's mark and a raise cannot cross (ALP-1225).
 */
export async function restatePendingSupplementaryInvoiceAmount(restate: SupplementaryInvoiceRestate): Promise<{ restated: number; alreadyCovering: number }> {
  return prisma.$transaction(async (tx) => {
    await lockSupplementaryInvoiceAnchors(tx, { bookingId: "", billedChangeIds: restate.billedChangeIds ?? [restate.bookingModificationId], mayRecordUnnamedCapture: false });
    return restateQueuedSupplementaryInvoiceAmount(tx, restate);
  });
}

/** #4299: the edit queues its organiser invoice in its own transaction. */
export async function enqueueOrganiserExtraInvoiceInTransaction(params: { bookingId: string; bookingModificationId: string; priceDiffCents: number; changeFeeCents: number; createdByMemberId?: string }, store: Prisma.TransactionClient) {
  return enqueueSupplementaryInvoiceForAnchor(params, { recordPayment: false, createdByMemberId: params.createdByMemberId }, store);
}
