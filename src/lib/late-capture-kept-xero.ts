import type { PaymentStatus, Prisma } from "@prisma/client";
import logger from "@/lib/logger";
import type { ClubTimeZone } from "@/lib/club-time";
import { asRecord } from "@/lib/xero-json";
import { kickQueuedXeroOutboxOperationsIfConnected } from "@/lib/xero-operation-outbox";
import type { AdminAlertSendOutcome } from "@/lib/email/admin-alert-send-result";
import { lockSupplementaryInvoiceAnchor } from "@/lib/xero-supplementary-invoice-enqueue";
import { RETIRED_CODES_ANSWERING_CAPTURE } from "@/lib/xero-supplementary-invoice-capture-rules";
import {
  alertInvoiceNotIssuedOnCapture,
  releaseXeroSupplementaryInvoiceForCapturedPaymentIntent,
  reviveRetiredChangeInvoiceForKeptCapture,
  type InvoiceNotIssuedAlert,
} from "@/lib/xero-supplementary-invoice-late-capture";
import {
  enqueueXeroKeptLateCaptureInvoiceOperation,
  keptLateCaptureDocumentDate,
  lockKeptLateCaptureTask,
} from "@/lib/xero-kept-late-capture-invoice";
import { findLiveKeptReceiptRow } from "@/lib/kept-late-capture-receipt-rows";
import { keptCaptureAnchorId } from "@/lib/kept-late-capture-change-receipt";
import { creditBackLateCaptureRefunds } from "@/lib/late-capture-refund-credit-note";
import { enqueueAdditionalCaptureReceiptOperation } from "@/lib/additional-capture-receipt-enqueue";
import { additionalCaptureReceiptKey } from "@/lib/additional-capture-xero-receipt";
import { RECORDED_BY_ANOTHER_WRITER_PREFIX, additionalCaptureReceiptStoodDown, isPrimaryInvoiceGapPayload } from "@/lib/additional-capture-receipt-payload";
import { captureChangeId } from "@/lib/additional-capture-receipt-link";
import { isCreditReleaseAskReason } from "@/lib/additional-ask-cause";
import { lateCaptureInvoiceClearedAtCancel } from "@/lib/late-capture-cleared-invoice";
import { supplementaryInvoicesMovedOffIntentWhere } from "@/lib/supplementary-invoice-parked-from";
import { readCreditReleaseCaptureShareAsSwept } from "@/lib/credit-release-capture-share";
import { recordedPrimaryInvoiceSettlement } from "@/lib/booking-primary-invoice-claim";
import { XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { changeInvoiceBillsCapture, readCaptureRecorder, type RecorderStore } from "@/lib/additional-capture-recorder";
import {
  primaryInvoiceGapBillsChange,
  primaryInvoiceMissedChange,
  readPrimaryInvoiceFeeAtLink,
  readPrimaryInvoiceGapBilling,
  type GapAnchorStore,
} from "@/lib/xero-primary-invoice-gap-anchors";
import {
  LIVE_KEPT_LATE_CAPTURE_INVOICE_WHERE,
  decideLateCapture,
  bookingHasPrimaryXeroInvoice,
  keptCaptureBilledCentsFromReading,
  keptChangeCaptureRoute,
  keptLateCaptureRecordRoute,
  type KeptChangeCaptureEvidence,
  type KeptChangeCaptureRoute,
} from "@/lib/late-capture-kept-xero-rules";

/**
 * A LATE CAPTURE A TREASURER KEPT IS RECORDED IN XERO BY THE APP (#3635, owner
 * decision 29 Sep 2026, `INV-PAY-110`): "When a treasurer keeps a late card
 * capture on a cancelled booking, the app raises a Xero invoice for the kept
 * amount and marks it paid from the Stripe account, the same way a normal card
 * payment is recorded."
 *
 * Keeping is DISMISSING the #3639 approval task (`lateCaptureApprovalIntentId`).
 * The receipt is recorded GROSS, dated the capture day, and every refund of it
 * is answered by its own refund credit note (orchestrator decision 29 Sep
 * 2026). Which document records it:
 *
 * - The booking's OWN payment, and a change payment on a booking Xero never
 *   invoiced, get the kept-capture invoice (`xero-kept-late-capture-invoice.ts`),
 *   queued INSIDE the dismissal's claim so it commits with the decision.
 * - A CHANGE payment on a booking Xero invoiced is split on the evidence
 *   (#4324, owner decision 25 Oct 2026, `INV-PAY-144`;
 *   `keptChangeCaptureRoute`): a change invoice that already answers the
 *   capture is released after commit, and one the reaper retired
 *   (`STALE_WAITING_PAYMENT`) is re-queued on this transaction, on the anchor
 *   already held. Finish still kicks the outbox, credits a refund taken
 *   before the keep, and releases a waiting invoice. Where the primary
 *   invoice bills the change, the capture's own receipt (`INV-PAY-139`)
 *   records it as a payment on that invoice, capped at what Xero shows due;
 *   where nothing bills it, the kept-capture invoice; and where no change
 *   can be read, nothing.
 *
 * #4381: a paid-another-way close of the capture's approved refund splits it
 * the same way, from the same reading ({@link readKeptCaptureRecord}).
 */

/** What the post-commit half of a keep must do. */
export type KeptLateCaptureXeroPlan =
  | { kind: "none" }
  | {
      kind: "change-payment";
      paymentIntentId: string;
      /** #5220: the unpaid revived invoice's receipt, queued with the keep. */
      receiptQueueOperationId?: string;
      /** #5220: the revival this keep refused and stamped; its officer email follows the commit. */
      refusalAlert?: InvoiceNotIssuedAlert;
    }
  | { kind: "kept-invoice-queued"; queueOperationId: string | null }
  | { kind: "receipt-queued"; queueOperationId: string };

/**
 * #4324: what the change a kept capture pays for shows in Xero
 * (`KeptChangeCaptureEvidence`). Read under the change's anchor lock by the
 * keep's decision, and without it by the repair tool's finding, which the
 * apply decides again under the lock.
 */
export async function readKeptChangeCaptureEvidence(
  store: GapAnchorStore,
  input: { paymentIntentId: string; changeId: string | null; bookingId: string; primaryInvoiceId: string | null; captureReason: string | null },
): Promise<KeptChangeCaptureEvidence> {
  // #3403 (LANE-SYNC): a change's invoice moved off this intent onto the
  // request carrying its balance still bills THIS capture's change; the
  // release returns it to this intent before it reads
  // (`returnMovedInvoicesToCapturedIntent`), so it answers the capture too.
  const naming = await store.xeroSyncOperation.findMany({
    where: {
      queueType: XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE,
      OR: [
        { requestPayload: { path: ["paymentIntentId"], equals: input.paymentIntentId } },
        supplementaryInvoicesMovedOffIntentWhere(input.paymentIntentId),
      ],
    },
    select: { status: true, lastErrorCode: true, requestPayload: true },
  });
  const answers: readonly string[] = RETIRED_CODES_ANSWERING_CAPTURE;
  const answeredByChangeInvoice = naming.some(
    (row) => {
      // An unpaid invoice bills the change but leaves its capture to a receipt.
      // Waiting/retired rows must first go through release (including #3403's return).
      if (row.status !== "WAITING_PAYMENT" && row.status !== "CANCELLED" && asRecord(row.requestPayload)?.recordPayment === false) return false;
      return row.status !== "CANCELLED" || (row.lastErrorCode !== null && answers.includes(row.lastErrorCode));
    },
  );
  const { changeId } = input;
  if (changeId === null) {
    // #4380 (`INV-PAY-110`): a released-credit capture the sweep stands down for gets its own kept invoice.
    const creditReleaseClearedAtCancel =
      isCreditReleaseAskReason(input.captureReason) && (await lateCaptureInvoiceClearedAtCancel(input.paymentIntentId, store));
    return {
      answeredByChangeInvoice,
      changeId,
      creditReleaseClearedAtCancel,
      settledAgainstPrimary: false,
      changeInvoices: "none",
      billedByGapInvoice: false,
      primaryMissedChange: false,
    };
  }
  const [change, rows, link] = await Promise.all([
    store.bookingModification.findUnique({ where: { id: changeId }, select: { newData: true } }),
    store.xeroSyncOperation.findMany({
      where: {
        queueType: XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE,
        OR: [
          { localModel: "BookingModification", localId: changeId },
          { requestPayload: { path: ["bookingModificationId"], equals: changeId } },
        ],
      },
      orderBy: { createdAt: "desc" },
      select: { status: true, requestPayload: true },
    }),
    store.xeroObjectLink.findFirst({
      where: {
        localModel: "BookingModification",
        localId: changeId,
        xeroObjectType: "INVOICE",
        role: "SUPPLEMENTARY_INVOICE",
        active: true,
      },
      select: { id: true },
    }),
  ]);
  // The change's own invoices: never the #3980 gap invoice a marked edit anchors, which is read on its own.
  const own = rows.filter((row) => !isPrimaryInvoiceGapPayload(asRecord(row.requestPayload)));
  // Review F3: live for THIS capture only where the latest live one bills it, as the recorder reads it;
  // one moved onto a carrier, or waiting on another intent, records other money. A link is that row's.
  const latestLive = own.find((row) => row.status !== "CANCELLED");
  const live = latestLive ? changeInvoiceBillsCapture(latestLive.requestPayload, input.paymentIntentId) : link !== null;
  const changeInvoices: KeptChangeCaptureEvidence["changeInvoices"] = live ? "live" : own.length > 0 ? "withdrawn" : "none";
  const gap = await readChangeGapBilling(store, { ...input, changeId });
  return {
    answeredByChangeInvoice,
    changeId,
    creditReleaseClearedAtCancel: false,
    // Codex re-review: the marker is the primary's billing only where the primary did not miss the change.
    settledAgainstPrimary: recordedPrimaryInvoiceSettlement(change?.newData) !== null && !gap.primaryMissedChange,
    changeInvoices,
    billedByGapInvoice: gap.billedByGapInvoice,
    primaryMissedChange: gap.primaryMissedChange,
  };
}

/** Review N2 / Codex re-review: what the gap invoice says of the change, by the recorder's own reading. */
async function readChangeGapBilling(
  store: GapAnchorStore,
  input: { bookingId: string; primaryInvoiceId: string | null; changeId: string },
): Promise<{ billedByGapInvoice: boolean; primaryMissedChange: boolean }> {
  const none = { billedByGapInvoice: false, primaryMissedChange: false };
  if (!input.primaryInvoiceId) return none;
  const figures = await readPrimaryInvoiceFeeAtLink(input.bookingId, input.primaryInvoiceId, store);
  if (!figures) return none;
  const billing = await readPrimaryInvoiceGapBilling(input.bookingId, figures, store);
  return {
    billedByGapInvoice: primaryInvoiceGapBillsChange(billing.gap, input.changeId),
    primaryMissedChange: primaryInvoiceMissedChange(billing, input.changeId),
  };
}

/**
 * #4324 review M-F2 (`INV-SSOT`): HOW MUCH OF A KEPT CHANGE CAPTURE ANOTHER
 * WRITER RECORDS - cents, or `all` where another document records all of it or
 * the #4253 sweep holds it (`INV-ADDPAY-046`). The one reading
 * (`readCaptureRecorder`) where the payment holds its primary invoice's id;
 * without it (drift beside an active link) what can be read without one: a
 * kept-capture invoice naming the intent, and the sweep's share. Read by the
 * keep's kept-invoice and change-unknown routes, and by the repair tool's
 * finding, so its dry run lists the figure the apply records.
 */
export async function readKeptCaptureRecordedElsewhere(
  store: RecorderStore,
  input: { bookingId: string; primaryInvoiceId: string | null; paymentIntentId: string; changeId: string | null },
): Promise<number | "all"> {
  const { paymentIntentId } = input;
  if (input.primaryInvoiceId) {
    const recorder = await readCaptureRecorder(
      { bookingId: input.bookingId, primaryInvoiceId: input.primaryInvoiceId, paymentIntentId, bookingModificationId: input.changeId },
      store,
    );
    return recorder.kind === "receipt" ? recorder.alreadyRecordedCents : "all";
  }
  const [kept, share, capture] = await Promise.all([
    store.xeroSyncOperation.findFirst({
      where: {
        ...LIVE_KEPT_LATE_CAPTURE_INVOICE_WHERE,
        requestPayload: { path: ["paymentIntentId"], equals: paymentIntentId },
      },
      select: { id: true },
    }),
    readCreditReleaseCaptureShareAsSwept(paymentIntentId, store),
    store.paymentTransaction.findUnique({ where: { stripePaymentIntentId: paymentIntentId }, select: { amountCents: true } }),
  ]);
  if (kept || share.held || (share.ownCents > 0 && share.ownCents >= (capture?.amountCents ?? 0))) return "all";
  return share.ownCents;
}

/** The capture fields the reading below needs, as each caller already loaded them. */
type KeptCaptureFacts = { kind: "PRIMARY" | "ADDITIONAL"; paymentId: string; bookingModificationId: string | null; reason: string | null };

/**
 * #4381 (`INV-SSOT`, `INV-PAY-144`): WHAT DECIDES WHICH XERO DOCUMENT RECORDS
 * A LATE CAPTURE ON A CANCELLED BOOKING - kept, or its approved refund closed
 * paid another way. The one reading the keep's decision
 * ({@link planKeptLateCaptureXeroRecord}), the journal's billed cents
 * ({@link keptCaptureBilledCents}) and a paid-another-way close's plan
 * (`paidAnotherWayXeroPlan`) take, so the two doors that record the same kept
 * money split it the same way.
 *
 * The first cut (`keptLateCaptureRecordRoute`) from the payment's primary
 * invoice. For a change capture on an invoiced booking the per-anchor
 * supplementary-invoice lock is taken HERE, on the change (else the booking;
 * `keptCaptureAnchorId`) - a caller already holding it re-takes it, a no-op;
 * only the dialog's read, which decides nothing, takes none - and under it,
 * in order: the task's live kept-capture invoice row, the
 * capture's own receipt row, and only where neither exists the evidence's
 * route (`keptChangeCaptureRoute`), with what other writers record
 * (`readKeptCaptureRecordedElsewhere`) for the `kept-invoice` and
 * `change-unknown` routes. No write.
 */
export type KeptCaptureRecordReading =
  | { firstCut: "kept-invoice" }
  | (KeptChangeCaptureReading & { liveKeptInvoice: { id: string }; receiptRow: null; decided: null })
  | (KeptChangeCaptureReading & { liveKeptInvoice: null; receiptRow: KeptCaptureReceiptRow; decided: null })
  | (KeptChangeCaptureReading & {
      liveKeptInvoice: null;
      receiptRow: null;
      decided: { route: KeptChangeCaptureRoute; elsewhere: number | "all" };
    });

type KeptChangeCaptureReading = {
  firstCut: "by-change-evidence";
  anchorId: string;
  changeId: string | null;
  primaryInvoiceId: string | null;
};

/**
 * The capture's own receipt row (`ADDITIONAL_CAPTURE_RECEIPT`) in any status
 * but CANCELLED, the newest. `stoodDown` (#4381): it finished without sending,
 * because another writer records the capture (`additionalCaptureReceiptStoodDown`),
 * so it is not the capture's record and no receipt is on its way.
 */
export type KeptCaptureReceiptRow = {
  id: string;
  status: string;
  manuallyResolvedAt: Date | null;
  requestPayload: Prisma.JsonValue;
  stoodDown: boolean;
};

/** What {@link readKeptCaptureRecord} reads when it takes no lock: the repair tool's snapshot and the dialog's promise. */
export type KeptCaptureRecordStore = RecorderStore & Pick<Prisma.TransactionClient, "payment" | "xeroObjectLink" | "xeroSyncOperation">;

type KeptCaptureRecordInput = {
  bookingId: string;
  paymentIntentId: string;
  manualRefundTaskId: string;
  capture: KeptCaptureFacts;
  /**
   * False only for a read that decides nothing, which holds no lock: the
   * paid-another-way dialog's promise, and the repair tool's snapshot (whose
   * apply decides again under the locks).
   */
  lockAnchor: boolean;
};

export async function readKeptCaptureRecord(store: Prisma.TransactionClient, input: KeptCaptureRecordInput): Promise<KeptCaptureRecordReading>;
export async function readKeptCaptureRecord(
  store: KeptCaptureRecordStore,
  input: KeptCaptureRecordInput & { lockAnchor: false },
): Promise<KeptCaptureRecordReading>;
export async function readKeptCaptureRecord(
  store: KeptCaptureRecordStore | Prisma.TransactionClient,
  input: KeptCaptureRecordInput,
): Promise<KeptCaptureRecordReading> {
  const { capture, paymentIntentId } = input;
  const payment = await store.payment.findUnique({ where: { id: capture.paymentId }, select: { xeroInvoiceId: true } });
  const paymentLinks = await store.xeroObjectLink.findMany({
    where: { localModel: "Payment", localId: capture.paymentId, xeroObjectType: "INVOICE", role: "PRIMARY_INVOICE", active: true },
    select: { role: true, xeroObjectType: true, active: true, xeroObjectId: true },
  });
  const firstCut = keptLateCaptureRecordRoute({
    captureKind: capture.kind,
    bookingHasPrimaryInvoice: bookingHasPrimaryXeroInvoice({ paymentXeroInvoiceId: payment?.xeroInvoiceId, paymentLinks }),
  });
  if (firstCut === "kept-invoice") return { firstCut };

  const changeId = captureChangeId(capture);
  const anchorId = keptCaptureAnchorId(capture, input.bookingId);
  if (input.lockAnchor) await lockSupplementaryInvoiceAnchor(store as Prisma.TransactionClient, anchorId);
  // Review A-UNSYNCED-KEEP: the active link's id where the field drifted, so the full reading runs.
  const primaryInvoiceId = payment?.xeroInvoiceId ?? paymentLinks[0]?.xeroObjectId ?? null;
  const reading: KeptChangeCaptureReading = { firstCut, anchorId, changeId, primaryInvoiceId };
  const liveKeptInvoice = await findLiveKeptReceiptRow(store, input.manualRefundTaskId);
  if (liveKeptInvoice) return { ...reading, liveKeptInvoice: { id: liveKeptInvoice.id }, receiptRow: null, decided: null };
  const receiptRow = await store.xeroSyncOperation.findFirst({
    where: { correlationKey: additionalCaptureReceiptKey(paymentIntentId), status: { not: "CANCELLED" } },
    orderBy: { createdAt: "desc" },
    select: { id: true, status: true, manuallyResolvedAt: true, requestPayload: true, responsePayload: true },
  });
  if (receiptRow) {
    const { responsePayload, ...row } = receiptRow;
    const stoodDown = additionalCaptureReceiptStoodDown({ status: row.status, responsePayload });
    return { ...reading, liveKeptInvoice: null, receiptRow: { ...row, stoodDown }, decided: null };
  }
  const route = keptChangeCaptureRoute(
    await readKeptChangeCaptureEvidence(store, {
      paymentIntentId,
      changeId,
      bookingId: input.bookingId,
      primaryInvoiceId,
      captureReason: capture.reason,
    }),
  );
  // Review M-F2: another writer's part of the capture, by the one reading.
  const elsewhere =
    route === "kept-invoice" || route === "change-unknown"
      ? await readKeptCaptureRecordedElsewhere(store, { bookingId: input.bookingId, primaryInvoiceId, paymentIntentId, changeId })
      : 0;
  return { ...reading, liveKeptInvoice: null, receiptRow: null, decided: { route, elsewhere } };
}

/**
 * THE IN-TRANSACTION HALF of a keep, the one decision of which document
 * records a kept capture. Run by `resolveManualRefundTask` after its
 * status-fenced DISMISSED claim won, on the claim's own transaction (which
 * therefore holds the task row), and (#4324) by the repair tool on a
 * transaction of its own. A replayed dismissal loses that claim and never
 * reaches here; a keep after a reopen finds the task's live row and queues
 * nothing more. `clubZone` is read before the transaction (`INV-LOCK-004`).
 *
 * LOCKS (#4324, `INV-PAY-144`): the task row first (`lockKeptLateCaptureTask`;
 * the dismissal already holds it), the task re-read there and still
 * DISMISSED, then - for a change payment on an invoiced booking - the
 * per-anchor supplementary-invoice lock on the change (`captureChangeId`, else
 * the booking), the key its receipt and its supplementary invoice are queued
 * under. Under both the capture's existing record is found first (its receipt
 * row, its kept-capture invoice) and returned, never a second; then the
 * evidence is read and the route decided, once (`INV-PAY-139`). A retired
 * change invoice on that anchor is re-queued before the return, without
 * taking the lock again (#4382), and on this same transaction (#5220) its
 * capture's receipt is queued where it goes out unpaid, or its refusal is
 * stamped. No new key, no provider call and no email.
 */
export async function planKeptLateCaptureXeroRecord(params: {
  manualRefundTaskId: string;
  bookingId: string;
  paymentIntentId: string;
  actingMemberId?: string | null;
  clubZone: ClubTimeZone;
  store: Prisma.TransactionClient;
}): Promise<KeptLateCaptureXeroPlan> {
  const { store } = params;
  await lockKeptLateCaptureTask(store, params.manualRefundTaskId);
  const [transaction, task] = await Promise.all([
    store.paymentTransaction.findUnique({
      where: { stripePaymentIntentId: params.paymentIntentId },
      select: { kind: true, status: true, amountCents: true, paymentId: true, bookingModificationId: true, reason: true },
    }),
    store.manualRefundTask.findUnique({
      where: { id: params.manualRefundTaskId },
      select: { createdAt: true, status: true },
    }),
  ]);
  // A repair snapshot is stale once the task was reopened or refunded.
  if (task && task.status !== "DISMISSED") return { kind: "none" };
  const decision = decideLateCapture({
    taskStatus: "DISMISSED",
    bookingStatus: "CANCELLED",
    superseded: false,
    capture: transaction,
  });
  if (!transaction || !task || decision.recordCents === 0) return { kind: "none" };

  const queueKeptInvoice = async (capturedCents = decision.recordCents): Promise<KeptLateCaptureXeroPlan> => {
    const queued = await enqueueXeroKeptLateCaptureInvoiceOperation({
      manualRefundTaskId: params.manualRefundTaskId,
      bookingId: params.bookingId,
      paymentIntentId: params.paymentIntentId,
      capturedCents,
      capturedOn: keptLateCaptureDocumentDate(task.createdAt, params.clubZone),
      createdByMemberId: params.actingMemberId ?? null,
      store,
    });
    return { kind: "kept-invoice-queued", queueOperationId: queued.queueOperationId };
  };
  // #4324: a change payment on an invoiced booking is decided under its anchor, which the reading takes.
  const reading = await readKeptCaptureRecord(store, {
    bookingId: params.bookingId,
    paymentIntentId: params.paymentIntentId,
    manualRefundTaskId: params.manualRefundTaskId,
    capture: transaction,
    lockAnchor: true,
  });
  if (reading.firstCut === "kept-invoice" || reading.liveKeptInvoice) return queueKeptInvoice();
  if (reading.receiptRow) return { kind: "receipt-queued", queueOperationId: reading.receiptRow.id };
  const { route, elsewhere } = reading.decided;
  if (route === "change-invoice") {
    return reviveKeptCaptureChangeInvoice(params, {
      anchorId: reading.anchorId,
      transaction: { status: transaction.status, amountCents: transaction.amountCents },
    });
  }
  const logged = { paymentIntentId: params.paymentIntentId, manualRefundTaskId: params.manualRefundTaskId };
  if (route === "kept-invoice" || route === "change-unknown") {
    if (elsewhere === "all" || elsewhere >= decision.recordCents) {
      logger.info({ ...logged, elsewhere }, "A kept late card payment is recorded by another Xero document, or held for an officer by the credit-release sweep; nothing more was queued");
      return { kind: "none" };
    }
    if (route === "kept-invoice") return queueKeptInvoice(decision.recordCents - elsewhere);
    logger.error(
      logged,
      "A kept late card payment names no booking change, so which Xero invoice bills it cannot be told; nothing was queued, and the booking-vs-Xero repair tool names it",
    );
    return { kind: "none" };
  }
  const receipt = await enqueueAdditionalCaptureReceiptOperation(params.paymentIntentId, {
    store,
    keptLateCapture: true,
    createdByMemberId: params.actingMemberId ?? null,
  });
  if (receipt.outcome === "not-eligible") {
    const context = { ...logged, reason: receipt.reason };
    const message = "A kept late card payment's receipt was not queued; another Xero document records it, or the repair tool names it";
    // No primary invoice id beside an active link is drift: nothing records it until the field is synced.
    if (receipt.reason === "no-primary-invoice") logger.error(context, message);
    else logger.warn(context, message);
    return { kind: "none" };
  }
  return { kind: "receipt-queued", queueOperationId: receipt.queueOperationId };
}

/**
 * #4382, #5220: the change-invoice route's writes, all on the keep's
 * transaction under the anchor it holds. A reaper-retired row on this anchor
 * is re-queued, the same guarded write as the late-success release; where it
 * goes out unpaid, the capture's receipt is queued beside it
 * (`requireUnpaidChangeInvoice`: the recorder refuses where the invoice
 * records the payment). A refusal is stamped here, and only the claim's
 * winner carries the officer's email to finish.
 */
async function reviveKeptCaptureChangeInvoice(
  params: { manualRefundTaskId: string; bookingId: string; paymentIntentId: string; actingMemberId?: string | null; store: Prisma.TransactionClient },
  input: { anchorId: string; transaction: { status: PaymentStatus; amountCents: number } },
): Promise<KeptLateCaptureXeroPlan> {
  const plan = { kind: "change-payment" as const, paymentIntentId: params.paymentIntentId };
  const revival = await reviveRetiredChangeInvoiceForKeptCapture({
    store: params.store,
    paymentIntentId: params.paymentIntentId,
    anchorId: input.anchorId,
    bookingId: params.bookingId,
    transaction: input.transaction,
  });
  if (revival.outcome === "refused") return { ...plan, refusalAlert: revival.alert };
  if (revival.outcome !== "requeued") return plan;
  const receipt = await enqueueAdditionalCaptureReceiptOperation(params.paymentIntentId, {
    store: params.store,
    keptLateCapture: true,
    requireUnpaidChangeInvoice: true,
    createdByMemberId: params.actingMemberId ?? null,
  });
  if (receipt.outcome === "not-eligible") {
    // No receipt, and the keep stands. #5312: the message says only that; the reason says why. Where no other
    // document records the payment, the revived invoice may go to Xero unpaid, so that is a warning.
    const context = { paymentIntentId: params.paymentIntentId, manualRefundTaskId: params.manualRefundTaskId, reason: receipt.reason };
    const message = "A kept late card payment's revived change invoice has no receipt queued beside it; the reason says why";
    if (receipt.reason.startsWith(RECORDED_BY_ANOTHER_WRITER_PREFIX)) logger.info(context, message);
    // No primary invoice id beside an active link is drift, as on the receipt route below.
    else if (receipt.reason === "no-primary-invoice") logger.error(context, message);
    else logger.warn(context, message);
    return plan;
  }
  return { ...plan, receiptQueueOperationId: receipt.queueOperationId };
}

/**
 * #4516 (M4d): how many cents of this kept capture an invoice already bills, so the journal adds revenue only for
 * the rest. The same readings as the keep's Xero plan, and no write. The caller holds the capture's anchor lock.
 * Zero means nothing already bills it: the journal records the whole capture as a retained component.
 */
export async function keptCaptureBilledCents(store: Prisma.TransactionClient, input: {
  bookingId: string;
  paymentIntentId: string;
  manualRefundTaskId: string;
  amountCents: number;
}): Promise<number> {
  const transaction = await store.paymentTransaction.findUnique({
    where: { stripePaymentIntentId: input.paymentIntentId },
    select: { kind: true, paymentId: true, bookingModificationId: true, reason: true },
  });
  if (!transaction) return 0;
  const reading = await readKeptCaptureRecord(store, { ...input, capture: transaction, lockAnchor: true });
  if (reading.firstCut === "kept-invoice") {
    return keptCaptureBilledCentsFromReading({ firstCut: reading.firstCut, hasLiveKeptReceipt: false, hasReceiptOperation: false, changeRoute: null, elsewhere: 0, amountCents: input.amountCents });
  }
  return keptCaptureBilledCentsFromReading({
    firstCut: reading.firstCut,
    hasLiveKeptReceipt: reading.liveKeptInvoice !== null,
    hasReceiptOperation: reading.receiptRow !== null,
    changeRoute: reading.decided?.route ?? null,
    elsewhere: reading.decided?.elsewhere ?? 0,
    amountCents: input.amountCents,
  });
}

/**
 * THE POST-COMMIT HALF. Never throws: the decision has committed. A retired
 * change invoice was re-queued inside the keep, with its receipt where it goes
 * out unpaid, or stamped where the capture does not cover it, so the outbox
 * and the Xero record stand even when this step fails (#5220). This step
 * emails the officer for that stamp - best-effort, once, by the keep whose
 * claim won (#4382's decision: no email inside a transaction) - then
 * releases a waiting change invoice, credits a refund taken before the keep,
 * and kicks the outbox.
 */
export async function finishKeptLateCaptureXeroRecord(
  plan: KeptLateCaptureXeroPlan,
): Promise<void> {
  // Its own boundary: a failed release below cannot suppress it.
  await alertKeptCaptureRefusal(plan);
  try {
    if (plan.kind === "change-payment") {
      const result = await releaseXeroSupplementaryInvoiceForCapturedPaymentIntent(
        plan.paymentIntentId,
      );
      // Release can leave the invoice unpaid: its capture still needs a receipt.
      // The canonical recorder refuses this enqueue if the invoice records it.
      const released = result.outcome === "released" || result.outcome === "requeued" || result.outcome === "already-released";
      const receipt = released
        ? await enqueueAdditionalCaptureReceiptOperation(plan.paymentIntentId, { keptLateCapture: true, requireUnpaidChangeInvoice: true })
        : null;
      // A dashboard refund taken before the keep found no receipt then.
      await creditBackLateCaptureRefunds(plan.paymentIntentId);
      if (result.queueOperationIds.length > 0 || receipt?.outcome === "queued" || plan.receiptQueueOperationId) {
        await kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 });
      }
      return;
    }
    if ((plan.kind === "kept-invoice-queued" || plan.kind === "receipt-queued") && plan.queueOperationId) {
      await kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 });
    }
  } catch (err) {
    logger.error(
      { err, plan },
      "Failed to finish recording a kept late capture in Xero; a retired change invoice re-queued with the keep stays queued for the outbox with its receipt, and a waiting one is released by the reaper",
    );
  }
}

/**
 * #5220: the officer's email for a retired change invoice the keep refused
 * and stamped `STALE_WAITING_PAYMENT_CAPTURED`. After the commit, by the keep
 * and by the repair tool's run of the same decision; never throws. A crash
 * before it leaves the stamp without the email (#4382's stated limit).
 * Returns what the send did, `null` where the plan stamped nothing (#5312):
 * the repair tool's report says whether an officer was emailed.
 */
export async function alertKeptCaptureRefusal(plan: KeptLateCaptureXeroPlan): Promise<AdminAlertSendOutcome | null> {
  if (plan.kind !== "change-payment" || !plan.refusalAlert) return null;
  try {
    return await alertInvoiceNotIssuedOnCapture(plan.refusalAlert);
  } catch (err) {
    logger.error({ err, plan }, "Failed to alert an officer to a kept late card payment's retired change invoice");
    return "undelivered";
  }
}
