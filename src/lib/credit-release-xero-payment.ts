import "server-only";

import { PaymentSource, PaymentStatus, PaymentTransactionKind, type Prisma } from "@prisma/client";
import { storedShortBookingId } from "@/lib/booking-reference";

import {
  creditReleaseShareOverlaps,
  GAP_SEND_STATE_SELECT,
  gapPaymentMayBeInXero,
  readRecordedByPrimaryOrGap,
} from "@/lib/additional-capture-recorder";
import { GAP_COVERED_INTENTS_KEY, isPrimaryInvoiceGapPayload, unpaidPrimaryInvoiceGapPayload } from "@/lib/additional-capture-receipt-payload";
import { claimAlertCooldown } from "@/lib/alert-cooldown";
import { createAuditLog } from "@/lib/audit";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import {
  readCreditReleaseCaptureShare,
  readCreditReleaseLateCaptureReading,
  type CreditReleaseCaptureShare,
} from "@/lib/credit-release-capture-share";
import {
  CREDIT_RELEASE_PAYMENT_LOCAL_MODEL,
  CREDIT_RELEASE_PAYMENT_ROLE,
  creditReleaseLinkedCents,
  creditReleaseReceiptInvoiceId,
  readCreditReleasePaymentLinks,
  type CreditReleasePaymentLinkMetadata,
} from "@/lib/credit-release-payment-link";
import {
  creditReleaseShareFromPlan,
  ledgerRowsAsCaptured,
  planCreditReleasePayments,
  type AskLedgerRow,
  type CreditReleasePaymentItem,
} from "@/lib/credit-release-payment-plan";
import { sendAdminXeroSyncErrorAlert } from "@/lib/email";
import { answerKeptLateCaptureRefunds } from "@/lib/kept-late-capture-change-receipt";
import { findCapturesLandedAfterCancellationOnBooking } from "@/lib/late-capture-landed-after";
import { findLateCapturePaymentIntents } from "@/lib/late-capture-xero-receipt";
import logger from "@/lib/logger";
import { ownRunningClaim } from "@/lib/xero-operation-outcome-guard";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { isCapturedTransactionStatus } from "@/lib/payment-transaction-status";
import {
  CREDIT_RELEASE_ASK_REASON,
} from "@/lib/credit-release-ask-keys";
import { CARD_REFUND_PAID_ANOTHER_WAY_TASK_WHERE } from "@/lib/manual-refund-task-settlement-rules";
import { prisma } from "@/lib/prisma";
import { readStripeCaptureDocumentDate } from "@/lib/stripe-capture-date";
import { createXeroPaymentForInvoice } from "@/lib/xero-invoice-payments";
import { asRecord } from "@/lib/xero-json";
import { readPrimaryInvoiceFeeAtLink } from "@/lib/xero-primary-invoice-gap-anchors";
import {
  openBalanceCents,
  readXeroInvoiceBalance,
  type XeroInvoiceBalanceReader,
} from "@/lib/xero-invoice-balance";
import { buildXeroIdempotencyKey, sanitizeForJson } from "@/lib/xero-sync";

/**
 * THE CARD PAYMENT FOR RELEASED CREDIT, RECORDED IN XERO (#4253, `INV-ADDPAY-045`).
 *
 * Owner decision (D1): the money the member pays by card for credit released after
 * a Xero offset is recorded as a payment on the booking's EXISTING invoice, from
 * the Stripe account, dated the day Stripe took it - never a second invoice. That
 * is what makes Xero's receivable and the member's card agree.
 *
 * It is a SWEEP, not a queue row, on purpose. What is owed is a fact of the ledger
 * (a captured request in a chain that carries a credit-release request), so each
 * run re-derives it (`planCreditReleasePayments`) and the recorded payment's
 * `XeroObjectLink` is the only marker of "done". A payment that fails is simply
 * seen again; the Xero idempotency key makes a repeat harmless; and the retry is
 * bounded, because every failed attempt is an operation row an officer can see.
 *
 * It FAILS CLOSED, and says why in plain English: an invoice Xero no longer shows
 * as open, or one that owes less than the card took, means the member has paid the
 * same money twice (by bank transfer, or against a credit note) and part of the
 * card payment is a refund the club owes. Nothing is recorded and an officer is
 * told, once a day.
 *
 * #4494 (`INV-PAY-139`): ONE RECORDER PER CAPTURE, both orderings. The #3980 gap
 * invoice never pays itself from this sweep's share (`attributeGapCash`), but a
 * gap invoice queued before that fix, or by the previous colour during a
 * cutover, may have. So the sweep holds, with an alert, a payment such a gap
 * invoice may already have taken part of, and waits for one that has not sent
 * ({@link recordOne}); and a gap invoice's send, an officer's Retry and the
 * PARTIAL repair record no payment where a capture it pays from overlaps this
 * sweep's share ({@link unpaidGapPayloadIfOverlapping}). All read outside any
 * transaction and fail closed.
 *
 * #4380 (`INV-ADDPAY-046`, `INV-PAY-110`): A LATE CAPTURE ON A CANCELLED BOOKING
 * is recorded only once the one late-capture decision says Xero owes its
 * receipt (`readLateCaptureDecision`): kept, or its approved refund closed as
 * paid another way - then as it was captured, whatever was refunded since
 * (`readCreditReleaseLateCaptureReading`), so a close that marked it refunded
 * still gets its receipt and its bank note. While a treasurer decides, or
 * while a capture that landed after the cancel has no record yet, it waits;
 * refunded, it is never recorded (`refunded`); where the cancel's clearing
 * note took the booking invoice to nothing owed, its own kept-capture invoice
 * (`KEPT_LATE_CAPTURE_INVOICE`, `keptChangeCaptureRoute`) records it instead
 * (`clearedAtCancel`). None writes anything, alerts anyone or uses up
 * the run's `limit`. A late capture's window runs from its treasurer's
 * decision, not its request. Once one is recorded, any refund of it already
 * taken gets its note (`answerKeptLateCaptureRefunds`), and each run asks
 * that again of every recorded late capture refunded since, so a follow-up
 * lost to a crash is not lost for good. Counts are per request row.
 */

/** A failed recording is retried no sooner than this, and no more than the cap. */
export const CREDIT_RELEASE_PAYMENT_RETRY_AFTER_MS = 60 * 60 * 1000;
export const CREDIT_RELEASE_PAYMENT_MAX_ATTEMPTS = 5;
const ALERT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Requests older than this are no longer live work for the sweep; an officer was told long before. */
export const CREDIT_RELEASE_PAYMENT_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000;
const CREDIT_RELEASE_PAYMENT_CANDIDATES = 500;
/**
 * An attempt that never finished (the process died after Xero may have taken the payment) is
 * replayed under the same Xero key for this long, then held for an officer: past it, Xero's own
 * replay protection is not relied on.
 */
export const CREDIT_RELEASE_PAYMENT_IN_DOUBT_MS = 12 * 60 * 60 * 1000;

export function creditReleasePaymentIdempotencyKey(askRowId: string, invoiceId: string): string {
  return buildXeroIdempotencyKey("payment-transaction", askRowId, "credit-release-payment", invoiceId, "v1");
}

export type CreditReleasePaymentRunResult = {
  recorded: number;
  held: number;
  failed: number;
  waiting: number;
  /** #4380: late captures on a cancelled booking refunded rather than kept, so nothing is recorded for them. */
  refunded: number;
  /**
   * #4380 (`INV-PAY-110`): late captures whose booking invoice the cancel's
   * clearing note took to nothing owed; their own kept-capture invoice
   * (`KEPT_LATE_CAPTURE_INVOICE`) records them.
   */
  clearedAtCancel: number;
};

export type CreditReleasePaymentDeps = {
  readInvoiceBalance: XeroInvoiceBalanceReader;
  createPayment: typeof createXeroPaymentForInvoice;
  captureDate: typeof readStripeCaptureDocumentDate;
};

const PRODUCTION_DEPS: CreditReleasePaymentDeps = {
  readInvoiceBalance: readXeroInvoiceBalance,
  createPayment: createXeroPaymentForInvoice,
  captureDate: readStripeCaptureDocumentDate,
};

async function alertOnce(key: string, bookingId: string, headline: string, detail: string): Promise<void> {
  try {
    if (!(await claimAlertCooldown({ key, windowMs: ALERT_WINDOW_MS }))) return;
    await sendAdminXeroSyncErrorAlert({
      errorType: "CREDIT_RELEASE_PAYMENT",
      operation: `${headline} (booking ${storedShortBookingId(bookingId)})`,
      errorMessage: detail,
      timestamp: new Date(),
    });
  } catch (err) {
    logger.error({ err, key, bookingId }, "Failed to send a credit-release payment alert");
  }
}

/**
 * #4494 (delta review r2-2): what an officer is told about a credit-release
 * payment held behind an unsent gap invoice, by why it is held. One that can
 * still run (queued, or FAILED and replayable, only past the wait) records on
 * its own once sent; one that cannot (marked non-replayable) never will, and
 * resolving it only makes the hold permanent.
 */
export function gapUnsentAlertDetail(gapSend: { operationId: string; rerunnable: boolean }): string {
  const lead = `The member paid by card for credit that was used in Xero, but the booking's extra invoice for its remaining balance (Xero operation ${gapSend.operationId}) names the same card payment and has not been sent. Nothing was recorded.`;
  return gapSend.rerunnable
    ? `${lead} Retry that operation in Xero Operations, or wait for it to send: once it has, this payment is recorded automatically.`
    : `${lead} That operation will not run again, so this payment will not be recorded automatically. Please record the card payment against the booking's invoice by hand. Do not resolve the extra invoice expecting this payment to record itself.`;
}

export async function recordCreditReleasePayments(
  options: { limit?: number; deps?: Partial<CreditReleasePaymentDeps>; now?: Date } = {},
): Promise<CreditReleasePaymentRunResult> {
  const deps = { ...PRODUCTION_DEPS, ...options.deps };
  const now = options.now ?? new Date();
  const result: CreditReleasePaymentRunResult = { recorded: 0, held: 0, failed: 0, waiting: 0, refunded: 0, clearedAtCancel: 0 };

  // Payments with a credit-release request AND a captured card payment, recent enough to be live
  // work: a booking whose request nobody paid, or one recorded long ago, never fills the slice.
  const since = new Date(now.getTime() - CREDIT_RELEASE_PAYMENT_LOOKBACK_MS);
  const ask = { kind: PaymentTransactionKind.ADDITIONAL, reason: CREDIT_RELEASE_ASK_REASON, withdrawnAt: null };
  const card = { kind: PaymentTransactionKind.ADDITIONAL, source: PaymentSource.STRIPE };
  const candidates = await prisma.payment.findMany({
    where: {
      AND: [
        {
          OR: [
            { transactions: { some: { ...ask, createdAt: { gt: since } } } },
            // #4380: a late capture's window runs from its treasurer's decision (or a
            // later close of its refund): its approval task still open, or closed
            // within it, or a paid-another-way close within it. No other task revives an old request.
            {
              transactions: { some: ask },
              manualRefundTasks: {
                some: {
                  OR: [
                    { lateCaptureApprovalIntentId: { not: null }, status: "OPEN" },
                    { lateCaptureApprovalIntentId: { not: null }, completedAt: { gt: since } },
                    { ...CARD_REFUND_PAID_ANOTHER_WAY_TASK_WHERE, completedAt: { gt: since } },
                  ],
                },
              },
            },
          ],
        },
        {
          OR: [
            { transactions: { some: { ...card, status: { in: [PaymentStatus.SUCCEEDED, PaymentStatus.PARTIALLY_REFUNDED] } } } },
            // #4380: a late capture refunded since may still owe its receipt (paid another way).
            {
              transactions: { some: { ...card, status: PaymentStatus.REFUNDED } },
              manualRefundTasks: { some: { lateCaptureApprovalIntentId: { not: null } } },
            },
          ],
        },
      ],
    },
    select: {
      id: true,
      transactions: { where: { reason: CREDIT_RELEASE_ASK_REASON }, orderBy: [...LEDGER_ROWS_OLDEST_FIRST], select: { id: true } },
    },
    orderBy: { createdAt: "asc" },
    take: CREDIT_RELEASE_PAYMENT_CANDIDATES,
  });
  const recordedLinks = await prisma.xeroObjectLink.findMany({
    where: {
      localModel: CREDIT_RELEASE_PAYMENT_LOCAL_MODEL,
      localId: { in: candidates.flatMap((candidate) => candidate.transactions.map((row) => row.id)) },
      role: CREDIT_RELEASE_PAYMENT_ROLE,
      active: true,
    },
    select: { localId: true, metadata: true },
  });
  const done = new Set(recordedLinks.map((link) => link.localId));
  await followUpRecordedLateCaptures(recordedLinks);
  const pending = candidates
    .filter((candidate) => candidate.transactions.some((row) => !done.has(row.id)))
    .map((candidate) => candidate.id);

  // #4380: a payment whose every undone item stood down for a late capture's
  // treasurer used no Xero call, so it does not use up the run's limit.
  const limit = options.limit ?? 25;
  let used = 0;
  for (const paymentId of pending) {
    if (used >= limit) break;
    if (await sweepPayment({ paymentId, done, result, deps, now })) used += 1;
  }
  return result;
}

/** One payment's undone items. True where it did more than stand down (`limit`). */
async function sweepPayment({
  paymentId,
  done,
  result,
  deps,
  now,
}: {
  paymentId: string;
  done: ReadonlySet<string>;
  result: CreditReleasePaymentRunResult;
  deps: CreditReleasePaymentDeps;
  now: Date;
}): Promise<boolean> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    select: {
      bookingId: true,
      xeroInvoiceId: true,
      booking: { select: { status: true } },
      transactions: {
        where: { kind: PaymentTransactionKind.ADDITIONAL },
        orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
        select: {
          id: true,
          source: true,
          status: true,
          reason: true,
          amountCents: true,
          carriedAskCents: true,
          withdrawnAt: true,
          stripePaymentIntentId: true,
        },
      },
    },
  });
  if (!payment) return false;
  let usedSlot = false;
  const rows = payment.transactions as AskLedgerRow[];
  // #4380: each late capture's reading, before the plan: one that still owes
  // its receipt after a refund is planned as it was captured.
  const late = await readSweepLateCaptures(rows, payment.booking?.status ?? null);
  const asCaptured = new Set([...late].filter(([, reading]) => reading.asCaptured).map(([intent]) => intent));
  const plan = planCreditReleasePayments(asCaptured.size > 0 ? ledgerRowsAsCaptured(rows, asCaptured) : rows);
  const unexplained = plan.unexplainedRows.filter((row) => !done.has(row.askRowId));
  const undone = plan.items.filter((item) => !done.has(item.askRowId));
  // #4380: a late capture stands down while a treasurer decides, once refunded,
  // or where the cancel cleared the invoice - held or not, so a partly
  // refunded one alerts nobody until it is kept.
  const standDownOf = (intent: string) => late.get(intent)?.standDown ?? null;
  for (const { askRowId, capturedByIntentId } of unexplained) {
    const stoodDown = standDownOf(capturedByIntentId);
    if (stoodDown) {
      result[stoodDown] += 1;
      continue;
    }
    usedSlot = true;
    result.held += 1;
    await alertOnce(
      `credit-release-payment-unexplained:${askRowId}`,
      payment.bookingId,
      "A card payment for credit used in Xero could not be matched",
      "The member paid by card for credit that was used in Xero, but the booking's payment requests since then could not be matched to it with certainty, so nothing was recorded in Xero. Please record the card payment against the booking's invoice by hand.",
    );
  }
  for (const item of undone) {
    const intent = item.capturedByIntentId;
    const stoodDown = standDownOf(intent);
    if (stoodDown) {
      result[stoodDown] += 1;
      continue;
    }
    usedSlot = true;
    // #4494: this capture's whole credit-release share, read off THIS run's plan
    // by the one fold `readCreditReleaseCaptureShare` uses (`creditReleaseShareFromPlan`).
    const capture = {
      share: creditReleaseShareFromPlan(plan, intent),
      amountCents: payment.transactions.find((row) => row.id === item.capturedByRowId)?.amountCents ?? 0,
    };
    const outcome = await recordOne({ item, capture, payment, deps, now });
    result[outcome] += 1;
    // #4380: a refund of it already taken gets its note now (never throws). The
    // late-capture record is read again: the webhook may have written it meanwhile.
    if (outcome === "recorded" && (late.has(intent) || (await findLateCapturePaymentIntents([intent])).has(intent))) {
      await answerKeptLateCaptureRefunds(intent);
    }
  }
  return usedSlot;
}

type SweepStandDown = "waiting" | "refunded" | "clearedAtCancel";

/**
 * #4380 (`INV-ADDPAY-046`, `INV-PAY-110`): THE LATE CAPTURES AMONG A PAYMENT'S
 * CARD CAPTURES, AND HOW THE SWEEP TREATS EACH. A late capture is one with its
 * record (`findLateCapturePaymentIntents`) or, on a cancelled booking, one
 * that landed after the cancel and has none yet
 * (`findCapturesLandedAfterCancellationOnBooking`): the webhook commits the
 * capture before it raises the treasurer's task, and the sweep waits for that.
 *
 * Each with the one decision every other recorder asks
 * (`readLateCaptureDecision`): a treasurer still deciding, or no record yet,
 * `waiting`; refunded with no receipt owed, `refunded`, never recorded - the
 * money went back. Otherwise Xero owes its receipt, read by the one rule the
 * recorder shares (`readCreditReleaseLateCaptureReading`): the cancel cleared
 * the booking invoice, `clearedAtCancel`, its own kept-capture invoice records it; or
 * refunded since, `asCaptured`; or as it stands. A stand-down writes nothing
 * and alerts nobody, so a later keep, close or reopen is seen by the next run.
 */
async function readSweepLateCaptures(
  rows: readonly AskLedgerRow[],
  bookingStatus: string | null,
): Promise<Map<string, { standDown: SweepStandDown | null; asCaptured: boolean }>> {
  const statusOf = new Map(
    rows.flatMap((row) =>
      row.source === PaymentSource.STRIPE && row.stripePaymentIntentId && isCapturedTransactionStatus(row.status)
        ? [[row.stripePaymentIntentId, row.status] as const]
        : [],
    ),
  );
  const found = new Map<string, { standDown: SweepStandDown | null; asCaptured: boolean }>();
  if (statusOf.size === 0) return found;
  const intents = [...statusOf.keys()];
  const [recorded, landed] = await Promise.all([
    findLateCapturePaymentIntents(intents),
    findCapturesLandedAfterCancellationOnBooking(bookingStatus, intents),
  ]);
  // Imported here, as the capture's own receipt worker does: that module reaches the outbox.
  const { readLateCaptureDecision } = await import("@/lib/xero-supplementary-invoice-late-capture");
  for (const intent of intents) {
    if (!recorded.has(intent)) {
      if (landed.has(intent)) found.set(intent, { standDown: "waiting", asCaptured: false });
      continue;
    }
    const decision = await readLateCaptureDecision({ paymentIntentId: intent, bookingStatus });
    if (decision.state === "awaiting-decision") found.set(intent, { standDown: "waiting", asCaptured: false });
    else if (decision.recordCents === 0) found.set(intent, { standDown: decision.state === "refunded" ? "refunded" : null, asCaptured: false });
    else {
      const reading = await readCreditReleaseLateCaptureReading(intent, statusOf.get(intent) ?? null);
      found.set(intent, {
        standDown: reading === "cleared-at-cancel" ? "clearedAtCancel" : null,
        asCaptured: reading === "as-captured",
      });
    }
  }
  return found;
}

/**
 * #4380 (`INV-ADDPAY-046`): THE FOLLOW-UP, ASKED AGAIN. Of the captures this
 * sweep recorded before this run (its links), each late one refunded since
 * gets `answerKeptLateCaptureRefunds` again: any card refund's note, and a
 * paid-another-way close's waiting bank note. Both are idempotent, so a
 * follow-up lost after the payment reached Xero (a crash) is made up here.
 * Never throws.
 */
async function followUpRecordedLateCaptures(links: ReadonlyArray<{ metadata: unknown }>): Promise<void> {
  const intents = [
    ...new Set(
      links.flatMap((link) => {
        const intent = asRecord(link.metadata)?.paymentIntentId;
        return typeof intent === "string" && intent.length > 0 ? [intent] : [];
      }),
    ),
  ];
  if (intents.length === 0) return;
  try {
    const refunded = await prisma.paymentTransaction.findMany({
      where: { stripePaymentIntentId: { in: intents }, status: { in: [PaymentStatus.REFUNDED, PaymentStatus.PARTIALLY_REFUNDED] } },
      select: { stripePaymentIntentId: true },
    });
    const late = await findLateCapturePaymentIntents(refunded.flatMap((row) => (row.stripePaymentIntentId ? [row.stripePaymentIntentId] : [])));
    for (const intent of late) await answerKeptLateCaptureRefunds(intent);
  } catch (err) {
    logger.error({ err }, "Failed to follow up refunds of late captures the credit-release sweep recorded; the next run asks again");
  }
}

async function recordOne({
  item,
  capture,
  payment,
  deps,
  now,
}: {
  item: CreditReleasePaymentItem;
  /** The capture's whole credit-release share (every item it collected) and its gross amount. */
  capture: { share: CreditReleaseCaptureShare; amountCents: number };
  payment: { bookingId: string; xeroInvoiceId: string | null };
  deps: CreditReleasePaymentDeps;
  now: Date;
}): Promise<"recorded" | "held" | "failed" | "waiting"> {
  const invoiceId = payment.xeroInvoiceId;
  // No invoice to record against yet: the booking's own invoice is raised first, then this runs.
  if (!invoiceId) return "waiting";

  const attempts = await prisma.xeroSyncOperation.findMany({
    where: {
      entityType: "PAYMENT",
      operationType: "CREATE",
      localModel: CREDIT_RELEASE_PAYMENT_LOCAL_MODEL,
      localId: item.askRowId,
      status: "FAILED",
    },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  if (attempts.length >= CREDIT_RELEASE_PAYMENT_MAX_ATTEMPTS) return "failed";
  const last = attempts[0];
  if (last && now.getTime() - last.createdAt.getTime() < CREDIT_RELEASE_PAYMENT_RETRY_AFTER_MS) return "waiting";

  // An attempt that may have reached Xero: the balance below may already be net of it, so it must
  // not be read as "paid twice". Replayed under the same key (Xero returns the original payment),
  // or held for an officer once too old to trust that.
  const inDoubt = await prisma.xeroSyncOperation.findFirst({
    where: {
      entityType: "PAYMENT",
      operationType: "CREATE",
      localModel: CREDIT_RELEASE_PAYMENT_LOCAL_MODEL,
      localId: item.askRowId,
      status: { in: ["PENDING", "RUNNING"] },
    },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true },
  });
  const replayInDoubt = inDoubt !== null && now.getTime() - inDoubt.createdAt.getTime() < CREDIT_RELEASE_PAYMENT_IN_DOUBT_MS;
  if (inDoubt && !replayInDoubt) {
    await alertOnce(
      `credit-release-payment-in-doubt:${item.askRowId}`,
      payment.bookingId,
      "A card payment for credit used in Xero may or may not be recorded",
      "An attempt to record the member's card payment for credit that was used in Xero did not finish, and is too old to retry safely. Please check the booking's invoice in Xero: record the payment by hand if it is missing.",
    );
    return "held";
  }

  // #4494: a gap invoice queued before the fix may pay itself from this capture.
  // What it and the primary recorded, beside the sweep's share, must fit inside
  // what the card took (the reader the receipt's recorder uses). A gap that has
  // not sent is re-checked at its send, so the sweep waits for it, silently,
  // while it can still send; past that an officer is told which row it is.
  const figures = await readPrimaryInvoiceFeeAtLink(payment.bookingId, invoiceId);
  const recorded = await readRecordedByPrimaryOrGap(item.capturedByIntentId, figures?.atLink, prisma, { withGapSendState: { now } });
  if (creditReleaseShareOverlaps(recorded, capture.share, capture.amountCents)) {
    const gapSend = recorded.kind === "primary-invoice" ? undefined : recorded.gapSend;
    if (gapSend && !gapSend.mayBeInXero) {
      if (gapSend.canStillSend) return "waiting";
      await alertOnce(
        `credit-release-payment-gap-unsent:${item.askRowId}`,
        payment.bookingId,
        "A card payment for credit used in Xero is waiting on an unsent invoice",
        gapUnsentAlertDetail(gapSend),
      );
      return "held";
    }
    await alertOnce(
      `credit-release-payment-gap-overlap:${item.askRowId}`,
      payment.bookingId,
      "A card payment for credit used in Xero was not recorded",
      "The member paid by card for credit that was used in Xero, but the booking's extra invoice for its remaining balance has recorded, or may have recorded, part of the same card payment. Nothing was recorded here, so the payment is not counted twice. Please check both invoices in Xero, and record against the booking's invoice only what is not already there.",
    );
    return "held";
  }

  let dueCents: number | null = null;
  if (!replayInDoubt) {
    try {
      dueCents = openBalanceCents(await deps.readInvoiceBalance(invoiceId));
    } catch (err) {
      logger.warn({ err, askRowId: item.askRowId }, "Could not read the booking's Xero invoice to record a credit-release payment; will retry");
      return "waiting";
    }
  }
  if (!replayInDoubt && (dueCents === null || dueCents < item.ownCents)) {
    await alertOnce(
      `credit-release-payment-overpaid:${item.askRowId}`,
      payment.bookingId,
      "A card payment for credit used in Xero was not recorded",
      "The member paid by card for credit that was used in Xero, but Xero no longer shows that much owing on the booking's invoice (it may have been paid another way). Nothing was recorded in Xero. Please check the invoice and refund the card payment if the money was paid twice.",
    );
    return "held";
  }

  const zone = await readClubTimeZoneOutsideRequest();
  const date = (await deps.captureDate(item.capturedByIntentId, zone)) ?? undefined;
  try {
    const paymentId = await deps.createPayment({
      localModel: CREDIT_RELEASE_PAYMENT_LOCAL_MODEL,
      localId: item.askRowId,
      invoiceId,
      amountCents: item.ownCents,
      idempotencyKey: creditReleasePaymentIdempotencyKey(item.askRowId, invoiceId),
      reference: `Stripe ${item.capturedByIntentId}`,
      role: CREDIT_RELEASE_PAYMENT_ROLE,
      // #4380: a link from this release on - its card refunds get their own notes (the cut-over).
      metadata: {
        invoiceId,
        amountCents: item.ownCents,
        paymentIntentId: item.capturedByIntentId,
        notesRefunds: true,
      } satisfies CreditReleasePaymentLinkMetadata,
      ...(date ? { date } : {}),
    });
    await createAuditLog({
      action: "xero.credit_release_payment.recorded",
      targetId: payment.bookingId,
      entityType: "Booking",
      entityId: payment.bookingId,
      category: "xero",
      severity: "info",
      outcome: "success",
      summary: "A card payment for credit used in Xero was recorded against the booking's invoice",
      metadata: { askRowId: item.askRowId, amountCents: item.ownCents, xeroPaymentId: paymentId, paymentIntentId: item.capturedByIntentId },
    });
    return "recorded";
  } catch (err) {
    logger.error({ err, askRowId: item.askRowId }, "Failed to record a credit-release card payment in Xero; it is retried");
    if (attempts.length + 1 >= CREDIT_RELEASE_PAYMENT_MAX_ATTEMPTS) {
      await alertOnce(
        `credit-release-payment-failed:${item.askRowId}`,
        payment.bookingId,
        "A card payment for credit used in Xero could not be recorded",
        "The member's card payment for credit that was used in Xero could not be recorded in Xero after several tries. Please record it against the booking's invoice by hand.",
      );
    }
    return "failed";
  }
}

/**
 * #4493 (`INV-ADDPAY-046`): the booking invoice a credit-release capture was
 * recorded against. The newest active `CREDIT_RELEASE_PAYMENT` link the sweep
 * wrote for this intent, the same link {@link gapPaymentOverlapsCreditRelease}
 * reads. Null when the sweep has not recorded the capture. Reads only, on the
 * caller's client where it passes one (#4322).
 */
export async function readCreditReleaseReceiptInvoiceId(paymentIntentId: string, db: Pick<Prisma.TransactionClient, "xeroObjectLink"> = prisma): Promise<string | null> {
  return creditReleaseReceiptInvoiceId(await readCreditReleasePaymentLinks(paymentIntentId, db));
}

/**
 * #4494 (`INV-ADDPAY-046`, `INV-PAY-139`): THE GAP INVOICE'S SEND-TIME CHECK.
 * Asked just before a #3980 gap invoice's Stripe payment is sent - by the
 * outbox's send and by an officer's Retry - for a payload queued before the fix
 * or by the previous colour. True where any capture it pays from overlaps this
 * sweep's share of it: the share the ledger gives
 * (`readCreditReleaseCaptureShare`), or what the sweep already recorded (its
 * `CREDIT_RELEASE_PAYMENT` links), whichever is more. The caller then raises the
 * invoice unpaid; an officer is told once a day. Reads only, no lock.
 */
export async function gapPaymentOverlapsCreditRelease(input: {
  operationId: string;
  bookingId: string;
  payload: Record<string, unknown>;
}): Promise<boolean> {
  const intents = input.payload[GAP_COVERED_INTENTS_KEY];
  if (!Array.isArray(intents) || intents.length === 0) return false;
  const booking = await prisma.payment.findUnique({ where: { bookingId: input.bookingId }, select: { xeroInvoiceId: true } });
  const figures = booking?.xeroInvoiceId ? await readPrimaryInvoiceFeeAtLink(input.bookingId, booking.xeroInvoiceId) : null;
  for (const intent of intents) {
    if (typeof intent !== "string") continue;
    const [share, links, capture, recorded] = await Promise.all([
      readCreditReleaseCaptureShare(intent),
      readCreditReleasePaymentLinks(intent),
      prisma.paymentTransaction.findUnique({ where: { stripePaymentIntentId: intent }, select: { amountCents: true } }),
      readRecordedByPrimaryOrGap(intent, figures?.atLink),
    ]);
    const amountCents = capture?.amountCents ?? 0;
    // A link with no recorded figure is read as all of the capture: fail closed.
    const linkedCents = creditReleaseLinkedCents(links, amountCents);
    const swept = { held: share.held, ownCents: Math.max(share.ownCents, linkedCents) };
    if (!creditReleaseShareOverlaps(recorded, swept, amountCents)) continue;
    await alertOnce(
      `credit-release-gap-payment-overlap:${input.operationId}`,
      input.bookingId,
      "A booking's extra Xero invoice did not record a card payment",
      "The booking's extra invoice for its remaining balance would have recorded a card payment the member made for credit used in Xero, which belongs on the booking's own invoice. No payment was recorded on the extra invoice, so the money is not counted twice. An earlier attempt may already have recorded one: please check both invoices in Xero.",
    );
    return true;
  }
  return false;
}

/**
 * #4494 fix round: THE GAP INVOICE'S PAYLOAD TO SEND WITH, where its payment
 * would overlap the sweep's share ({@link gapPaymentOverlapsCreditRelease}):
 * unpaid, naming no capture where its payment provably never reached Xero, or
 * unpaid and still naming its captures where an earlier attempt's may be there
 * (`gapPaymentMayBeInXero`), so the sweep keeps holding. Null: pay as queued.
 * The outbox's send, an officer's Retry and the PARTIAL repair all ask this.
 */
export async function unpaidGapPayloadIfOverlapping(input: {
  operationId: string;
  bookingId: string;
  payload: Record<string, unknown>;
}): Promise<Record<string, unknown> | null> {
  if (!isPrimaryInvoiceGapPayload(input.payload) || input.payload.recordPayment === false) return null;
  if (!(await gapPaymentOverlapsCreditRelease(input))) return null;
  const row = await prisma.xeroSyncOperation.findUnique({ where: { id: input.operationId }, select: GAP_SEND_STATE_SELECT });
  // No row to read is not proof it never sent: keep the captures named.
  const keepCoverage = row ? await gapPaymentMayBeInXero(row) : true;
  return unpaidPrimaryInvoiceGapPayload(input.payload, { keepCoverage });
}

/**
 * #4494 fix round: an officer's repair of a PARTIAL gap invoice - the invoice
 * in Xero, its payment not recorded - records no payment where it would
 * overlap the sweep's share. The unpaid payload, still naming its captures (a
 * payment call that errored may have landed), is written under the repair's
 * claim, and the repair closes with the reason. A gap payload already unpaid
 * is skipped without asking again (d-2: the write and the close are separate,
 * so a failed close leaves that decision behind). Null: repair as before.
 *
 * ALP-1119: `queuedRow` is the row the invoice was queued on, where an
 * officer's Retry raised it on a new one. The question is asked of that row and
 * the decision written there: a gap payload on the retried row too would read
 * as a second gap invoice (`supplementaryBilledCents`).
 */
export async function skipPartialGapRepairPayment(
  operation: { id: string; localModel: string | null; requestPayload: unknown },
  claim: { id: string; startedAt: Date | null },
  queuedRow: { id: string; requestPayload: unknown } = operation,
): Promise<{ paymentOutcome: Record<string, unknown>; message: string } | null> {
  const payload = asRecord(queuedRow.requestPayload);
  const own = queuedRow.id === operation.id;
  const bookingId = payload?.bookingId;
  if (operation.localModel !== "BookingModification" || !payload || typeof bookingId !== "string") return null;
  // Delta review d-2: a gap payload already set unpaid is a decision made (by an
  // earlier repair whose close failed, or at its queue): never paid, never re-asked.
  // Another row's request that records no payment is a decision too, a gap's or not (ALP-1119).
  const gap = isPrimaryInvoiceGapPayload(payload);
  const decided = (gap || !own) && payload.recordPayment === false;
  if (!decided) {
    const unpaid = await unpaidGapPayloadIfOverlapping({ operationId: queuedRow.id, bookingId, payload });
    if (!unpaid) return null;
    await prisma.xeroSyncOperation.updateMany({
      where: own ? { id: claim.id, ...ownRunningClaim(claim) } : { id: queuedRow.id, status: "FAILED" },
      data: { requestPayload: sanitizeForJson(unpaid) },
    });
  }
  if (!gap) {
    const unpaidReason = "Not recorded: the request this invoice was first queued with records no card payment.";
    return {
      paymentOutcome: { payment: null, paymentSkipped: true, paymentSkipReason: unpaidReason },
      message: `Closed without recording a payment. ${unpaidReason} Please check the invoice in Xero.`,
    };
  }
  const reason =
    "Not recorded: the card payment this extra invoice would record is the member's payment for credit used in Xero, which belongs on the booking's own invoice.";
  return {
    paymentOutcome: { payment: null, paymentSkipped: true, paymentSkipReason: reason },
    message: `Closed without recording a payment. ${reason} Please check both invoices in Xero.`,
  };
}
