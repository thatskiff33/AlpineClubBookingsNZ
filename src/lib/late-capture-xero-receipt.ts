import { ManualRefundTaskStatus, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { KEPT_LATE_CAPTURE_INVOICE_ROLE, xeroCreateCallAttempted } from "@/lib/late-capture-kept-xero-rules";
import { asRecord } from "@/lib/xero-json";
import { readAdditionalCaptureReceiptLinkedInvoiceId } from "@/lib/additional-capture-receipt-link";
import {
  readAdditionalCaptureReceiptPayload,
  receiptUnrecordedCents,
  type AdditionalCaptureReceiptPlan,
  XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE,
} from "@/lib/additional-capture-receipt-payload";
import logger from "@/lib/logger";
import { readCreditReleaseCaptureShareAsSwept } from "@/lib/credit-release-capture-share";
import {
  creditReleaseLinkedCents,
  creditReleaseReceiptInvoiceId,
  readCreditReleasePaymentLinks,
} from "@/lib/credit-release-payment-link";
import { automaticCancelledBookingRefundTaskReasons } from "@/lib/deleted-booking-modification-payment";
import { readKeptLateCaptureInvoicePayload } from "@/lib/kept-late-capture-invoice-payload";
import { readLateCaptureRecordedElsewhere, type RecordedElsewhereStore } from "@/lib/late-capture-recorded-elsewhere";
import {
  XERO_OUTBOX_KEPT_LATE_CAPTURE_INVOICE_TYPE,
  XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE,
} from "@/lib/xero-operation-outbox-payload";

type ReceiptStore = Pick<
  Prisma.TransactionClient,
  "manualRefundTask" | "paymentTransaction" | "xeroObjectLink" | "xeroSyncOperation" | "paymentRecoveryOperation" | "cardRefundDashboardAnswer"
>;

/** #4381: the paid-another-way verdict also reads which other document records a change capture. */
export type PaidAnotherWayReceiptStore = ReceiptStore & RecordedElsewhereStore;

/**
 * WAS THIS LATE CAPTURE EVER RECORDED IN XERO, AND BY WHOM? (#3635 review F2,
 * round-3 R1/R5, orchestrator decision 29 Sep 2026.) Only a refund of money the
 * APP recorded in Xero gets an automatic refund credit note - the note is
 * settled by a Stripe-account refund payment, so one for a capture Xero never
 * received would take money out of the Stripe account that was never put in.
 *
 * Asked of the capture's OWN invoice rows, never of `payment.xeroInvoiceId`:
 * for a late capture that is the booking's pre-cancel invoice, which the cancel
 * has already cleared with its own note. Three answers:
 *  - `recorded`: its kept-capture invoice is in Xero (the task's active link),
 *    or its change's supplementary invoice was released for this intent
 *    (queued, sending or sent - the rule
 *    `hasReleasedXeroSupplementaryInvoiceOperationsForPaymentIntent` applied
 *    before #3635). `invoiceId` is the document a refund note names; null
 *    while the released invoice has not reached Xero yet, and then
 *    `invoiceFailed` (#3924 round 9) says its row FAILED - nothing sends it
 *    until an officer retries it - rather than being queued or sending, and
 *    `invoiceMayBeInXero` (round 10) that the failed row attempted
 *    `createInvoices` (`xeroCreateCallAttempted`), so Xero may hold it and an
 *    officer checks Xero before retrying. A kept row still queued or sending
 *    is not yet a receipt: its worker credits back any refund once it has
 *    sent (`createXeroKeptLateCaptureInvoice`).
 *  - `resolved-by-hand`: an officer resolved its row (`INV-INT-025`). The app
 *    raises no note for its refunds - the officer records those by hand too,
 *    and the repair tool says so.
 *  - `none`: nothing in Xero; a refund of it needs no note.
 *
 * #4324 (`INV-PAY-144`): a kept change capture whose primary invoice bills its
 * change is recorded by its own receipt (`ADDITIONAL_CAPTURE_RECEIPT`), a
 * payment on that invoice: `recorded` naming the invoice its payment link
 * records, or with no id while a row that stored its decision has not linked
 * one (FAILED: `invoiceFailed` and `invoiceMayBeInXero`, since the decision is
 * stored before the Xero call). One resolved by hand is `resolved-by-hand`. A
 * row still undecided is not yet a receipt: its worker credits back any
 * refund once it has recorded.
 *
 * TWO VERDICTS, ONE BODY (#3924 round 11). `readLateCaptureXeroReceipt` is the
 * verdict every card-refund path reads - the refund note's eligible cash
 * (`resolveRefundNoteEligibleCash`), the card note itself
 * (`createXeroCreditNote`), the late-capture refund repair
 * (`recordAndNoteRepairedLateCaptureRefunds`) and the card-note gap
 * (`readRefundCreditNoteGap`) - and a resolved row is
 * `resolved-by-hand` there, as before #3924.
 * `readPaidAnotherWayLateCaptureXeroReceipt` is the verdict of a refund
 * closed as paid another way only: the close's plan, its note step (the
 * receipt's worker and the nightly credit check), and the repair tool's
 * finding. There a receipt is recorded against the invoice Xero holds
 * wherever the app knows its id (round 10): a row an officer resolved AFTER
 * the app had sent it (its `xeroObjectId`), or a released change's active
 * `SUPPLEMENTARY_INVOICE` link (`findActiveSupplementaryInvoiceLink`), since
 * that invoice is the app's own document in Xero. Both run `readReceipt`, so
 * they differ only where `widenToKnownInvoice` says.
 *
 * #4381 (owner decision 28 Nov 2026 on #4381, `INV-PAY-144`): the
 * paid-another-way verdict only, where nothing above answers - a change
 * capture another writer records: `recorded` against the one invoice in Xero
 * that records the whole capture (`readLateCaptureRecordedElsewhere`: the
 * booking's primary invoice that recorded it when linked, or a supplementary
 * invoice covering the change without naming the payment), for the gross
 * capture, with `recordedElsewhere`. The close's note credits that invoice.
 * The card verdict never reads it: the capture's card refunds keep their own
 * path.
 *
 * #4380 (`INV-ADDPAY-046`): where none of the capture's own records answers
 * (kept invoice, own receipt, released change, resolved by hand), the
 * credit-release sweep's payment on the booking invoice is the receipt: its
 * active `CREDIT_RELEASE_PAYMENT` links (`readCreditReleasePaymentLinks`),
 * `recorded` naming the newest link's invoice, for the cents they record
 * capped at the gross capture (a link with no figure counts for none). In
 * both verdicts, with or without an approval task; the paid-another-way verdict
 * only where the links record the whole capture, so a capture split with
 * another writer still gets its own receipt for the rest. Only links written
 * since the cut-over count; a capture with only older ones is
 * `resolved-by-hand` (`sweptBeforeCutover`), so no note credits a refund an
 * officer may already have recorded by hand ({@link readSweptReceipt}).
 *
 * HOW MUCH IS RECORDED (#4383, `INV-PAY-110`). A `recorded` answer carries
 * `recordedCents`, the cents of the capture Xero holds. The capture's own
 * receipt is capped at its invoices' room (`INV-PAY-139`), so it can record
 * part of a capture: there it is the gross capture less the part its stored
 * plan put on no invoice (`receiptUnrecordedCents`, every planned leg counted
 * whether linked yet or not; the stated limit is a split receipt an older
 * release completed with only its first leg, which the repair tool's dry run
 * names). That plan, and a kept-capture invoice's figure, are net of the
 * credit-release sweep's ledger share, so that share counts only once the
 * sweep's links record it (#4380): the figure less the share plus the linked
 * cents, within 0..gross (`sweepShareLeftOutOf`: never the live share, which
 * a refund - the very one being sized - turns to none). The sweep's own
 * payment records its linked cents; every other recorder holds the gross
 * capture. Null only where the capture's `PaymentTransaction`
 * is missing: nothing caps it, as before #4383. Every refund-note sizing caps
 * at it through `lateCaptureNotableRefundCents`, never by reading the field
 * itself.
 */
export type LateCaptureXeroReceipt =
  | { kind: "none" }
  | {
      kind: "resolved-by-hand";
      /** #4380: the credit-release sweep recorded it before its card refunds were noted (`readSweptReceipt`). */
      sweptBeforeCutover?: true;
    }
  | {
      kind: "recorded";
      invoiceId: string | null;
      recordedCents: number | null;
      invoiceFailed?: true;
      invoiceMayBeInXero?: true;
      /** #4381: another writer's invoice records the whole capture (paid-another-way verdict only). */
      recordedElsewhere?: true;
    };

type RecordedAt = Omit<Extract<LateCaptureXeroReceipt, { kind: "recorded" }>, "kind" | "recordedCents" | "recordedElsewhere">;

/**
 * #4383: of a capture's refunds, the cents a refund note may answer - what
 * was refunded, capped at what the receipt recorded; none without a receipt
 * the app recorded. The one spelling of the cap (`INV-SSOT`): the eligible
 * cash, the note's ask and the unnoted-refund reader all read it.
 */
export function lateCaptureNotableRefundCents(receipt: LateCaptureXeroReceipt, refundedCents: number): number {
  if (receipt.kind !== "recorded") return 0;
  const refunded = Math.max(0, refundedCents);
  return receipt.recordedCents === null ? refunded : Math.min(refunded, receipt.recordedCents);
}

export async function readLateCaptureXeroReceipt(
  paymentIntentId: string,
  store: ReceiptStore = prisma,
): Promise<LateCaptureXeroReceipt> {
  return readReceipt(paymentIntentId, store, null);
}

/** The paid-another-way verdict: a resolved row's or a linked change's invoice is recorded (see above). */
export async function readPaidAnotherWayLateCaptureXeroReceipt(
  paymentIntentId: string,
  store: PaidAnotherWayReceiptStore = prisma,
): Promise<LateCaptureXeroReceipt> {
  return readReceipt(paymentIntentId, store, store);
}

/** `widened`: the paid-another-way verdict's store, or null for the card verdict. */
async function readReceipt(
  paymentIntentId: string,
  store: ReceiptStore,
  widened: PaidAnotherWayReceiptStore | null,
): Promise<LateCaptureXeroReceipt> {
  const widenToKnownInvoice = widened !== null;
  let gross: Promise<number | null> | undefined;
  const grossCents = () => (gross ??= readGrossCaptureCents(paymentIntentId, store));
  const recorded = async (at: RecordedAt): Promise<LateCaptureXeroReceipt> => ({
    kind: "recorded",
    ...at,
    recordedCents: await grossCents(),
  });
  // #4380: the kept-capture invoice bills the capture net of what other writers
  // record, the sweep's share among them; that share counts once its links record it.
  const keptRecorded = async (invoiceId: string, keptCents: unknown): Promise<LateCaptureXeroReceipt> => {
    const gross = await grossCents();
    if (gross === null || typeof keptCents !== "number" || !Number.isInteger(keptCents) || keptCents < 0) {
      return { kind: "recorded", invoiceId, recordedCents: gross };
    }
    const recordedCents = await recordedBesideSweepShare(paymentIntentId, store, gross, {
      figureCents: gross,
      leftOutCents: gross - keptCents,
    });
    return { kind: "recorded", invoiceId, recordedCents };
  };
  const task = await store.manualRefundTask.findUnique({
    where: { lateCaptureApprovalIntentId: paymentIntentId },
    select: { id: true },
  });
  let resolvedByHand = false;
  if (task) {
    const kept = await store.xeroObjectLink.findFirst({
      where: {
        localModel: "ManualRefundTask",
        localId: task.id,
        xeroObjectType: "INVOICE",
        role: KEPT_LATE_CAPTURE_INVOICE_ROLE,
        active: true,
      },
      select: { xeroObjectId: true, metadata: true },
    });
    if (kept) return keptRecorded(kept.xeroObjectId, asRecord(kept.metadata)?.amountCents);
    const resolvedKept = await store.xeroSyncOperation.findMany({
      where: {
        direction: "OUTBOUND",
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "ManualRefundTask",
        localId: task.id,
        queueType: XERO_OUTBOX_KEPT_LATE_CAPTURE_INVOICE_TYPE,
        status: { not: "CANCELLED" },
        manuallyResolvedAt: { not: null },
      },
      select: { xeroObjectId: true, requestPayload: true },
    });
    // Paid another way only: resolved after the app had sent it.
    const keptSent = widenToKnownInvoice ? resolvedKept.find((row) => row.xeroObjectId) : undefined;
    if (keptSent?.xeroObjectId) {
      return keptRecorded(keptSent.xeroObjectId, readKeptLateCaptureInvoicePayload(keptSent.requestPayload)?.capturedCents);
    }
    resolvedByHand = resolvedKept.length > 0;
  }
  const receipt = await readKeptCaptureReceipt(paymentIntentId, store, grossCents);
  if (receipt.kind === "recorded") return receipt;
  resolvedByHand ||= receipt.kind === "resolved-by-hand";
  const released = await store.xeroSyncOperation.findMany({
    where: {
      direction: "OUTBOUND",
      entityType: "INVOICE",
      operationType: "CREATE",
      queueType: XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE,
      status: { notIn: ["WAITING_PAYMENT", "CANCELLED"] },
      requestPayload: { path: ["paymentIntentId"], equals: paymentIntentId },
    },
    select: {
      status: true,
      xeroObjectId: true,
      manuallyResolvedAt: true,
      localModel: true,
      localId: true,
      requestPayload: true,
    },
  });
  const live = released.filter((row) => !row.manuallyResolvedAt && !(["SUCCEEDED", "SKIPPED"].includes(row.status) && !row.xeroObjectId));
  const sent =
    live.find((row) => row.xeroObjectId) ??
    (widenToKnownInvoice ? released.find((row) => row.xeroObjectId) : undefined);
  if (sent?.xeroObjectId) return recorded({ invoiceId: sent.xeroObjectId });
  // Paid another way only: a change whose invoice is linked in Xero though
  // its row FAILED after the link (or was resolved by hand after it).
  const linked = widenToKnownInvoice ? await findActiveSupplementaryInvoiceLink(released, store) : null;
  if (linked) return recorded({ invoiceId: linked });
  if (live.length > 0) {
    if (!live.every((row) => row.status === "FAILED")) return recorded({ invoiceId: null });
    return live.some((row) => xeroCreateCallAttempted(row.requestPayload))
      ? recorded({ invoiceId: null, invoiceFailed: true, invoiceMayBeInXero: true })
      : recorded({ invoiceId: null, invoiceFailed: true });
  }
  if (resolvedByHand || released.some((row) => row.manuallyResolvedAt)) return { kind: "resolved-by-hand" };
  // #4380: the credit-release sweep's payment on the booking invoice, with or without a task.
  const swept = await readSweptReceipt(paymentIntentId, store, grossCents, { wholeOnly: widenToKnownInvoice });
  if (swept) return swept;
  // #4381: paid another way only, and only for a capture with its approval task.
  if (widened && task) {
    const elsewhere = await readLateCaptureRecordedElsewhere(widened, paymentIntentId);
    if (elsewhere.kind === "document") {
      return { kind: "recorded", invoiceId: elsewhere.invoiceId, recordedCents: elsewhere.recordedCents, recordedElsewhere: true };
    }
  }
  return { kind: "none" };
}

/**
 * #4324: the capture's own receipt (`ADDITIONAL_CAPTURE_RECEIPT`), as the
 * verdict above reads it: its payment link on the capture's
 * `PaymentTransaction` (`readAdditionalCaptureReceiptLinkedInvoiceId`, the one
 * read of it; every receipt row is keyed on that row), else how its rows stand.
 * #4383: recorded for the gross capture less what its plan left for an officer;
 * #4380: with the sweep's ledger share counted only as far as its links record it.
 */
async function readKeptCaptureReceipt(
  paymentIntentId: string,
  store: ReceiptStore,
  grossCents: () => Promise<number | null>,
): Promise<LateCaptureXeroReceipt> {
  const rows = await store.xeroSyncOperation.findMany({
    where: {
      queueType: XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE,
      requestPayload: { path: ["paymentIntentId"], equals: paymentIntentId },
    },
    select: { localId: true, status: true, manuallyResolvedAt: true, requestPayload: true, responsePayload: true },
  });
  const transactionId = rows.find((row) => row.localId)?.localId;
  if (!transactionId) return { kind: "none" };
  const recorded = async (at: RecordedAt): Promise<LateCaptureXeroReceipt> => {
    const gross = await grossCents();
    if (gross === null) return { kind: "recorded", ...at, recordedCents: null };
    // #4380: the receipt's own figure counts the sweep's share its plan left
    // out as recorded; only what the sweep's links record is.
    const plan = planOfReceiptRows(rows);
    const recordedCents = await recordedBesideSweepShare(paymentIntentId, store, gross, {
      figureCents: gross - (plan ? receiptUnrecordedCents(plan) : 0),
      storedShareCents: plan?.creditReleaseCents,
      leftOutCents: plan ? gross - plan.capturedCents : null,
    });
    return { kind: "recorded", ...at, recordedCents };
  };
  const linkedInvoiceId = await readAdditionalCaptureReceiptLinkedInvoiceId(transactionId, store);
  if (linkedInvoiceId) return recorded({ invoiceId: linkedInvoiceId });
  const live = rows.filter((row) => row.status !== "CANCELLED");
  if (live.some((row) => row.manuallyResolvedAt !== null)) return { kind: "resolved-by-hand" };
  const decided = live.filter((row) => asRecord(row.requestPayload)?.plan != null && row.status !== "SUCCEEDED");
  if (decided.length === 0) return { kind: "none" };
  return decided.every((row) => row.status === "FAILED")
    ? recorded({ invoiceId: null, invoiceFailed: true, invoiceMayBeInXero: true })
    : recorded({ invoiceId: null });
}

/**
 * #4380 (`INV-ADDPAY-046`, `INV-PAY-110`): the credit-release sweep's payment
 * for this capture on the booking invoice (`readCreditReleasePaymentLinks`), as
 * a receipt: named by the newest link's invoice, for the cents the links
 * record (a link with no figure counts for none), capped at the gross capture.
 * `wholeOnly` (the paid-another-way verdict): only where the links record the
 * whole capture, so a capture split with another writer keeps its own receipt
 * for the rest. Null without an active link naming an invoice.
 *
 * THE CUT-OVER (A4): only links written since the sweep began noting refunds
 * (`notesRefunds`) are a receipt. Where every link is older, the capture's
 * card refunds were left to an officer before this release and may have been
 * recorded by hand, so the answer is `resolved-by-hand` with
 * `sweptBeforeCutover`: no note is raised, and the repair tool asks the
 * treasurer to check them (`readLateCaptureCardRefundsByHand`).
 */
async function readSweptReceipt(
  paymentIntentId: string,
  store: ReceiptStore,
  grossCents: () => Promise<number | null>,
  { wholeOnly }: { wholeOnly: boolean },
): Promise<LateCaptureXeroReceipt | null> {
  const all = await readCreditReleasePaymentLinks(paymentIntentId, store);
  if (!creditReleaseReceiptInvoiceId(all)) return null;
  const links = all.filter((link) => link.notesRefunds);
  const invoiceId = creditReleaseReceiptInvoiceId(links);
  if (!invoiceId) return { kind: "resolved-by-hand", sweptBeforeCutover: true };
  const gross = await grossCents();
  if (gross === null) return wholeOnly ? null : { kind: "recorded", invoiceId, recordedCents: null };
  const recordedCents = Math.min(gross, creditReleaseLinkedCents(links, 0));
  if (wholeOnly && recordedCents < gross) return null;
  return { kind: "recorded", invoiceId, recordedCents };
}

/**
 * #4383: the capture's own receipt's stored plan, from the first live row
 * whose plan reads - the plan the worker stores on the row before its Xero
 * call, else the copy its completion writes to the response. Null without a
 * readable plan: a receipt that never planned capped nothing.
 */
function planOfReceiptRows(
  rows: ReadonlyArray<{ status: string; requestPayload: unknown; responsePayload: unknown }>,
): AdditionalCaptureReceiptPlan | null {
  for (const row of rows) {
    if (row.status === "CANCELLED") continue;
    const plan =
      readAdditionalCaptureReceiptPayload(row.requestPayload)?.plan ??
      readAdditionalCaptureReceiptPayload({ ...asRecord(row.requestPayload), plan: asRecord(row.responsePayload)?.plan })?.plan;
    if (plan) return plan;
  }
  return null;
}

/**
 * #4380: the cents of the capture Xero holds beside a document whose figure is
 * net of the credit-release sweep's share - the capture's own receipt, or its
 * kept-capture invoice. The one sum both read (`INV-SSOT`): the document's
 * figure (`figureCents`, which counts that share as recorded) less the share it
 * left to the sweep (`sweepShareLeftOutOf`) plus what the sweep's active links
 * record (a link with no figure counts for none), within 0..gross. Every
 * active link counts, from before the cut-over too: the payment it records is
 * in Xero either way, and this sizes what the document beside it records. The
 * cut-over decides only whether the sweep's own payment is a receipt
 * ({@link readSweptReceipt}).
 */
async function recordedBesideSweepShare(
  paymentIntentId: string,
  store: ReceiptStore,
  gross: number,
  document: { figureCents: number; storedShareCents?: number | null; leftOutCents: number | null },
): Promise<number> {
  const [leftToSweep, links] = await Promise.all([
    sweepShareLeftOutOf(document.storedShareCents, document.leftOutCents, paymentIntentId, store),
    readCreditReleasePaymentLinks(paymentIntentId, store),
  ]);
  return Math.min(gross, Math.max(0, document.figureCents - leftToSweep + creditReleaseLinkedCents(links, 0)));
}

/**
 * #4380: the credit-release sweep's share a document recording the capture
 * left out of it - the capture's own receipt, or its kept-capture invoice -
 * which counts as Xero's only once the sweep's links record it. As the plan
 * stored it (`creditReleaseCents`). Otherwise - a plan from before #4380, or a
 * kept-capture invoice, which stores none - the share as the sweep reads it
 * (`readCreditReleaseCaptureShareAsSwept`, as the recorder does: only what
 * the sweep's links record where the cancel cleared the booking invoice, as
 * captured where a refund since still owes the receipt), never more than the document left out of the gross
 * (`leftOutCents`): that bound is 0 where a refund had dropped the share before
 * the document was made, so the document recorded it itself. The stated limit:
 * there, where another writer also records part of it, the bound may take out
 * up to that part, so a note is sized short, never long. Null `leftOutCents`:
 * nothing bounds it.
 */
async function sweepShareLeftOutOf(
  stored: number | undefined | null,
  leftOutCents: number | null,
  paymentIntentId: string,
  store: ReceiptStore,
): Promise<number> {
  if (typeof stored === "number") return stored;
  const share = await readCreditReleaseCaptureShareAsSwept(paymentIntentId, store);
  const ownCents = Math.max(0, share.ownCents);
  return leftOutCents === null ? ownCents : Math.min(ownCents, Math.max(0, leftOutCents));
}

/**
 * #4383: the capture's gross cents, from its `PaymentTransaction` (one row
 * per intent). Null, with a warning, where the row is missing: the receipt's
 * refunds are then noted uncapped, as before #4383.
 */
async function readGrossCaptureCents(paymentIntentId: string, store: ReceiptStore): Promise<number | null> {
  const capture = await store.paymentTransaction.findUnique({
    where: { stripePaymentIntentId: paymentIntentId },
    select: { amountCents: true },
  });
  if (capture) return Math.max(0, capture.amountCents);
  logger.warn({ paymentIntentId }, "A late capture's Xero receipt has no capture row to size it by; its refund notes are not capped");
  return null;
}

/**
 * #3924 round 10: the Xero invoice of a change released for the capture, as
 * its active `SUPPLEMENTARY_INVOICE` link names it - the link
 * `createXeroSupplementaryInvoice` writes on the change (`localModel`,
 * `localId`) once Xero has returned the invoice. Null without one. Round 11:
 * also the change-invoice retry's refusal (`linkedChangeInvoiceRetryRefusal`).
 */
export async function findActiveSupplementaryInvoiceLink(
  rows: readonly { localModel: string | null; localId: string | null }[],
  store: Pick<Prisma.TransactionClient, "xeroObjectLink"> = prisma,
): Promise<string | null> {
  const anchors = rows.filter(
    (row): row is { localModel: string; localId: string } => row.localModel !== null && row.localId !== null,
  );
  if (anchors.length === 0) return null;
  const link = await store.xeroObjectLink.findFirst({
    where: {
      OR: anchors.map((row) => ({ localModel: row.localModel, localId: row.localId })),
      xeroObjectType: "INVOICE",
      role: "SUPPLEMENTARY_INVOICE",
      active: true,
    },
    orderBy: { createdAt: "desc" },
    select: { xeroObjectId: true },
  });
  return link?.xeroObjectId ?? null;
}

/**
 * Which of these payment intents are LATE CAPTURES on a cancelled or deleted
 * booking (#3635 round-3 R1): one a #3639 approval task owns
 * (`lateCaptureApprovalIntentId`), or one the webhook refunded automatically,
 * recorded by the #2760/#2773 row whose frozen `reason` names the intent
 * (`automaticCancelledBookingRefundTaskReasons`). A capture the webhook refunded
 * whose record was lost (a crash, or a write audited
 * `booking.payment.auto_refund_record_failed`) has no row until Stripe's
 * redelivery or the nightly self-heal writes it (#4149,
 * `late-capture-record-recovery.ts`); until then it cannot be told apart here.
 */
export async function findLateCapturePaymentIntents(
  paymentIntentIds: readonly string[],
  store: Pick<Prisma.TransactionClient, "manualRefundTask"> = prisma,
): Promise<Set<string>> {
  return findLateCaptureTaskIntents(paymentIntentIds, store);
}

/**
 * #4149: the intents whose late capture already HAS its record - an approval
 * task in any status, or an automatic-refund row no longer `OPEN` - and which
 * kind. An `OPEN` row under the same `reason` is the confirm route's #2700
 * question, which the automatic refund answers by closing it: while it is still
 * `OPEN` after the refund, the record was lost, so the lost-record recovery
 * treats the capture as unrecorded and the record writer closes the row.
 *
 * `"hand-completed"` is a `COMPLETED` automatic-reason row that carries NO
 * approval marker: the record writer never completes a row, so an operator
 * handed the capture back by hand - beside a refund the late-capture door sent,
 * #2774's residual double payment. The approval-marked row itself is #3639's
 * treasurer task (`holdLateCaptureForTreasurerIfRequired` puts the marker on the
 * confirm route's own `OPEN` row, which the approval completes), so it is
 * `"record"` whatever its status; a SEPARATE unmarked hand-`COMPLETED` row on
 * the same capture still makes it `"hand-completed"`, because the treasurer's
 * refund and an operator's hand-back are then two payments.
 */
export async function findClosedLateCaptureRecords(
  paymentIntentIds: readonly string[],
): Promise<Map<string, "record" | "hand-completed">> {
  const found = new Map<string, "record" | "hand-completed">();
  for (const task of await findLateCaptureTaskRows(paymentIntentIds, prisma)) {
    if (task.approvalIntentId) {
      if (!found.has(task.approvalIntentId)) found.set(task.approvalIntentId, "record");
      continue;
    }
    if (!task.reasonIntentId || task.status === ManualRefundTaskStatus.OPEN) continue;
    if (task.status === ManualRefundTaskStatus.COMPLETED) found.set(task.reasonIntentId, "hand-completed");
    else if (!found.has(task.reasonIntentId)) found.set(task.reasonIntentId, "record");
  }
  return found;
}

async function findLateCaptureTaskIntents(
  paymentIntentIds: readonly string[],
  store: Pick<Prisma.TransactionClient, "manualRefundTask">,
): Promise<Set<string>> {
  const found = new Set<string>();
  for (const task of await findLateCaptureTaskRows(paymentIntentIds, store)) {
    if (task.approvalIntentId) found.add(task.approvalIntentId);
    if (task.reasonIntentId) found.add(task.reasonIntentId);
  }
  return found;
}

/** Every task row naming one of these intents: by approval marker, or by an automatic-refund `reason`. */
async function findLateCaptureTaskRows(
  paymentIntentIds: readonly string[],
  store: Pick<Prisma.TransactionClient, "manualRefundTask">,
): Promise<{ approvalIntentId: string | null; reasonIntentId: string | null; status: ManualRefundTaskStatus }[]> {
  const ids = [...new Set(paymentIntentIds)];
  if (ids.length === 0) return [];
  const byReason = new Map<string, string>();
  for (const id of ids) {
    for (const reason of automaticCancelledBookingRefundTaskReasons(id)) byReason.set(reason, id);
  }
  const tasks = await store.manualRefundTask.findMany({
    where: {
      OR: [
        { lateCaptureApprovalIntentId: { in: ids } },
        { reason: { in: [...byReason.keys()] } },
      ],
    },
    select: { lateCaptureApprovalIntentId: true, reason: true, status: true },
  });
  return (tasks ?? []).map((task) => ({
    approvalIntentId:
      task.lateCaptureApprovalIntentId && ids.includes(task.lateCaptureApprovalIntentId)
        ? task.lateCaptureApprovalIntentId
        : null,
    reasonIntentId: (task.reason ? byReason.get(task.reason) : undefined) ?? null,
    status: task.status,
  }));
}

/**
 * The kept-capture invoice of a payment, when one was sent: the refund note
 * names it as the document it answers (`createXeroCreditNote`).
 */
export async function findKeptLateCaptureInvoiceIdForPayment(
  paymentId: string,
  store: Pick<Prisma.TransactionClient, "manualRefundTask" | "xeroObjectLink"> = prisma,
): Promise<string | null> {
  const tasks = await store.manualRefundTask.findMany({
    where: { paymentId, lateCaptureApprovalIntentId: { not: null } },
    select: { id: true },
  });
  if (tasks.length === 0) return null;
  const link = await store.xeroObjectLink.findFirst({
    where: {
      localModel: "ManualRefundTask",
      localId: { in: tasks.map((task) => task.id) },
      xeroObjectType: "INVOICE",
      role: KEPT_LATE_CAPTURE_INVOICE_ROLE,
      active: true,
    },
    orderBy: { createdAt: "desc" },
    select: { xeroObjectId: true },
  });
  return link?.xeroObjectId ?? null;
}
