import { matchesWhere } from "@/lib/__tests__/support/prisma-where";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatBookingXeroRepairHumanSummary,
  runBookingXeroRepair,
} from "@/lib/xero-booking-repair";
import { buildRetryAction } from "@/lib/xero-booking-repair-findings";
import { applyActionsForPass } from "@/lib/xero-booking-repair-passes";
import { LATE_CAPTURE_REPAIR_OWED_TO_ANOTHER_REFUND_MESSAGE } from "@/lib/late-capture-repair-result-message";
import { applyKeptChangeCaptureRecordAction } from "@/lib/xero-booking-repair-additional-capture";
import { PartialRefundError } from "@/lib/payment-transactions";
import { refundCreditNoteGap } from "@/lib/__tests__/helpers/refund-credit-note-gap";
import { withTimeZoneAsync } from "@/lib/__tests__/helpers/timezone";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { SECOND_INSTRUMENT_SETTLEMENT_CONFLICT_EVENT_KIND } from "@/lib/manual-settlement-reversal-event";
import { unsettledRefundNoteRows } from "@/lib/xero-refund-note-unsettled";
import { modificationNoteWording, readModificationNoteWording } from "@/lib/xero-refund-method";
import { buildAdditionalIntentRecoveryIdempotencyKey, buildEditFinancialReviewChargeReason, buildLateCaptureApprovalRefundRecoveryIdempotencyKey } from "@/lib/payment-recovery-keys";
import { compareLedgerRowsNewestFirst } from "@/lib/payment-ledger-order";
import { cardRefundPaidAnotherWayOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { addKeptChangeCaptureFinding, keptInvoiceBillsChange } from "@/lib/xero-booking-repair-additional-capture";
import type { KeptChangeCaptureRepairEvidence } from "@/lib/xero-booking-repair-kept-change-evidence";
import { CREDIT_RELEASE_ASK_REASON } from "@/lib/credit-release-ask-keys";
import { XERO_PARTIAL_REPAIR_RUNNING_CODE } from "@/lib/xero-stale-operations";
import { REDACTED_SECRET } from "@/lib/redact-sensitive-json";
import { RedactedClearingPlanError } from "@/lib/xero-clearing-allocations";
import * as gapAnchors from "@/lib/xero-primary-invoice-gap-anchors";

// #4324 Codex re-review: the primary invoice's stored figures and its gap
// billing read through the real helpers, which a test may answer directly.
vi.mock("@/lib/xero-primary-invoice-gap-anchors", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-primary-invoice-gap-anchors");
  return {
    ...actual,
    readPrimaryInvoiceFeeAtLink: vi.fn(actual.readPrimaryInvoiceFeeAtLink),
    readPrimaryInvoiceGapBilling: vi.fn(actual.readPrimaryInvoiceGapBilling),
  };
});

// #4220: the early warning's own reads are tested in `xero-credit-note-spent-outside-flag.test.ts`;
// here it answers directly, so these tests see only how the repair reports it.
const spentOutside = vi.hoisted(() => ({ find: vi.fn() }));
vi.mock("@/lib/xero-credit-note-spent-outside-flag", () => ({ findCreditNotesSpentOutsideApp: spentOutside.find }));
beforeEach(() => spentOutside.find.mockResolvedValue([]));

function makeBooking(overrides: Record<string, unknown> = {}) {
  return {
    id: "booking_1",
    memberId: "member_1",
    status: "CONFIRMED",
    checkIn: new Date("2026-06-10T00:00:00Z"),
    checkOut: new Date("2026-06-12T00:00:00Z"),
    totalPriceCents: 10000,
    discountCents: 0,
    finalPriceCents: 10000,
    createdAt: new Date("2026-05-01T00:00:00Z"),
    updatedAt: new Date("2026-05-01T00:00:00Z"),
    member: {
      id: "member_1",
      firstName: "Alice",
      lastName: "Tester",
      email: "alice@example.com",
    },
    payment: {
      id: "payment_1",
      amountCents: 10000,
      stripePaymentIntentId: "pi_123",
      stripePaymentMethodId: "pm_123",
      stripeCustomerId: "cus_123",
      xeroInvoiceId: "inv_primary",
      xeroInvoiceNumber: "INV-001",
      status: "SUCCEEDED",
      refundedAmountCents: 0,
      changeFeeCents: 0,
      additionalPaymentIntentId: null,
      additionalAmountCents: 0,
      additionalPaymentStatus: null,
      xeroRefundCreditNoteId: null,
      creditAppliedCents: 0,
      transactions: [],
      createdAt: new Date("2026-05-01T00:00:00Z"),
      updatedAt: new Date("2026-05-01T00:00:00Z"),
    },
    modifications: [],
    creditsFromCancellation: [],
    ...overrides,
  };
}

function makeOperation(overrides: Record<string, unknown> = {}) {
  return {
    id: "operation_1",
    direction: "OUTBOUND",
    entityType: "INVOICE",
    operationType: "CREATE",
    localModel: "BookingModification",
    localId: "mod_1",
    status: "SUCCEEDED",
    idempotencyKey: null,
    correlationKey: null,
    queueType: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    requestPayload: null,
    responsePayload: null,
    xeroObjectType: "INVOICE",
    xeroObjectId: "inv_1",
    xeroObjectNumber: null,
    xeroObjectUrl: null,
    createdByMemberId: null,
    startedAt: new Date("2026-05-02T00:00:00Z"),
    completedAt: new Date("2026-05-02T00:00:00Z"),
    createdAt: new Date("2026-05-02T00:00:00Z"),
    updatedAt: new Date("2026-05-02T00:00:00Z"),
    replayable: true,
    manuallyResolvedAt: null,
    ...overrides,
  };
}

/**
 * THE PRIMARY INVOICE'S OWN OUTBOX ROW, COMPLETED BEFORE THE EDIT (#3199).
 *
 * Production's ordinary shape, and since #3199 the evidence the supplementary-
 * invoice arm needs before it will offer a one-click fix: the primary invoice
 * is enqueued at confirmation, so it is minted from the booking as it stood
 * BEFORE any later edit and the edit's difference really does need its own
 * invoice. `makeBooking` puts `inv_primary` on the payment, so this row carries
 * the same `xeroObjectId` - that is what joins the two - and completes on
 * 1 May, a day before every modification fixture in this file.
 *
 * Tests that leave it out are asserting the OTHER half of #3199: with no
 * operation history the tool cannot tell which came first, and it reports for
 * manual review rather than billing.
 */
function makePrimaryInvoiceCreateOperation(overrides: Record<string, unknown> = {}) {
  return makeOperation({
    id: "operation_primary_invoice",
    localModel: "Payment",
    localId: "payment_1",
    entityType: "INVOICE",
    operationType: "CREATE",
    status: "SUCCEEDED",
    xeroObjectType: "INVOICE",
    xeroObjectId: "inv_primary",
    startedAt: new Date("2026-05-01T00:00:00Z"),
    completedAt: new Date("2026-05-01T00:00:00Z"),
    createdAt: new Date("2026-05-01T00:00:00Z"),
    updatedAt: new Date("2026-05-01T00:00:00Z"),
    ...overrides,
  });
}

/**
 * #3643: a cancelled booking whose cancel recognised Xero's part payment as
 * the payment's receipt (`PART_PAYMENT_RECOGNISED_REASON`), after the paid
 * path applied the cancellation policy to it.
 */
function recognisedPartPaymentBooking(receiptCents = 5000) {
  return makeBooking({
    status: "CANCELLED",
    payment: {
      ...makeBooking().payment,
      status: "PARTIALLY_REFUNDED",
      stripePaymentIntentId: null,
      transactions: [
        {
          id: "ptx_receipt",
          paymentId: "payment_1",
          kind: "PRIMARY",
          source: "INTERNET_BANKING",
          stripePaymentIntentId: null,
          amountCents: receiptCents,
          refundedAmountCents: receiptCents / 2,
          status: "PARTIALLY_REFUNDED",
          paymentMethodId: null,
          reason: "xero_part_payment_recognised_at_cancel",
          withdrawnAt: null,
          createdAt: new Date("2026-05-03T00:00:00Z"),
          updatedAt: new Date("2026-05-03T00:00:00Z"),
        },
      ],
    },
  });
}

/** #3643: the unpaid-rest clearing note the cancel queued, FAILED by default. */
function restNoteOperation(overrides: Record<string, unknown> = {}) {
  return makeOperation({
    id: "op_rest_note",
    localModel: "Booking",
    localId: "booking_1",
    entityType: "CREDIT_NOTE",
    operationType: "CREATE",
    queueType: "MODIFICATION_CREDIT_NOTE",
    status: "FAILED",
    xeroObjectType: null,
    xeroObjectId: null,
    requestPayload: {
      queueType: "MODIFICATION_CREDIT_NOTE",
      bookingId: "booking_1",
      refundAmountCents: 5000,
      clearsUnpaidInvoice: true,
      clearsUnpaidBalance: true,
    },
    ...overrides,
  });
}

/** A payment-anchored link, active, dated after the cancel. */
function paymentLink(overrides: Record<string, unknown>) {
  return {
    id: "link_payment",
    localModel: "Payment",
    localId: "payment_1",
    xeroObjectNumber: null,
    xeroObjectUrl: null,
    active: true,
    metadata: null,
    createdAt: new Date("2026-05-03T00:00:00Z"),
    updatedAt: new Date("2026-05-03T00:00:00Z"),
    ...overrides,
  };
}

function isCapturedTransactionStatus(status: string) {
  return ["SUCCEEDED", "PARTIALLY_REFUNDED", "REFUNDED"].includes(status);
}

function mapAdditionalSummaryStatus(status: string | null | undefined) {
  if (!status) {
    return null;
  }

  if (status === "FAILED") {
    return "FAILED";
  }

  if (isCapturedTransactionStatus(status)) {
    return "SUCCEEDED";
  }

  return "PENDING";
}

function recomputePaymentSummary(payment: any) {
  const transactions = [...(payment.transactions ?? [])].sort(
    (left, right) =>
      new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime()
  );

  if (transactions.length === 0) {
    return;
  }

  const capturedAmountCents = transactions.reduce((sum, transaction) => {
    return sum + (isCapturedTransactionStatus(transaction.status) ? transaction.amountCents : 0);
  }, 0);
  const refundedAmountCents = transactions.reduce(
    (sum, transaction) => sum + (transaction.refundedAmountCents ?? 0),
    0
  );
  const latestPrimary = [...transactions]
    .reverse()
    .find((transaction) => transaction.kind === "PRIMARY");
  const latestAdditional = [...transactions]
    .reverse()
    .find((transaction) => transaction.kind === "ADDITIONAL");

  payment.refundedAmountCents = refundedAmountCents;
  payment.amountCents = capturedAmountCents > 0 ? capturedAmountCents : payment.amountCents;

  if (capturedAmountCents > 0) {
    if (refundedAmountCents >= capturedAmountCents) {
      payment.status = "REFUNDED";
    } else if (refundedAmountCents > 0) {
      payment.status = "PARTIALLY_REFUNDED";
    } else {
      payment.status = "SUCCEEDED";
    }
  } else if (latestPrimary) {
    payment.status = latestPrimary.status;
  }

  payment.stripePaymentIntentId = latestPrimary?.stripePaymentIntentId ?? null;
  payment.stripePaymentMethodId =
    latestPrimary?.paymentMethodId ?? payment.stripePaymentMethodId;
  payment.additionalPaymentIntentId = latestAdditional?.stripePaymentIntentId ?? null;
  payment.additionalAmountCents = latestAdditional?.amountCents ?? 0;
  payment.additionalPaymentStatus = mapAdditionalSummaryStatus(
    latestAdditional?.status ?? null
  );
}

/** #3924 round 14: a capture's by-hand card refunds - cents alone, or with the share a note sent without a reply may answer. */
type CardByHand = number | { byHandCents: number; mayBeInXeroCents: number; aboveRecordedCents?: number; sweptBeforeCutover?: true };

function createDependencies(state: {
  bookings: any[];
  links?: any[];
  operations?: any[];
  cancellationRefundRecoveryOperations?: any[];
  // #3187: COMPLETED EDIT_FINANCIAL_REVIEW tasks settled as money owed to the
  // club. Empty for every pre-existing test, which is what makes those tests
  // the control for this change.
  editReviewChargeShares?: any[];
  // #3187 fix round: CREATE_ADDITIONAL_PAYMENT_INTENT recovery rows, whatever
  // their status. The loader asks for the open ones only, and the mock below
  // applies that filter itself so a test can prove a terminally FAILED row does
  // NOT hold the repair off.
  editReviewChargeIntentRecoveries?: any[];
  // #3187 fix round: the member paying WHILE the sweep runs. Called from inside
  // the supplementary-invoice enqueue, which is exactly where the real window
  // is - the plan was decided from the loader's snapshot minutes earlier, and
  // the webhook's release finds no operation to release because none exists
  // yet.
  onSupplementaryInvoiceEnqueue?: () => void;
  // #3639 review F3: treasurer-approval tasks, by the capture they own.
  lateCaptureApprovalTasks?: {
    bookingId: string;
    lateCaptureApprovalIntentId: string;
    // #3635: which were kept, the id their invoice anchors on, the capture day.
    id?: string;
    status?: string;
    createdAt?: Date;
  }[];
  // #3924 round 7 (money M2): an approved capture's card refund row, and the
  // record of its close as paid another way.
  lateCaptureApprovalRefunds?: { id: string; idempotencyKey: string }[];
  // #4104 (#4128 review C5): card refunds Stripe failed later, owed by rows of their own.
  failedLaterRows?: { paymentId: string; idempotencyKey: string; allocationPlan: unknown }[];
  // #4103: the refunds already recorded on a payment, which the late-capture
  // repair reads for each slice's key generation.
  paymentRefunds?: { paymentId: string; paymentTransactionId: string | null; amountCents: number; status: string }[];
  paidAnotherWayCloses?: { kind: string; occurrenceKey: string }[];
  // #3924 round 8: where that close's receipt and note stand.
  paidAnotherWayReceipt?: { kind: "none" } | { kind: "resolved-by-hand" } | { kind: "recorded"; invoiceId: string | null };
  paidAnotherWayNoteAsked?: boolean;
  /** #4516 round-3 review 2: how many notes the one note step queued NOW (one, unless a test says otherwise). */
  paidAnotherWayNotesQueuedNow?: number;
  paidAnotherWayReceiptLinks?: Array<"invoice" | "payment">;
  /** #3924 round 9: the close's record, as the receipt state names it. */
  paidAnotherWayCloseRecord?: { id: string; amountCents: number } | null;
  /** #3924 round 11: the capture's refunds less the notes naming it. */
  paidAnotherWayRecordByHandCents?: number;
  /** #3924 round 14: the capture's card refunds a note sent without a reply may answer. */
  paidAnotherWayCardNoteMayBeInXeroCents?: number;
  /**
   * #3924 round 12: by intent, a late capture's card refunds no note will
   * answer; round 14: or, as an object, with those a note sent without a reply
   * may answer.
   */
  lateCaptureCardRefundsByHand?: Record<string, CardByHand>;
  /** #3953: the primary invoice create row carrying its stored link figures. */
  primaryInvoiceFiguresOperation?: { id: string; requestPayload: unknown } | null;
  // #4324: booking changes by id, for a kept change capture's evidence.
  modificationsById?: Record<string, { newData: unknown }>;
  // #3643 F2: the organisation late-cash arm's CANCELLED_BOOKING_HAND_BACK tasks.
  handBackTasks?: { bookingId: string; paymentId: string }[];
  // #4215 (`INV-PAY-118`): refund requests' completed hand-backs, the cash each paid back.
  paidBackRefundRequests?: { paymentId: string; amountCents: number; refundRequestId?: string }[];
  // #3643 (owner decision 28 Sep 2026): DECISION 2 part-payment review tasks.
  partPaymentReviewTasks?: {
    bookingId: string;
    partPaymentReviewPaymentId: string;
    status: "OPEN" | "COMPLETED" | "DISMISSED";
  }[];
  // #3535: MemberCreditNoteAllocation totals per booking (INV-PAY-017's
  // allocation term). Empty for every pre-existing test.
  allocatedAppliedCreditByBookingId?: Record<string, number>;
  // #3836: applied credit with no Xero note stamped, per booking.
  unallocatedAppliedCreditByBookingId?: Record<string, number>;
  // #5204: overpayment cents held on the invoice, per booking, and the slices not simply held or returned.
  heldCashCreditByBookingId?: Record<string, number>;
  cashCreditSlices?: Array<Record<string, any> & { appliedToBookingId: string }>;
}) {
  const links = state.links ?? [];
  const operations = state.operations ?? [];

  const enqueueXeroSupplementaryInvoiceOperation = vi.fn().mockImplementation(async (params: any) => {
    state.onSupplementaryInvoiceEnqueue?.();
    // #3187: the real enqueue's NET GUARD, reproduced here on purpose. A
    // supplementary invoice exists only to bill a positive net
    // (`xero-operation-outbox.ts`), so an action queued with a net of 0 does
    // NOTHING - and a critical finding whose action silently does nothing is
    // the exact failure #3187 exists to avoid. Without this branch the harness
    // would return a queue id for any amount and every test here would pass on
    // an action that could never run in production.
    if (params.priceDiffCents + params.changeFeeCents <= 0) {
      return {
        queueOperationId: null,
        outcome: "none",
        message: "No supplementary invoice is required for this modification.",
      };
    }
    links.push({
      id: `link_${params.bookingModificationId}`,
      localModel: "BookingModification",
      localId: params.bookingModificationId,
      xeroObjectType: "INVOICE",
      xeroObjectId: `inv_${params.bookingModificationId}`,
      xeroObjectNumber: `INV-${params.bookingModificationId}`,
      xeroObjectUrl: null,
      role: "SUPPLEMENTARY_INVOICE",
      active: true,
      metadata: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return {
      queueOperationId: `queue_${params.bookingModificationId}`,
      message: "queued",
    };
  });

  const markPaymentIntentTransactionFailed = vi.fn().mockImplementation(
    async ({ paymentIntentId }: { paymentIntentId: string }) => {
      const booking = state.bookings.find((item) =>
        item.payment?.transactions?.some(
          (transaction: any) =>
            transaction.stripePaymentIntentId === paymentIntentId
        )
      );
      const transaction = booking?.payment?.transactions?.find(
        (item: any) => item.stripePaymentIntentId === paymentIntentId
      );

      if (!transaction || isCapturedTransactionStatus(transaction.status)) {
        return booking?.payment ?? null;
      }

      transaction.status = "FAILED";
      recomputePaymentSummary(booking.payment);
      return booking.payment;
    }
  );

  const refundPaymentTransactions = vi.fn().mockImplementation(
    async ({
      paymentId,
      amountCents,
      allocation,
    }: {
      paymentId: string;
      amountCents: number;
      allocation?: { paymentTransactionId: string; amountCents: number }[];
    }) => {
      const booking = state.bookings.find((item) => item.payment?.id === paymentId);
      if (!booking?.payment) {
        throw new Error("Payment not found");
      }

      let remainingAmountCents = amountCents;
      const refunds: Array<{
        paymentIntentId: string;
        refundId: string;
        amountCents: number;
      }> = [];
      const refundableTransactions = [...(booking.payment.transactions ?? [])]
        .filter((transaction: any) => isCapturedTransactionStatus(transaction.status))
        .filter(
          (transaction: any) =>
            transaction.amountCents - transaction.refundedAmountCents > 0
        )
        .sort(
          (left: any, right: any) =>
            new Date(right.createdAt).getTime() -
            new Date(left.createdAt).getTime()
        );

      // #3639 delta D1: an explicit allocation is executed slice by slice, as
      // the real helper does; only without one is it derived newest-first.
      const plan = allocation
        ? allocation.map((slice) => ({
            transaction: (booking.payment.transactions ?? []).find(
              (t: any) => t.id === slice.paymentTransactionId
            ),
            cap: slice.amountCents,
          }))
        : refundableTransactions.map((transaction: any) => ({ transaction, cap: Infinity }));
      for (const { transaction, cap } of plan) {
        if (remainingAmountCents <= 0) {
          break;
        }
        if (!transaction) throw new Error("allocation names an unknown transaction");

        const refundableAmountCents =
          transaction.amountCents - transaction.refundedAmountCents;
        const refundAmountForTransaction = Math.min(
          remainingAmountCents,
          refundableAmountCents,
          cap
        );

        transaction.refundedAmountCents += refundAmountForTransaction;
        if (transaction.refundedAmountCents >= transaction.amountCents) {
          transaction.status = "REFUNDED";
        } else if (transaction.refundedAmountCents > 0) {
          transaction.status = "PARTIALLY_REFUNDED";
        }

        refunds.push({
          paymentIntentId: transaction.stripePaymentIntentId,
          refundId: `re_${transaction.stripePaymentIntentId}`,
          amountCents: refundAmountForTransaction,
        });
        remainingAmountCents -= refundAmountForTransaction;
      }

      if (remainingAmountCents > 0) {
        throw new Error("Refund amount exceeds captured Stripe payments");
      }

      recomputePaymentSummary(booking.payment);

      return {
        refunds,
        totalRefundedAmountCents: amountCents,
      };
    }
  );

  return {
    prisma: {
      // #3635: the kept-capture enqueue runs on a transaction of its own.
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn({})),
      booking: {
        findMany: vi.fn().mockResolvedValue(state.bookings),
      },
      // #3953: the edits marked as settled against the primary invoice, which
      // its gap invoice's anchors are read from - none unless a test says so.
      bookingModification: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockImplementation(async ({ where }: any) => state.modificationsById?.[where?.id] ?? null),
      },
      xeroObjectLink: {
        // A read naming one role gets that role's links only, as the real query does - here the
        // loader's refund-note read (`refundNoteSetsForPayments`, #4231) and the refund-payment
        // read (`refundPaymentLinkWhere`). The loader's other reads name no role and get every link.
        findMany: vi.fn().mockImplementation(async ({ where }: any = {}) =>
          typeof where?.role === "string" ? links.filter((link: any) => link.role === where.role) : links,
        ),
        // #3953: the change's own supplementary invoice link (`readCaptureRecorder`).
        findFirst: vi.fn().mockImplementation(async ({ where }: any = {}) =>
          links.find((link: any) =>
            link.role === where?.role && link.localModel === where?.localModel && link.localId === where?.localId && link.active,
          ) ?? null,
        ),
      },
      xeroSyncOperation: {
        findMany: vi.fn().mockResolvedValue(operations),
        // #3953: the primary invoice's stored figures (none unless a test says
        // so), and `readCaptureRecorder`'s supplementary-invoice reads, matched
        // as the real queries match them.
        findFirst: vi.fn().mockImplementation(async ({ where }: any = {}) => {
          // The capture's own receipt row, as the keep's reading asks for it (`readKeptCaptureRecord`): the
          // one per capture by its key, whose fixtures name the intent in their payload.
          if (String(where?.correlationKey ?? "").includes("additional-capture-receipt")) {
            return (
              operations.find(
                (op: any) =>
                  op.queueType === "ADDITIONAL_CAPTURE_RECEIPT" &&
                  op.status !== "CANCELLED" &&
                  String(where.correlationKey).includes(String(op.requestPayload?.paymentIntentId)),
              ) ?? null
            );
          }
          if (where?.correlationKey) return state.primaryInvoiceFiguresOperation ?? null;
          const live = operations.filter((op: any) => op.queueType === where?.queueType && op.status !== "CANCELLED");
          if (where?.localId) return live.find((op: any) => op.localModel === where.localModel && op.localId === where.localId) ?? null;
          // The intent naming read (`paymentIntentId`), or the gap-coverage read (`coveredPaymentIntentIds`).
          const intent = where?.requestPayload?.equals ?? where?.requestPayload?.array_contains?.[0];
          const byCoverage = where?.requestPayload?.path?.[0] === "coveredPaymentIntentIds";
          return (
            live.find((op: any) =>
              byCoverage
                ? (op.requestPayload?.coveredPaymentIntentIds ?? []).includes(intent)
                : op.requestPayload?.paymentIntentId === intent,
            ) ?? null
          );
        }),
      },
      // #1491: booking-cancel card-path refund decisions (matched by exact
      // booking_cancel_refund_recovery_<id> keys in the loader).
      paymentRecoveryOperation: {
        // Two callers now, and they must not answer each other's question: the
        // #1491 cancellation arm matches exact booking_cancel_refund_recovery_
        // keys, the #3187 arm matches exact edit-review intent-recovery keys and
        // open statuses only. The mock discriminates the way the real table
        // would rather than returning one list to both.
        findMany: vi.fn().mockImplementation(async ({ where }: any) => {
          // #4104 (#4128 review C5): the unsettled failed-later rows, by key prefix.
          if (where?.idempotencyKey?.startsWith === "card_refund_failed_later_") {
            return (state.failedLaterRows ?? []).filter((row) => (where.paymentId?.in ?? []).includes(row.paymentId));
          }
          // #3924 round 7: the approval refund rows, by their exact keys.
          // #4104: asked as an OR with the failed-later rows on the captures' intents.
          const askedKeys: string[] = where?.idempotencyKey?.in ?? where?.OR?.[0]?.idempotencyKey?.in ?? [];
          if (where?.type === undefined && askedKeys.some((key) => key.startsWith("late_capture_approval_refund"))) {
            return (state.lateCaptureApprovalRefunds ?? []).filter((row) => askedKeys.includes(row.idempotencyKey));
          }
          if (where?.type !== "CREATE_ADDITIONAL_PAYMENT_INTENT") {
            return state.cancellationRefundRecoveryOperations ?? [];
          }

          const keys: string[] = where.idempotencyKey?.in ?? [];
          const statuses: string[] = where.status?.in ?? [];
          return (state.editReviewChargeIntentRecoveries ?? []).filter(
            (operation: any) =>
              keys.includes(operation.idempotencyKey) &&
              statuses.includes(operation.status)
          );
        }),
      },
      memberCreditNoteAllocation: {
        groupBy: vi.fn().mockImplementation(async ({ where }: any) =>
          (where?.appliedToBookingId?.in ?? [])
            .filter((bookingId: string) =>
              bookingId in (state.allocatedAppliedCreditByBookingId ?? {})
            )
            .map((bookingId: string) => ({
              appliedToBookingId: bookingId,
              _sum: { amountCents: state.allocatedAppliedCreditByBookingId![bookingId] },
            }))
        ),
      },
      memberCreditCashAllocation: {
        // #5204: the held overpayment cents (INV-PAY-017's cash term), and the slices the cash-credit findings judge.
        groupBy: vi.fn().mockImplementation(async ({ where }: any) =>
          (where?.appliedToBookingId?.in ?? [])
            .filter((bookingId: string) => bookingId in (state.heldCashCreditByBookingId ?? {}))
            .map((bookingId: string) => ({
              appliedToBookingId: bookingId,
              _sum: { heldCents: state.heldCashCreditByBookingId![bookingId] },
            })),
        ),
        findMany: vi.fn().mockImplementation(async ({ where }: any) =>
          (state.cashCreditSlices ?? []).filter((slice) => (where?.appliedToBookingId?.in ?? []).includes(slice.appliedToBookingId)),
        ),
      },
      memberCredit: {
        groupBy: vi.fn().mockImplementation(async ({ where }: any) =>
          (where?.appliedToBookingId?.in ?? [])
            .filter((bookingId: string) => bookingId in (state.unallocatedAppliedCreditByBookingId ?? {}))
            .map((bookingId: string) => ({
              appliedToBookingId: bookingId,
              _sum: { amountCents: -state.unallocatedAppliedCreditByBookingId![bookingId]! },
            })),
        ),
      },
      // #3187: the settled charge shares a parked booking edit's money lives on.
      manualRefundTask: {
        // #4380: the credit-release share's late-capture reading finds no approval task here,
        // so it reads the ledger as it stands, as before.
        findUnique: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockImplementation(async ({ where }: any) =>
          where?.occurrenceKey?.in
            ? (state.paidAnotherWayCloses ?? []).filter((close) => where.occurrenceKey.in.includes(close.occurrenceKey))
            : where?.OR?.[0]?.occurrenceKey?.startsWith === "refund-request-hand-back:" && where.OR[0].status === "COMPLETED"
            ? (state.paidBackRefundRequests ?? [])
                .filter((task) => where.paymentId.in.includes(task.paymentId))
                .map((task, index) => ({ id: `task_paid_${index}`, status: "COMPLETED", reviewContext: null, paymentId: task.paymentId, amountCents: task.amountCents, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: `refund-request-hand-back:${task.refundRequestId ?? "rr_1"}` }))
            : where?.kind === "CANCELLED_BOOKING_HAND_BACK"
            ? (state.handBackTasks ?? [])
            : where?.partPaymentReviewPaymentId
              ? (state.partPaymentReviewTasks ?? [])
            : where?.lateCaptureApprovalIntentId
              ? (state.lateCaptureApprovalTasks ?? [])
              : (state.editReviewChargeShares ?? []),
        ),
      },
      // #3187 fix round: the FRESH read the apply step takes after queueing a
      // supplementary invoice parked on a PaymentIntent. It answers from the
      // booking's transactions AS THEY STAND NOW rather than from a canned row,
      // which is what lets a test flip a capture mid-sweep and see the tool
      // notice. The query is the booking and the intent; the apply step then
      // asks `isSupplementaryInvoiceChargeRequestRow`, so the mock must hand
      // back the fields that predicate reads.
      paymentRefund: {
        findMany: vi.fn().mockImplementation(async ({ where }: any) =>
          (state.paymentRefunds ?? []).filter((refund) => refund.paymentId === where?.paymentId),
        ),
      },
      paymentTransaction: {
        // #4253: the capture's receipt writer asks how much of a capture the credit-release sweep records.
        findUnique: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
        findFirst: vi.fn().mockImplementation(async ({ where }: any) => {
          const booking = state.bookings.find(
            (item) => item.id === where?.payment?.bookingId
          );
          const rowWhere = { ...(where ?? {}) };
          delete rowWhere.payment;
          const [row] = (booking?.payment?.transactions ?? [])
            .filter((transaction: any) =>
              matchesWhere(
                {
                  ...transaction,
                  reason: transaction.reason ?? null,
                  bookingModificationId: transaction.bookingModificationId ?? null,
                  insertionSeq: transaction.insertionSeq ?? 0,
                },
                rowWhere,
              ),
            )
            .sort(compareLedgerRowsNewestFirst);
          return row
            ? {
                status: row.status,
                amountCents: row.amountCents,
                kind: row.kind,
                source: row.source,
                reason: row.reason ?? null,
                bookingModificationId: row.bookingModificationId ?? null,
              }
            : null;
        }),
      },
      payment: {
        // The keep's reading (`readKeptCaptureRecord`) reads the payment's primary invoice id.
        findUnique: vi.fn().mockImplementation(async ({ where }: any) => {
          const booking = state.bookings.find((item) => item.payment?.id === where?.id);
          return booking?.payment ? { ...booking.payment, bookingId: booking.id } : null;
        }),
        update: vi.fn().mockImplementation(async ({ where, data }: any) => {
          const booking = state.bookings.find((item) => item.payment?.id === where.id);
          if (booking?.payment) {
            booking.payment = {
              ...booking.payment,
              ...data,
            };
          }
          return booking?.payment ?? null;
        }),
      },
    } as unknown as (typeof import("@/lib/prisma"))["prisma"],
    enqueueXeroBookingInvoiceOperation: vi.fn().mockResolvedValue({
      queueOperationId: "queue_booking",
      message: "queued",
    }),
    enqueueXeroBookingInvoiceUpdateOperation: vi.fn().mockResolvedValue({
      queueOperationId: "queue_booking_update",
      message: "queued",
    }),
    enqueueXeroKeptLateCaptureInvoiceOperation: vi.fn().mockResolvedValue({
      queueOperationId: "queue_kept_late_capture",
      message: "queued",
    }),
    enqueueXeroSupplementaryInvoiceOperation,
    enqueueXeroModificationCreditNoteOperation: vi.fn().mockResolvedValue({
      queueOperationId: "queue_credit_note",
      message: "queued",
    }),
    enqueueXeroAccountCreditNoteOperation: vi.fn().mockResolvedValue({
      queueOperationId: "queue_account_credit",
      message: "queued",
    }),
    enqueueXeroRefundCreditNoteOperation: vi.fn().mockResolvedValue({
      queueOperationId: "queue_refund_credit",
      message: "queued",
    }),
    enqueueXeroRefundRequestCreditNoteOperation: vi.fn().mockResolvedValue({
      queueOperationId: "queue_refund_request_credit",
      message: "queued",
    }),
    enqueueXeroAppliedCreditAllocationOperation: vi.fn().mockResolvedValue({
      queueOperationId: "queue_applied_credit_allocation",
      message: "queued",
    }),
    enqueueXeroCreditNoteAllocationOperation: vi.fn().mockResolvedValue({
      queueOperationId: "queue_allocation",
      message: "queued",
    }),
    enqueueXeroSyncOperationRetry: vi.fn().mockResolvedValue({
      queueOperationId: "queue_retry",
      message: "queued retry",
    }),
    // #3187 fix round: the live settlement's own release, injected so a test can
    // see whether the repair pass freed an invoice it parked on an intent that
    // had already been captured.
    releaseXeroSupplementaryInvoiceOperationsForPaymentIntent: vi
      .fn()
      .mockResolvedValue({ released: 1, queueOperationIds: ["queue_released"] }),
    // #3403: the live edit's follow, injected so a waiting repair can be seen
    // to ask for it without taking the carry's locks.
    followSupersededAskInvoicesForIntentSafely: vi.fn().mockResolvedValue(undefined),
    processQueuedXeroOutboxOperations: vi.fn().mockResolvedValue({
      found: 0,
      processed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
    }),
    processQueuedXeroOperationRetries: vi.fn().mockResolvedValue({
      found: 0,
      processed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
    }),
    upsertXeroObjectLink: vi.fn().mockImplementation(async (link: any) => {
      links.push({
        id: `upsert_${link.localModel}_${link.localId}_${link.role}`,
        active: true,
        metadata: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        xeroObjectNumber: null,
        xeroObjectUrl: null,
        ...link,
      });
      return link;
    }),
    // ALP-917: the field backfill's adoption under the Payment row; adopts by default.
    adoptExistingRefundNote: vi.fn().mockResolvedValue("adopted"),
    isXeroConnected: vi.fn().mockResolvedValue(false),
    cancelPaymentIntentIfCancellable: vi.fn().mockResolvedValue(null),
    getPaymentIntent: vi.fn().mockResolvedValue({ status: "canceled" }),
    markPaymentIntentTransactionFailed,
    refundPaymentTransactions,
    // ALP-1052: every late-capture slice fits past what other open card refunds owe, unless a case says otherwise.
    lateCaptureSliceFitsFreeCash: vi.fn().mockResolvedValue(true),
    readOpenCardRefundDebt: vi.fn().mockResolvedValue({ payment: null, cardRefundOwedCents: 0 }),
    // #3635 C2: the repaired late-capture refund's record and per-capture note.
    recordAndNoteRepairedLateCaptureRefunds: vi
      .fn()
      .mockResolvedValue({
        recordFailed: [],
        awaitingOfficer: [],
        noneNeeded: [],
        doubleRefundSuspected: [],
        noted: [],
        alreadyNoted: [],
        noteFailed: [],
        byHand: [],
        notInXero: [],
      }),
    // #3635: the refund-note gap reader. By default every refunded cent is a
    // gap, which is what the missing-refund-note arm assumed before.
    readRefundCreditNoteGap: vi.fn().mockImplementation(
      async (payment: { refundedAmountCents: number }) => refundCreditNoteGap({
        cashRefundCents: payment.refundedAmountCents,
        coveredCents: 0,
        resolvedInXeroCents: 0,
        uncoveredCents: payment.refundedAmountCents,
        paidAnotherWayUncoveredCents: 0,
        unreadableResolvedOperationIds: [],
        lateCaptureExcludedCents: 0,
        neverReceivedExcludedCents: 0,
      })
    ),
    // #3924 round 8: a waiting paid-another-way close's receipt and note -
    // nothing in Xero and no note asked, unless a test says so.
    readPaidAnotherWayReceiptState: vi.fn().mockImplementation(async () => ({
      receipt: state.paidAnotherWayReceipt ?? { kind: "none" },
      close:
        state.paidAnotherWayCloseRecord === undefined
          ? { id: "close_1", amountCents: 6000 }
          : state.paidAnotherWayCloseRecord,
      noteAsked: state.paidAnotherWayNoteAsked ?? false,
      invoiceLinked: state.paidAnotherWayReceiptLinks?.includes("invoice") ?? false,
      paymentLinked: state.paidAnotherWayReceiptLinks?.includes("payment") ?? false,
      recordByHandCents: state.paidAnotherWayRecordByHandCents ?? 6000,
      cardNoteMayBeInXeroCents: state.paidAnotherWayCardNoteMayBeInXeroCents ?? 0,
    })),
    queueWaitingPaidAnotherWayNote: vi.fn().mockResolvedValue(state.paidAnotherWayNotesQueuedNow ?? 1),
    // #3953: a change capture's receipt, queued once.
    enqueueAdditionalCaptureReceiptOperation: vi.fn().mockResolvedValue({ outcome: "queued", queueOperationId: "op_receipt" }),
    // #4324: the keep's own decision, for a kept change capture.
    planKeptLateCaptureXeroRecord: vi.fn().mockResolvedValue({ kind: "receipt-queued", queueOperationId: "op_receipt" }),
    alertKeptCaptureRefusal: vi.fn().mockResolvedValue(undefined),
    // #4381: a paid-another-way close's missing receipt, by the close's own split.
    queueMissingPaidAnotherWayReceipt: vi.fn().mockResolvedValue("receipt-then-refund-note"),
    // #3548: the repair's settle of an operator-applied refund note. Tests that
    // do not apply that action never call it.
    finishRefundCreditNoteSettlement: vi.fn().mockResolvedValue({
      refundPaymentResponseBody: null,
      payments: [],
      refundPaymentErr: null,
      refundPaymentSkipReason: null,
      completionClaimLost: false,
    }),
    // #3924 round 12: none, unless a test says so.
    readLateCaptureCardRefundsByHand: vi
      .fn()
      .mockImplementation(
        async () =>
          new Map(
            Object.entries(state.lateCaptureCardRefundsByHand ?? {}).map(([intent, value]) => [
              intent,
              typeof value === "number"
                ? { byHandCents: value, mayBeInXeroCents: 0, aboveRecordedCents: 0 }
                : { aboveRecordedCents: 0, ...value },
            ]),
          ),
      ),
  };
}

/** How the finding for a clearing note that cash retired begins: one test pins that it is there once, another that it is absent. */
const RETIRED_CLEARING_NOTE_FINDING = "Cash was recorded on this cancelled booking's invoice";

describe("the retry a repair offers for a create Xero never answered (ALP-1198, `INV-INT-058`)", () => {
  const offered = (over: Record<string, unknown>) =>
    buildRetryAction("booking_1", { kind: "retryable", operation: makeOperation({ status: "FAILED", manuallyResolvedAt: null, ...over }), retryMeta: { supported: true } } as unknown as Parameters<typeof buildRetryAction>[1]);

  it("MUTATION: is offered but never auto-applied, and says to look in Xero first; one Xero refused, or an update, still is", () => {
    const create = { entityType: "INVOICE", operationType: "CREATE" };
    expect(offered({ ...create, lastErrorCode: "XERO_WRITE_UNANSWERED" })).toMatchObject({ safeToAutoApply: false, description: expect.stringContaining("check Xero first") });
    // The document is there; a payment or an allocation after it went unanswered.
    expect(offered({ ...create, status: "PARTIAL", lastErrorCode: "XERO_WRITE_UNANSWERED" })).toMatchObject({ safeToAutoApply: false, description: expect.stringContaining("check Xero first") });
    expect(offered({ ...create, status: "PARTIAL", lastErrorCode: "400" })).toMatchObject({ safeToAutoApply: true });
    expect(offered({ ...create, lastErrorCode: "400" })).toMatchObject({ safeToAutoApply: true, description: expect.not.stringContaining("check Xero first") });
    expect(offered({ ...create, operationType: "UPDATE", lastErrorCode: "XERO_WRITE_UNANSWERED" })).toMatchObject({ safeToAutoApply: true, description: expect.not.stringContaining("check Xero first") });
  });
});

describe("runBookingXeroRepair", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reads a refund note's deactivated payment link, as the hardening report does, so it raises no unsettled finding (#3548 round 3 R2-3)", async () => {
    // Note A's row completed with only its link recording the payment; a later
    // delta's payment link deactivated it (single-active per payment).
    const noteLink = (id: string, creditNoteId: string, active: boolean) => ({
      id,
      localModel: "Payment",
      localId: "payment_1",
      xeroObjectType: "PAYMENT",
      xeroObjectId: id,
      xeroObjectNumber: null,
      xeroObjectUrl: null,
      role: "REFUND_PAYMENT",
      active,
      metadata: { creditNoteId, amountCents: 3000 },
      createdAt: new Date("2026-05-03T00:00:00Z"),
      updatedAt: new Date("2026-05-03T00:00:00Z"),
    });
    const noteRow = (id: string, creditNoteId: string) =>
      makeOperation({
        id,
        entityType: "CREDIT_NOTE",
        localModel: "Payment",
        localId: "payment_1",
        xeroObjectType: "CREDIT_NOTE",
        xeroObjectId: creditNoteId,
        requestPayload: { allocation: { invoiceId: "inv_primary", amount: 30 }, refundMethod: "card" },
        responsePayload: { refundPayment: null },
      });
    const links = [noteLink("pay_a", "cn_a", false), noteLink("pay_b", "cn_b", true)];
    const operations = [noteRow("op_a", "cn_a"), noteRow("op_b", "cn_b")];
    const deps = createDependencies({ bookings: [makeBooking()], links, operations });
    // The real table honours `active`, which is what separates the two reads.
    vi.mocked(deps.prisma.xeroObjectLink.findMany).mockImplementation((async ({ where }: any) =>
      links.filter((link) => where?.active === undefined || link.active === where.active)) as never);

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const codes = report.passes[0].bookings[0].findings.map((finding) => finding.code);
    expect(codes).not.toContain("REFUND_CREDIT_NOTE_UNSETTLED");
    // The report's pure half over the same fixture: the same verdict.
    expect(unsettledRefundNoteRows(operations as never, links)).toEqual([]);
  });

  it("MUTATION (INV-ADDPAY-041): a note Xero voided is never offered back into the payment's field", async () => {
    // The void deactivated the mirror and released the field; the create that
    // raised the note is still in the history.
    const noteRow = makeOperation({
      id: "op_voided", entityType: "CREDIT_NOTE", localModel: "Payment", localId: "payment_1", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_voided",
      requestPayload: { allocation: { invoiceId: "inv_primary", amount: 20 }, refundMethod: "internet-banking" },
    });
    const backfills = async (metadata: Record<string, unknown>) => {
      const links = [paymentLink({ id: "link_voided", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_voided", role: "REFUND_CREDIT_NOTE", active: false, metadata })];
      const deps = createDependencies({ bookings: [makeBooking()], links, operations: [noteRow] });
      vi.mocked(deps.prisma.xeroObjectLink.findMany).mockImplementation((async ({ where }: any) =>
        links.filter((link) => where?.active === undefined || link.active === where.active)) as never);
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });
      return report.passes[0].bookings[0].actions.filter((action) => action.type === "SYNC_PAYMENT_REFUND_CREDIT_NOTE_FIELD");
    };

    expect(await backfills({ amountCents: 2000, status: "VOIDED" })).toEqual([]);
    expect(await backfills({ amountCents: 2000, status: "DELETED" })).toEqual([]);
    // Control: the same history with no recorded void is still backfilled.
    expect(await backfills({ amountCents: 2000 })).toEqual([
      expect.objectContaining({ payload: { paymentId: "payment_1", xeroRefundCreditNoteId: "cn_voided" } }),
    ]);
  });

  it("ALP-917 (INV-ADDPAY-041): the field backfill adopts under the Payment row on the empty pointer it was planned for, reports a refusal as skipped, and says so when the payment already names the note", async () => {
    const noteRow = makeOperation({
      id: "op_live", entityType: "CREDIT_NOTE", localModel: "Payment", localId: "payment_1", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_live",
      requestPayload: { allocation: { invoiceId: "inv_primary", amount: 20 }, refundMethod: "internet-banking" },
    });
    const backfill = async (adopted: "adopted" | "alreadySet" | "refused") => {
      const links = [paymentLink({ id: "link_live", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_live", role: "REFUND_CREDIT_NOTE", metadata: { amountCents: 2000 } })];
      const deps = createDependencies({ bookings: [makeBooking()], links, operations: [noteRow] });
      vi.mocked(deps.adoptExistingRefundNote).mockResolvedValue(adopted);
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true }, apply: true });
      const [action] = report.passes[0].bookings[0].actions.filter((candidate) => candidate.type === "SYNC_PAYMENT_REFUND_CREDIT_NOTE_FIELD");
      expect(deps.adoptExistingRefundNote).toHaveBeenCalledWith({ paymentId: "payment_1", creditNoteId: "cn_live" }, null);
      // Never the plain update the adoption replaced.
      expect(vi.mocked(deps.prisma.payment.update).mock.calls.filter(([args]: any) => "xeroRefundCreditNoteId" in (args?.data ?? {}))).toEqual([]);
      return { status: action.status, resultMessage: action.resultMessage };
    };

    expect(await backfill("adopted")).toEqual({ status: "applied", resultMessage: "Updated payment payment_1 with refund credit note cn_live." });
    expect(await backfill("alreadySet")).toEqual({
      status: "skipped",
      resultMessage: "Already set: payment payment_1 already names refund credit note cn_live. Nothing was changed.",
    });
    expect(await backfill("refused")).toEqual({
      status: "skipped",
      resultMessage:
        "Not written: payment payment_1's refund credit note changed after this plan was made (another note was recorded, or credit note cn_live was voided or is a per-refund note, or the payment no longer exists). Nothing was changed.",
    });
  });

  it("MUTATION (INV-ADDPAY-041): a voided note's create beside the reissued note's is no conflict", async () => {
    const noteRow = (id: string, creditNoteId: string, updatedAt: string) =>
      makeOperation({
        id, entityType: "CREDIT_NOTE", localModel: "Payment", localId: "payment_1", xeroObjectType: "CREDIT_NOTE", xeroObjectId: creditNoteId,
        requestPayload: { allocation: { invoiceId: "inv_primary", amount: 20 }, refundMethod: "card" }, updatedAt: new Date(updatedAt),
      });
    const conflictSummary = "Refund credit note references conflict across local fields, links, or past operations.";
    const summaries = async (voidedMetadata: Record<string, unknown>) => {
      const booking = makeBooking();
      Object.assign(booking.payment!, { xeroRefundCreditNoteId: "cn_live" });
      const links = [
        paymentLink({ id: "link_voided", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_voided", role: "REFUND_CREDIT_NOTE", active: false, metadata: voidedMetadata }),
        paymentLink({ id: "link_live", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_live", role: "REFUND_CREDIT_NOTE", metadata: { amountCents: 2000 } }),
      ];
      const deps = createDependencies({
        bookings: [booking], links,
        operations: [noteRow("op_live", "cn_live", "2026-06-02T00:00:00.000Z"), noteRow("op_voided", "cn_voided", "2026-06-01T00:00:00.000Z")],
      });
      vi.mocked(deps.prisma.xeroObjectLink.findMany).mockImplementation((async ({ where }: any) =>
        links.filter((link) => where?.active === undefined || link.active === where.active)) as never);
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });
      return report.passes[0].bookings[0].findings.map((finding) => finding.summary);
    };

    expect(await summaries({ amountCents: 2000, status: "VOIDED" })).not.toContain(conflictSummary);
    // Control: unvoided, the two creates still disagree.
    expect(await summaries({ amountCents: 2000 })).toContain(conflictSummary);
  });

  it("ALP-922 (INV-SSOT-002): a per-refund note whose link is inactive is never offered as the field backfill, even from an unstamped create row", async () => {
    // A pre-#3880-F2 create row carries no perDelta stamp; only the (now inactive) link says the note is per-refund.
    const noteRow = makeOperation({
      id: "op_review", entityType: "CREDIT_NOTE", localModel: "Payment", localId: "payment_1", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_review",
      requestPayload: { allocation: { invoiceId: "inv_primary", amount: 10 }, refundMethod: "internet-banking" },
    });
    const backfills = async (link: { active: boolean; metadata: Record<string, unknown> }) => {
      const links = [paymentLink({ id: "link_review", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_review", role: "REFUND_CREDIT_NOTE", ...link })];
      const deps = createDependencies({ bookings: [makeBooking()], links, operations: [noteRow] });
      vi.mocked(deps.prisma.xeroObjectLink.findMany).mockImplementation((async ({ where }: any) =>
        links.filter((candidate) => where?.active === undefined || candidate.active === where.active)) as never);
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });
      return report.passes[0].bookings[0].actions.filter((action) => action.type === "SYNC_PAYMENT_REFUND_CREDIT_NOTE_FIELD");
    };

    expect(await backfills({ active: false, metadata: { amountCents: 1000, perDelta: true } })).toEqual([]);
    expect(await backfills({ active: true, metadata: { amountCents: 1000, perDelta: true } })).toEqual([]);
    // Control: an inactive link that is not per-refund is still backfilled.
    expect(await backfills({ active: false, metadata: { amountCents: 1000 } })).toEqual([
      expect.objectContaining({ payload: { paymentId: "payment_1", xeroRefundCreditNoteId: "cn_review" } }),
    ]);
  });

  it("ALP-922 review: a cancelled bank booking whose only refund note is a voided per-refund note on an inactive link is not offered a new refund note, as on main", async () => {
    // $30 handed back by bank transfer, documented by a review's per-refund note Xero then voided;
    // the void deactivated its link and its pre-#3880-F2 create row carries no perDelta stamp.
    const booking = makeBooking({
      status: "CANCELLED",
      payment: { ...makeBooking().payment, source: "INTERNET_BANKING", refundedAmountCents: 3000, status: "PARTIALLY_REFUNDED" },
    });
    const links = [
      paymentLink({ id: "link_review", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_review", role: "REFUND_CREDIT_NOTE", active: false, metadata: { amountCents: 3000, perDelta: true, status: "VOIDED" } }),
    ];
    const noteRow = makeOperation({
      id: "op_review", entityType: "CREDIT_NOTE", localModel: "Payment", localId: "payment_1", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_review",
      requestPayload: { allocation: { invoiceId: "inv_primary", amount: 30 }, refundMethod: "internet-banking" },
    });
    const deps = createDependencies({ bookings: [booking], links, operations: [makePrimaryInvoiceCreateOperation(), noteRow] });
    vi.mocked(deps.prisma.xeroObjectLink.findMany).mockImplementation((async ({ where }: any) =>
      links.filter((candidate) => where?.active === undefined || candidate.active === where.active)) as never);
    deps.readRefundCreditNoteGap = vi.fn().mockResolvedValue(refundCreditNoteGap({ cashRefundCents: 3000, coveredCents: 0, resolvedInXeroCents: 0, uncoveredCents: 3000, paidAnotherWayUncoveredCents: 0, unreadableResolvedOperationIds: [], lateCaptureExcludedCents: 0, neverReceivedExcludedCents: 0 }));

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    // As on main 8d1275f912: the per-refund exclusion reaches only the backfill offer and the
    // conflict decision, so no auto-applicable new refund note is queued beside the nightly void
    // follow-up (`INV-ADDPAY-042`), and no open-invoice finding is raised. Only that leak is pinned;
    // the other arms' actions and findings stay free to change under their own issues.
    const result = report.passes[0].bookings[0];
    expect(result.actions.map((action) => action.type)).not.toContain("QUEUE_REFUND_CREDIT_NOTE");
    expect(result.findings.map((finding) => finding.code)).not.toContain("CANCELLED_BOOKING_OPEN_INVOICE");
  });

  it("ALP-922 review: per-refund is judged per payment - a note per-refund on one payment is still backfilled on another that links it plainly", async () => {
    const other = makeBooking({ id: "booking_2" });
    Object.assign(other.payment, { id: "payment_2", xeroInvoiceId: "inv_primary_2" });
    const links = [
      paymentLink({ id: "link_a", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_shared", role: "REFUND_CREDIT_NOTE", metadata: { amountCents: 1000, perDelta: true } }),
      paymentLink({ id: "link_b", localId: "payment_2", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_shared", role: "REFUND_CREDIT_NOTE", metadata: { amountCents: 1000 } }),
    ];
    const deps = createDependencies({ bookings: [makeBooking(), other], links });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const backfills = (bookingId: string) =>
      report.passes[0].bookings.find((booking) => booking.bookingId === bookingId)!.actions.filter((action) => action.type === "SYNC_PAYMENT_REFUND_CREDIT_NOTE_FIELD");
    expect(backfills("booking_1")).toEqual([]);
    // What payment_2 gets when run alone, and what the adoption (which reads payment_2's links only) accepts.
    expect(backfills("booking_2")).toEqual([
      expect.objectContaining({ payload: { paymentId: "payment_2", xeroRefundCreditNoteId: "cn_shared" } }),
    ]);
  });

  it("MUTATION (#3880 F1): a bank payment holding only per-refund notes is offered no backfill of its canonical field", async () => {
    // Empty by design: a review's per-refund note is never the payment's one note.
    const reviewNote = (id: string, creditNoteId: string) =>
      paymentLink({ id, xeroObjectType: "CREDIT_NOTE", xeroObjectId: creditNoteId, role: "REFUND_CREDIT_NOTE", metadata: { amountCents: 1000, perDelta: true } });
    const reviewRow = (id: string, creditNoteId: string) =>
      makeOperation({
        id, entityType: "CREDIT_NOTE", localModel: "Payment", localId: "payment_1", xeroObjectType: "CREDIT_NOTE", xeroObjectId: creditNoteId,
        requestPayload: { allocation: { invoiceId: "inv_primary", amount: 10 }, refundMethod: "internet-banking", perDelta: true, reviewTaskId: "task_1" },
        responsePayload: { refundPayment: { paymentID: `pay_${id}` } },
      });
    const links = [reviewNote("link_a", "cn_a"), reviewNote("link_b", "cn_b")];
    const deps = createDependencies({ bookings: [makeBooking()], links, operations: [reviewRow("op_a", "cn_a"), reviewRow("op_b", "cn_b")] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const booking = report.passes[0].bookings[0];
    expect(booking.actions.map((action) => action.type)).not.toContain("SYNC_PAYMENT_REFUND_CREDIT_NOTE_FIELD");
    expect(booking.findings.map((finding) => finding.summary)).not.toContain(
      "Refund credit note references conflict across local fields, links, or past operations.",
    );
  });

  describe("#3880 round 3: a CANCELLED bank booking whose refund notes are all per-refund", () => {
    // $30 handed back by bank transfer on the cancelled booking, documented by
    // the review's per-refund note cn_a - never the payment's canonical note.
    const cancelledBank = () =>
      makeBooking({
        status: "CANCELLED",
        payment: { ...makeBooking().payment, source: "INTERNET_BANKING", refundedAmountCents: 3000, status: "PARTIALLY_REFUNDED" },
      });
    const classify = async (uncoveredCents: number) => {
      const links = [
        paymentLink({ id: "link_a", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_a", role: "REFUND_CREDIT_NOTE", metadata: { amountCents: 3000 - uncoveredCents, perDelta: true } }),
      ];
      const deps = createDependencies({ bookings: [cancelledBank()], links });
      // What the one gap reader answers: the per-refund note counts as cover.
      deps.readRefundCreditNoteGap = vi.fn().mockResolvedValue(refundCreditNoteGap({ cashRefundCents: 3000, coveredCents: 3000 - uncoveredCents, resolvedInXeroCents: 0, uncoveredCents, paidAnotherWayUncoveredCents: 0, unreadableResolvedOperationIds: [], lateCaptureExcludedCents: 0, neverReceivedExcludedCents: 0 }));
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });
      return { deps, booking: report.passes[0].bookings[0] };
    };

    it("MUTATION: fully covered - no queued note and no critical finding, and the gap is read for a bank payment", async () => {
      const { deps, booking } = await classify(0);
      expect(deps.readRefundCreditNoteGap).toHaveBeenCalledWith({ id: "payment_1", bookingId: "booking_1", refundedAmountCents: 3000 });
      expect(booking.actions.map((action) => action.type)).not.toContain("QUEUE_REFUND_CREDIT_NOTE");
      expect(booking.findings.map((finding) => finding.code)).not.toContain("CANCELLED_BOOKING_OPEN_INVOICE");
      expect(booking.findings.map((finding) => finding.code)).not.toContain("MANUAL_REVIEW_REQUIRED");
    });

    it("MUTATION: partially covered - asks for the gap only", async () => {
      const { booking } = await classify(1000);
      const queued = booking.actions.filter((action) => action.type === "QUEUE_REFUND_CREDIT_NOTE");
      expect(queued).toEqual([expect.objectContaining({ key: "queue:refund-credit-note:payment_1:1000", payload: { paymentId: "payment_1", refundAmountCents: 1000 } })]);
    });

    it("MUTATION: fully covered with cancellation credit beside it - no 'ambiguous' manual review", async () => {
      const links = [
        paymentLink({ id: "link_a", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_a", role: "REFUND_CREDIT_NOTE", metadata: { amountCents: 3000, perDelta: true } }),
      ];
      // A cancellation that also gave $50 of account credit (its own note
      // recorded): the cash share cannot be derived from local history alone.
      const withCredit = {
        ...cancelledBank(),
        creditsFromCancellation: [
          { id: "credit_cancel", amountCents: 5000, type: "CANCELLATION_REFUND", description: "Cancellation refund for booking booking_", xeroCreditNoteId: "cn_account", createdAt: new Date("2026-05-03T00:00:00Z") },
        ],
      };
      const deps = createDependencies({ bookings: [withCredit], links });
      deps.readRefundCreditNoteGap = vi.fn().mockResolvedValue(refundCreditNoteGap({ cashRefundCents: 3000, coveredCents: 3000, resolvedInXeroCents: 0, uncoveredCents: 0, paidAnotherWayUncoveredCents: 0, unreadableResolvedOperationIds: [], lateCaptureExcludedCents: 0, neverReceivedExcludedCents: 0 }));
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });
      expect(report.passes[0].bookings[0].findings.map((finding) => finding.summary)).not.toContain(
        "The booking appears to have a cash cancellation refund, but the missing Xero refund note amount cannot be derived safely from local history.",
      );
    });
  });

  // `INV-ADDPAY-069`: the app never replaces a voided card note by itself, so the
  // automatic arm asks for the rest alone.
  describe("#6010: a cancelled card booking whose $50 refund note was voided", () => {
    it.each([
      ["$30 beside it was never raised: asks for the $30", 8000, [{ paymentId: "payment_1", refundAmountCents: 3000 }]],
      ["nothing else is owed: asks for nothing", 5000, []],
    ])("MUTATION: %s", async (_, refundedCents, asked) => {
      const deps = createDependencies({
        bookings: [makeBooking({ status: "CANCELLED", payment: { ...makeBooking().payment, refundedAmountCents: refundedCents, status: "PARTIALLY_REFUNDED" } })],
        links: [paymentLink({ id: "link_void", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_void", role: "REFUND_CREDIT_NOTE", active: false, metadata: { amountCents: 5000, perDelta: true, status: "VOIDED" } })],
      });
      deps.readRefundCreditNoteGap = vi.fn().mockResolvedValue(refundCreditNoteGap({ cashRefundCents: refundedCents, uncoveredCents: refundedCents, cardHold: { awaitingOfficerCents: 5000, noneNeededCents: 0 } }));

      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

      expect(report.passes[0].bookings[0].actions.filter((action) => action.type === "QUEUE_REFUND_CREDIT_NOTE").map((action) => action.payload)).toEqual(asked);
    });
  });

  describe("#4685: the missing account-credit note names its credit", () => {
    const credit = (id: string, amountCents: number) => ({
      id, amountCents, type: "CANCELLATION_REFUND", description: "Cancellation refund for booking booking_",
      xeroCreditNoteId: null, createdAt: new Date("2026-05-03T00:00:00Z"),
    });
    const queueAccountCreditNote = async (credits: ReturnType<typeof credit>[]) => {
      const deps = createDependencies({ bookings: [{ ...makeBooking({ status: "CANCELLED" }), creditsFromCancellation: credits }] });
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true }, apply: true });
      const action = report.passes[0].bookings[0].actions.find((candidate) => candidate.type === "QUEUE_ACCOUNT_CREDIT_NOTE");
      return { deps, action };
    };

    it("MUTATION: one cancellation credit is the whole sum - the action and the enqueue name it", async () => {
      const { deps, action } = await queueAccountCreditNote([credit("credit_cancel", 5000)]);
      expect(action?.payload).toEqual({ paymentId: "payment_1", refundAmountCents: 5000, memberCreditId: "credit_cancel" });
      expect(deps.enqueueXeroAccountCreditNoteOperation).toHaveBeenCalledWith("payment_1", 5000, { memberCreditId: "credit_cancel" });
    });

    it("two cancellation credits make the sum - no credit is named, and the stamp falls back to its amount match", async () => {
      const { deps, action } = await queueAccountCreditNote([credit("credit_a", 2500), credit("credit_b", 2500)]);
      expect(action?.payload).toEqual({ paymentId: "payment_1", refundAmountCents: 5000 });
      expect(deps.enqueueXeroAccountCreditNoteOperation).toHaveBeenCalledWith("payment_1", 5000, undefined);
    });
  });

  it("#4299 F5: an organiser-paid bank place keeps its ordinary findings beside its organiser billing finding", async () => {
    const booking = makeBooking({
      status: "CANCELLED",
      organiserSettled: true,
      parentBookingId: "organiser_booking",
      payment: { ...makeBooking().payment, source: "INTERNET_BANKING", status: "FAILED" },
      modifications: [{ id: "mod_increase", bookingId: "booking_1", modificationType: "DATE_CHANGE", priceDiffCents: 5000, changeFeeCents: 1000,
        previousData: {}, newData: {}, createdAt: new Date("2026-05-02T00:00:00Z") }],
    });
    const deps = createDependencies({ bookings: [booking] });
    Object.assign(deps.prisma, {
      groupBooking: { findUnique: vi.fn().mockResolvedValue({ organiserBookingId: "organiser_booking", organiserMemberId: "organiser",
        organiserMember: { id: "organiser", firstName: "Group", lastName: "Organiser", email: "organiser@example.com" },
        settlement: { id: "settlement", source: "INTERNET_BANKING", xeroInvoiceId: "combined" } }) },
      bookingEvent: { findMany: vi.fn().mockResolvedValue([]) },
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const codes = report.passes[0].bookings[0].findings.map((finding) => finding.code);
    // The ordinary classifier's finding, which replacing the summary used to hide.
    expect(codes).toContain("CANCELLED_BOOKING_OPEN_INVOICE");
    expect(codes).toContain("MISSING_SUPPLEMENTARY_INVOICE");
    const types = report.passes[0].bookings[0].actions.map((action) => action.type);
    expect(types).toContain("QUEUE_MODIFICATION_CREDIT_NOTE");
    expect(types).toContain("QUEUE_HISTORICAL_ORGANISER_INVOICE");
  });

  it("#4299 B1: a PAID organiser-paid bank place with no invoice of its own queues no primary invoice to the joiner", async () => {
    const booking = makeBooking({
      status: "PAID",
      organiserSettled: true,
      parentBookingId: "organiser_booking",
      payment: { ...makeBooking().payment, source: "INTERNET_BANKING", status: "SUCCEEDED", xeroInvoiceId: null, xeroInvoiceNumber: null,
        stripePaymentIntentId: null, stripePaymentMethodId: null, stripeCustomerId: null, manuallyMarkedPaidAt: null },
      modifications: [{ id: "mod_increase", bookingId: "booking_1", modificationType: "DATE_CHANGE", priceDiffCents: 5000, changeFeeCents: 1000,
        previousData: {}, newData: {}, createdAt: new Date("2026-05-02T00:00:00Z") }],
    });
    const deps = createDependencies({ bookings: [booking] });
    Object.assign(deps.prisma, {
      groupBooking: { findUnique: vi.fn().mockResolvedValue({ organiserBookingId: "organiser_booking", organiserMemberId: "organiser",
        organiserMember: { id: "organiser", firstName: "Group", lastName: "Organiser", email: "organiser@example.com" },
        settlement: { id: "settlement", source: "INTERNET_BANKING", xeroInvoiceId: "combined" } }) },
      bookingEvent: { findMany: vi.fn().mockResolvedValue([]) },
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true }, apply: true });

    const findings = report.passes[0].bookings[0].findings;
    const codes = findings.map((finding) => finding.code);
    expect(codes).not.toContain("MISSING_PRIMARY_INVOICE");
    const settled = findings.find((finding) => finding.code === "ORGANISER_SETTLED_ON_COMBINED_INVOICE");
    expect(settled).toMatchObject({ severity: "info", safeToAutoApply: false, actions: [] });
    expect(report.passes[0].bookings[0].actions.map((action) => action.type)).not.toContain("QUEUE_PRIMARY_INVOICE");
    // --apply raises nothing to the joiner; the organiser's historical bill still needs its reviewed key.
    expect(deps.enqueueXeroBookingInvoiceOperation).not.toHaveBeenCalled();
    expect(codes).toContain("MISSING_SUPPLEMENTARY_INVOICE");
  });

  it("classifies cancelled unpaid bookings with an open invoice", async () => {
    const booking = makeBooking({
      status: "CANCELLED",
      payment: {
        ...makeBooking().payment,
        status: "FAILED",
      },
    });
    const deps = createDependencies({ bookings: [booking] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.map((finding) => finding.code)).toContain(
      "CANCELLED_BOOKING_OPEN_INVOICE"
    );
    expect(bookingReport.actions.map((action) => action.type)).toContain(
      "QUEUE_MODIFICATION_CREDIT_NOTE"
    );
  });

  /**
   * #3639: the cancelled-open-invoice arm clears an invoice NOBODY PAID, with a
   * full-price credit note it marks safe to auto-apply. Before it does, it asks
   * what the cancellation already settled: whether money was captured from ANY
   * source, and whether the cancellation already answered the invoice with a
   * credit note on the PAYMENT. The first test above is the control: a genuinely
   * never-paid cancelled booking is still repaired.
   */
  describe("cancelled-open-invoice arm asks what the cancellation settled (#3639)", () => {
    function internetBankingTransaction(overrides: Record<string, unknown> = {}) {
      return {
        id: "txn_ib_primary",
        paymentId: "payment_1",
        kind: "PRIMARY",
        source: "INTERNET_BANKING",
        stripePaymentIntentId: null,
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
        paymentMethodId: null,
        reason: null,
        withdrawnAt: null,
        createdAt: new Date("2026-05-01T00:00:00Z"),
        updatedAt: new Date("2026-05-01T00:00:00Z"),
        ...overrides,
      };
    }

    function cancelledInternetBankingBooking(
      paymentOverrides: Record<string, unknown>
    ) {
      return makeBooking({
        status: "CANCELLED",
        payment: {
          ...makeBooking().payment,
          stripePaymentIntentId: null,
          stripePaymentMethodId: null,
          stripeCustomerId: null,
          ...paymentOverrides,
        },
      });
    }

    async function clearingWork(booking: any, extra: Record<string, unknown> = {}) {
      const deps = createDependencies({ bookings: [booking], ...extra });
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        dependencies: deps,
        scope: { all: true },
      });
      const bookingReport = report.passes[0].bookings[0];
      return {
        actions: bookingReport.actions.filter(
          (action) =>
            action.type === "QUEUE_MODIFICATION_CREDIT_NOTE" ||
            action.key.startsWith("queue:cancelled-allocation:")
        ),
        findings: bookingReport.findings.filter((finding) =>
          finding.summary.includes("cancelled before payment succeeded")
        ),
      };
    }

    it("raises no clearing note for a cancelled booking paid by internet banking", async () => {
      // Paid by bank transfer, then cancelled on the credit path: half came back
      // as account credit. No Stripe capture exists, which used to read as
      // "never paid" and queue a full clearing note against the paid invoice.
      const booking = cancelledInternetBankingBooking({
        status: "PARTIALLY_REFUNDED",
        refundedAmountCents: 5000,
        transactions: [
          internetBankingTransaction({
            status: "PARTIALLY_REFUNDED",
            refundedAmountCents: 5000,
          }),
        ],
      });

      const { actions, findings } = await clearingWork(booking);

      expect(actions).toEqual([]);
      expect(findings).toEqual([]);
    });

    it("reads the ledger too, so a captured bank-transfer row under a flattened aggregate still counts as paid", async () => {
      // The pre-#1473 cancel flattened captured aggregates to FAILED
      // (`INV-PAY-018`); the ledger row still says the money arrived.
      const booking = cancelledInternetBankingBooking({
        status: "FAILED",
        transactions: [internetBankingTransaction()],
      });

      const { actions, findings } = await clearingWork(booking);

      expect(actions).toEqual([]);
      expect(findings).toEqual([]);
    });

    it("raises no clearing note when a refund note on the payment already answered the invoice — an internet-banking hold released before #3535", async () => {
      // Never paid: the hold expired and the release answered the unpaid invoice
      // with a refund credit note recorded against the PAYMENT. Applying the
      // repair would clear the same invoice a second time.
      const booking = cancelledInternetBankingBooking({
        status: "FAILED",
        xeroRefundCreditNoteId: "cn_hold_release",
        transactions: [internetBankingTransaction({ status: "FAILED" })],
      });

      const { actions, findings } = await clearingWork(booking);

      expect(actions).toEqual([]);
      expect(findings).toEqual([]);
    });

    it("raises no clearing note when an account-credit note is linked on the payment", async () => {
      const booking = cancelledInternetBankingBooking({
        status: "FAILED",
        transactions: [internetBankingTransaction({ status: "FAILED" })],
      });

      const { actions, findings } = await clearingWork(booking, {
        links: [
          {
            id: "link_account_credit_note",
            localModel: "Payment",
            localId: "payment_1",
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: "cn_account_credit",
            xeroObjectNumber: "CN-ACCOUNT",
            xeroObjectUrl: null,
            role: "ACCOUNT_CREDIT_NOTE",
            active: true,
            metadata: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      });

      expect(actions).toEqual([]);
      expect(findings).toEqual([]);
    });

    it("raises no clearing note while the payment's own credit-note operation is still queued", async () => {
      // The note has not reached Xero yet, but it will when the worker runs; a
      // second clearing note queued now would land beside it.
      const booking = cancelledInternetBankingBooking({
        status: "FAILED",
        transactions: [internetBankingTransaction({ status: "FAILED" })],
      });

      const { actions, findings } = await clearingWork(booking, {
        operations: [
          makeOperation({
            id: "operation_payment_refund_note",
            localModel: "Payment",
            localId: "payment_1",
            entityType: "CREDIT_NOTE",
            operationType: "CREATE",
            status: "PENDING",
            xeroObjectType: null,
            xeroObjectId: null,
            completedAt: null,
          }),
        ],
      });

      expect(actions).toEqual([]);
      expect(findings).toEqual([]);
    });

    it("tells the operator a clearing note was retired because cash arrived, rather than saying nothing (#3639 review F6, composing with #3535)", async () => {
      // #3535's late-cash arm settles the payment and CANCELS the clearing
      // note's queued create. This arm skips the booking (money was captured),
      // so the reason no note exists has to be reported here.
      const booking = cancelledInternetBankingBooking({
        status: "SUCCEEDED",
        transactions: [internetBankingTransaction()],
      });
      const deps = createDependencies({
        bookings: [booking],
        operations: [
          makeOperation({
            id: "operation_clearing_retired",
            localModel: "Booking",
            localId: booking.id,
            entityType: "CREDIT_NOTE",
            operationType: "CREATE",
            queueType: "MODIFICATION_CREDIT_NOTE",
            status: "CANCELLED",
            xeroObjectType: null,
            xeroObjectId: null,
            completedAt: null,
          }),
        ],
      });

      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        dependencies: deps,
        scope: { all: true },
      });

      const findings = report.passes[0].bookings[0].findings;
      expect(findings).toContainEqual(
        expect.objectContaining({
          code: "MANUAL_REVIEW_REQUIRED",
          severity: "info",
          summary: expect.stringContaining("if Money to settle has an open task for this booking, it still needs doing"),
          actions: [],
        }),
      );
      expect(
        report.passes[0].bookings[0].actions.some(
          (a) => a.type === "QUEUE_MODIFICATION_CREDIT_NOTE",
        ),
      ).toBe(false);

      // ALP-1136 (`INV-PAY-188`): that cash closed as never arrived. Its receipt holds
      // nothing, so the invoice is a person's to look at; other money on it is as above.
      const neverArrived = internetBankingTransaction({ id: "txn_never_arrived", amountCents: 0, reason: "xero_invoice_cash_never_arrived:" });
      const repairedWith = async (transactions: ReturnType<typeof internetBankingTransaction>[]) => {
        const again = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
          dependencies: createDependencies({
            bookings: [cancelledInternetBankingBooking({ status: "SUCCEEDED", transactions })],
            operations: [makeOperation({ id: "operation_clearing_retired", localModel: "Booking", localId: booking.id, entityType: "CREDIT_NOTE", operationType: "CREATE", queueType: "MODIFICATION_CREDIT_NOTE", status: "CANCELLED", xeroObjectType: null, xeroObjectId: null, completedAt: null })],
          }),
          scope: { all: true },
        });
        return again.passes[0].bookings[0].findings.filter((finding) => finding.code === "MANUAL_REVIEW_REQUIRED");
      };
      expect(await repairedWith([neverArrived])).toEqual([
        expect.objectContaining({ code: "MANUAL_REVIEW_REQUIRED", severity: "warning", summary: expect.stringContaining("raise its credit note in Xero by hand"), actions: [] }),
      ]);
      expect(await repairedWith([neverArrived, internetBankingTransaction()])).toEqual([
        expect.objectContaining({ severity: "info", summary: expect.stringContaining("no such note is owed") }),
      ]);

      // Only the RETIRED CLEARING note says that: a cancelled create of any
      // other credit note on the booking is not evidence cash arrived.
      const otherNote = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        dependencies: createDependencies({
          bookings: [booking],
          operations: [
            makeOperation({
              id: "operation_other_note",
              localModel: "Booking",
              localId: booking.id,
              entityType: "CREDIT_NOTE",
              operationType: "CREATE",
              queueType: "REFUND_CREDIT_NOTE",
              status: "CANCELLED",
              xeroObjectType: null,
              xeroObjectId: null,
              completedAt: null,
            }),
          ],
        }),
        scope: { all: true },
      });
      expect(
        otherNote.passes[0].bookings[0].findings.some((f) =>
          f.summary.startsWith(RETIRED_CLEARING_NOTE_FINDING),
        ),
      ).toBe(false);
    });

    it("still repairs a never-paid cancelled internet-banking booking with nothing on its payment", async () => {
      const booking = cancelledInternetBankingBooking({
        status: "FAILED",
        transactions: [internetBankingTransaction({ status: "FAILED" })],
      });

      const { actions, findings } = await clearingWork(booking);

      expect(actions.map((action) => action.type)).toEqual([
        "QUEUE_MODIFICATION_CREDIT_NOTE",
      ]);
      expect(findings).toHaveLength(1);
    });
  });

  // #3535 (`INV-PAY-017`): the note that clears a cancelled booking's unpaid
  // invoice says so; it never carries the card-refund wording.
  it("re-queues a cancelled unpaid booking's clearing note with the unpaid-invoice wording (#3535)", async () => {
    const booking = makeBooking({
      status: "CANCELLED",
      payment: {
        ...makeBooking().payment,
        status: "FAILED",
      },
    });
    const deps = createDependencies({ bookings: [booking] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    const action = report.passes[0].bookings[0].actions.find(
      (candidate) => candidate.type === "QUEUE_MODIFICATION_CREDIT_NOTE"
    );
    expect(action?.payload).toMatchObject({ clearsUnpaidInvoice: true });
    expect(deps.enqueueXeroModificationCreditNoteOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: booking.id,
        bookingModificationId: undefined,
        clearsUnpaidInvoice: true,
      })
    );
    const [params] = (deps.enqueueXeroModificationCreditNoteOperation as ReturnType<typeof vi.fn>)
      .mock.calls[0]!;
    expect(params).not.toHaveProperty("refundMethod");
  });

  // #3535: a FAILED clearing note is replayed, never skipped; a blocking one
  // the retry helper cannot replay is at least reported.
  it("retries a failed booking-anchored clearing note and reports one it cannot retry (#3535)", async () => {
    const cancelledUnpaid = () =>
      makeBooking({
        status: "CANCELLED",
        payment: { ...makeBooking().payment, status: "FAILED" },
      });
    const failedClearing = (requestPayload: Record<string, unknown>) =>
      makeOperation({
        id: "operation_clearing",
        localModel: "Booking",
        localId: "booking_1",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        status: "FAILED",
        queueType: "MODIFICATION_CREDIT_NOTE",
        xeroObjectType: null,
        xeroObjectId: null,
        requestPayload,
      });

    const retryable = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [cancelledUnpaid()],
        operations: [
          failedClearing({
            queueType: "MODIFICATION_CREDIT_NOTE",
            bookingId: "booking_1",
            refundAmountCents: 10000,
            clearsUnpaidInvoice: true,
          }),
        ],
      }),
      scope: { all: true },
    });
    const retryableBooking = retryable.passes[0].bookings[0];
    expect(retryableBooking.findings).toContainEqual(
      expect.objectContaining({ code: "BLOCKED_BY_XERO_OPERATION", safeToAutoApply: true })
    );
    expect(retryableBooking.actions.map((action) => action.type)).not.toContain(
      "QUEUE_MODIFICATION_CREDIT_NOTE"
    );
    expect(retryableBooking.actions.length).toBeGreaterThan(0);

    const unreadable = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [cancelledUnpaid()],
        operations: [failedClearing({ queueType: "MODIFICATION_CREDIT_NOTE", bookingId: "booking_1" })],
      }),
      scope: { all: true },
    });
    const unreadableBooking = unreadable.passes[0].bookings[0];
    expect(unreadableBooking.findings).toContainEqual(
      expect.objectContaining({
        code: "BLOCKED_BY_XERO_OPERATION",
        safeToAutoApply: false,
        actions: [],
      })
    );
  });

  // #3535: a clearing note that went PARTIAL replays its recorded allocation
  // plan through the retry; the arm no longer queues a fresh full-size
  // allocation against the primary invoice alone.
  it("retries a partial clearing note's recorded allocations instead of queueing a full one (#3535)", async () => {
    const booking = makeBooking({
      status: "CANCELLED",
      payment: { ...makeBooking().payment, status: "FAILED" },
    });
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [booking],
        links: [
          {
            id: "link_clearing_note",
            localModel: "Booking",
            localId: "booking_1",
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: "cn_clear",
            xeroObjectNumber: "CN-9",
            xeroObjectUrl: null,
            role: "MODIFICATION_CREDIT_NOTE",
            active: true,
            metadata: null,
            createdAt: new Date("2026-05-03T00:00:00Z"),
            updatedAt: new Date("2026-05-03T00:00:00Z"),
          },
        ],
        operations: [
          makeOperation({
            id: "operation_partial_clearing",
            localModel: "Booking",
            localId: "booking_1",
            entityType: "CREDIT_NOTE",
            operationType: "CREATE",
            status: "PARTIAL",
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: "cn_clear",
            requestPayload: {
              invoiceId: "inv_primary",
              refundAmountCents: 10000,
              clearsUnpaidInvoice: true,
              allocations: [{ invoiceId: "inv_primary", amountCents: 10000 }],
            },
          }),
        ],
      }),
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.actions.map((action) => action.type)).not.toContain(
      "QUEUE_CREDIT_NOTE_ALLOCATION"
    );
    expect(bookingReport.findings).toContainEqual(
      expect.objectContaining({ code: "MISSING_CREDIT_NOTE_ALLOCATION", safeToAutoApply: true })
    );
    expect(
      bookingReport.actions.some((action) =>
        JSON.stringify(action.payload).includes("operation_partial_clearing")
      )
    ).toBe(true);
  });

  // #4259 review F1: while a retry holds the note's PARTIAL repair claim the row
  // is RUNNING. The arm must report it, never queue the note's whole amount
  // against the primary invoice beside the repair's own allocations.
  it("MUTATION: reports a clearing note whose PARTIAL repair is running, and queues no allocation beside it (#4259)", async () => {
    const booking = makeBooking({
      status: "CANCELLED",
      payment: { ...makeBooking().payment, status: "FAILED" },
    });
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [booking],
        links: [
          {
            id: "link_clearing_note",
            localModel: "Booking",
            localId: "booking_1",
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: "cn_clear",
            xeroObjectNumber: "CN-9",
            xeroObjectUrl: null,
            role: "MODIFICATION_CREDIT_NOTE",
            active: true,
            metadata: null,
            createdAt: new Date("2026-05-03T00:00:00Z"),
            updatedAt: new Date("2026-05-03T00:00:00Z"),
          },
        ],
        operations: [
          makeOperation({
            id: "operation_repairing_clearing",
            localModel: "Booking",
            localId: "booking_1",
            entityType: "CREDIT_NOTE",
            operationType: "CREATE",
            status: "RUNNING",
            lastErrorCode: XERO_PARTIAL_REPAIR_RUNNING_CODE,
            completedAt: null,
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: "cn_clear",
            requestPayload: {
              invoiceId: "inv_primary",
              refundAmountCents: 10000,
              clearsUnpaidInvoice: true,
              allocations: [{ invoiceId: "inv_primary", amountCents: 10000 }],
            },
          }),
        ],
      }),
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    // The fixture's unrelated primary-invoice link backfill aside, nothing touches the note.
    expect(bookingReport.actions.map((action) => action.type)).toEqual(["SYNC_PAYMENT_PRIMARY_INVOICE_LINK"]);
    expect(bookingReport.findings).toContainEqual(
      expect.objectContaining({
        code: "BLOCKED_BY_XERO_OPERATION",
        summary: "A retry is working on this invoice-clearing credit note now; check again when it finishes.",
        safeToAutoApply: false,
        details: { operationId: "operation_repairing_clearing", operationStatus: "RUNNING" },
        actions: [],
      })
    );
  });

  // #4757 review F1, through the shared dispatcher: a clearing note's PARTIAL
  // retry is not offered beside an allocation row in flight either - the retry
  // could allocate the note a second time beside it.
  it("MUTATION: offers no retry of a partial clearing note beside a pending allocation row, and reports that row (#4757)", async () => {
    const booking = makeBooking({
      status: "CANCELLED",
      payment: { ...makeBooking().payment, status: "FAILED" },
    });
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [booking],
        links: [
          {
            id: "link_clearing_note",
            localModel: "Booking",
            localId: "booking_1",
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: "cn_clear",
            xeroObjectNumber: "CN-9",
            xeroObjectUrl: null,
            role: "MODIFICATION_CREDIT_NOTE",
            active: true,
            metadata: null,
            createdAt: new Date("2026-05-03T00:00:00Z"),
            updatedAt: new Date("2026-05-03T00:00:00Z"),
          },
        ],
        operations: [
          makeOperation({
            id: "operation_partial_clearing",
            localModel: "Booking",
            localId: "booking_1",
            entityType: "CREDIT_NOTE",
            operationType: "CREATE",
            status: "PARTIAL",
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: "cn_clear",
            requestPayload: {
              invoiceId: "inv_primary",
              refundAmountCents: 10000,
              clearsUnpaidInvoice: true,
              allocations: [{ invoiceId: "inv_primary", amountCents: 10000 }],
            },
          }),
          makeOperation({
            id: "operation_live_allocation",
            localModel: "Booking",
            localId: "booking_1",
            entityType: "ALLOCATION",
            operationType: "ALLOCATE",
            status: "PENDING",
            completedAt: null,
            createdAt: new Date("2026-07-01T00:00:00.000Z"), // queued just now: not stuck
            xeroObjectType: "ALLOCATION",
            xeroObjectId: null,
            requestPayload: { creditNoteId: "cn_clear", invoiceId: "inv_primary", amountCents: 10000 },
          }),
        ],
      }),
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    // The fixture's unrelated primary-invoice link backfill aside, nothing touches the note.
    expect(bookingReport.actions.map((action) => action.type)).toEqual(["SYNC_PAYMENT_PRIMARY_INVOICE_LINK"]);
    expect(bookingReport.findings).toContainEqual(
      expect.objectContaining({
        code: "BLOCKED_BY_XERO_OPERATION",
        summary: "A Xero invoice-clearing allocation operation is already pending or running.",
        safeToAutoApply: false,
        details: { operationId: "operation_live_allocation", operationStatus: "PENDING" },
        actions: [],
      })
    );
  });

  // #4757 review rounds 3-4: beside a spread clearing note's PARTIAL row, an
  // ALLOCATE row that is the note's own attempt (this note, a planned invoice
  // AND amount - Xero's key) never stands in the retry's way: the retry covers
  // it. Any other row (the old tool's evidence-sized allocation) is answered
  // first, so two keys are never both retried - deliberately unlike before
  // #4757, when the note's retry was offered beside any row.
  describe("a partial clearing note beside its own or another allocation row (#4757)", () => {
    const clearingLink = (overrides: Record<string, unknown>) => ({
      localModel: "Booking",
      localId: "booking_1",
      xeroObjectNumber: null,
      xeroObjectUrl: null,
      active: true,
      metadata: null,
      createdAt: new Date("2026-05-03T00:00:00Z"),
      updatedAt: new Date("2026-05-03T00:00:00Z"),
      ...overrides,
    });
    const allocationLink = (invoiceId: string, amountCents: number, role = "MODIFICATION_CREDIT_NOTE_ALLOCATION") =>
      clearingLink({
        id: `l_${invoiceId}_${role}`,
        xeroObjectType: "ALLOCATION",
        xeroObjectId: `alloc_${invoiceId}`,
        role,
        metadata: { creditNoteId: "cn_clear", invoiceId, amountCents },
      });
    const allocationRow = (id: string, invoiceId: string, amountCents: number, overrides: Record<string, unknown> = {}) =>
      makeOperation({
        id,
        localModel: "Booking",
        localId: "booking_1",
        entityType: "ALLOCATION",
        operationType: "ALLOCATE",
        status: "FAILED",
        xeroObjectType: "ALLOCATION",
        xeroObjectId: null,
        requestPayload: { creditNoteId: "cn_clear", invoiceId, amountCents },
        ...overrides,
      });
    const classifyClearing = async (
      allocationLinks: ReturnType<typeof clearingLink>[],
      allocationRows: ReturnType<typeof makeOperation>[],
      noteRowOverrides: Record<string, unknown> = {}
    ) => {
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        dependencies: createDependencies({
          bookings: [makeBooking({ status: "CANCELLED", payment: { ...makeBooking().payment, status: "FAILED" } })],
          links: [
            clearingLink({ id: "l_note", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_clear", role: "MODIFICATION_CREDIT_NOTE" }),
            ...allocationLinks,
          ],
          operations: [
            makeOperation({
              id: "operation_partial_clearing",
              localModel: "Booking",
              localId: "booking_1",
              entityType: "CREDIT_NOTE",
              operationType: "CREATE",
              status: "PARTIAL",
              xeroObjectType: "CREDIT_NOTE",
              xeroObjectId: "cn_clear",
              requestPayload: {
                invoiceId: "inv_primary",
                refundAmountCents: 10000,
                clearsUnpaidInvoice: true,
                allocations: [
                  { invoiceId: "inv_primary", amountCents: 6000 },
                  { invoiceId: "inv_supp", amountCents: 4000 },
                ],
              },
              ...noteRowOverrides,
            }),
            ...allocationRows,
          ],
        }),
        scope: { all: true },
      });
      return report.passes[0].bookings[0];
    };
    // The fixture's unrelated primary-invoice link backfill aside.
    const actionsOf = (bookingReport: Awaited<ReturnType<typeof classifyClearing>>) =>
      bookingReport.actions
        .filter((action) => action.type !== "SYNC_PAYMENT_PRIMARY_INVOICE_LINK")
        .map((action) => [action.type, action.safeToAutoApply, action.payload]);
    const expectNoteRetried = (bookingReport: Awaited<ReturnType<typeof classifyClearing>>) => {
      expect(actionsOf(bookingReport)).toEqual([["REQUEUE_XERO_OPERATION", true, { operationId: "operation_partial_clearing" }]]);
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "MISSING_CREDIT_NOTE_ALLOCATION",
          safeToAutoApply: true,
          details: { bookingId: "booking_1", creditNoteId: "cn_clear", operationId: "operation_partial_clearing" },
        })
      );
    };
    const expectOtherRowRetried = (bookingReport: Awaited<ReturnType<typeof classifyClearing>>) => {
      expect(actionsOf(bookingReport)).toEqual([["REQUEUE_XERO_OPERATION", true, { operationId: "operation_other_allocation" }]]);
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "BLOCKED_BY_XERO_OPERATION",
          safeToAutoApply: true,
          details: { operationId: "operation_other_allocation", operationStatus: "FAILED" },
        })
      );
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_CREDIT_NOTE_ALLOCATION");
    };

    it("MUTATION: retries the note's row, not its own FAILED attempt at the later invoice", async () => {
      expectNoteRetried(
        await classifyClearing([allocationLink("inv_primary", 6000)], [allocationRow("operation_own_allocation", "inv_supp", 4000)])
      );
    });

    it("MUTATION: retries the note's row - which covers the later invoices - when its first planned allocation was refused", async () => {
      expectNoteRetried(await classifyClearing([], [allocationRow("operation_own_allocation", "inv_primary", 6000)]));
    });

    it("MUTATION: retries the note's row, not its own attempt, after that attempt's generic retry linked it without the note's role", async () => {
      expectNoteRetried(
        await classifyClearing(
          [allocationLink("inv_primary", 6000, "CREDIT_NOTE_ALLOCATION")],
          [
            allocationRow("operation_own_allocation", "inv_primary", 6000),
            allocationRow("operation_own_allocation_retried", "inv_primary", 6000, {
              status: "SUCCEEDED",
              xeroObjectId: "alloc_inv_primary",
              createdAt: new Date("2026-05-04T00:00:00Z"),
            }),
          ]
        )
      );
    });

    // #4767: the generic retry of the note's own attempts linked every planned
    // invoice without the note's role. The note is whole, as its retry reads
    // it (`linkAllocatesClearingTarget`), so neither its retry nor a fresh
    // allocation is offered: the retry would send the same key to Xero again.
    it("MUTATION: offers nothing once role-less links of the note's own attempts cover every planned invoice (#4767)", async () => {
      const retried = (id: string, invoiceId: string, amountCents: number) =>
        allocationRow(id, invoiceId, amountCents, {
          status: "SUCCEEDED",
          xeroObjectId: `alloc_${invoiceId}`,
          createdAt: new Date("2026-05-04T00:00:00Z"),
        });
      const bookingReport = await classifyClearing(
        [allocationLink("inv_primary", 6000, "CREDIT_NOTE_ALLOCATION"), allocationLink("inv_supp", 4000, "CREDIT_NOTE_ALLOCATION")],
        [
          allocationRow("operation_own_primary", "inv_primary", 6000),
          retried("operation_own_primary_retried", "inv_primary", 6000),
          allocationRow("operation_own_supp", "inv_supp", 4000),
          retried("operation_own_supp_retried", "inv_supp", 4000),
        ]
      );

      expect(actionsOf(bookingReport)).toEqual([]);
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_CREDIT_NOTE_ALLOCATION");
    });

    it.each([
      ["another credit note", { creditNoteId: "cn_other" }],
      ["another amount", { amountCents: 4001 }],
      ["no recorded amount", { amountCents: undefined }],
    ])("MUTATION: still retries the note's row when the role-less link for its last invoice names %s (#4767)", async (_label, metadata) => {
      const rolelessSupp = clearingLink({
        id: "l_inv_supp_roleless",
        xeroObjectType: "ALLOCATION",
        xeroObjectId: "alloc_inv_supp",
        role: "CREDIT_NOTE_ALLOCATION",
        metadata: { creditNoteId: "cn_clear", invoiceId: "inv_supp", amountCents: 4000, ...metadata },
      });
      expectNoteRetried(await classifyClearing([allocationLink("inv_primary", 6000), rolelessSupp], []));
    });

    it("MUTATION: retries an evidence-sized allocation row, not the note's row, while nothing is allocated", async () => {
      expectOtherRowRetried(await classifyClearing([], [allocationRow("operation_other_allocation", "inv_primary", 10000)]));
    });

    it("MUTATION: retries an evidence-sized allocation row, not the note's row, once one planned allocation has landed", async () => {
      expectOtherRowRetried(
        await classifyClearing([allocationLink("inv_primary", 6000)], [allocationRow("operation_other_allocation", "inv_supp", 10000)])
      );
    });

    it.each([
      ["a planned amount against another invoice", "cn_clear", "inv_supp", 6000],
      ["a planned invoice and amount from another note", "cn_other", "inv_primary", 6000],
    ])("MUTATION: answers a row with %s first: not the note's own attempt", async (_label, creditNoteId, invoiceId, amountCents) => {
      expectOtherRowRetried(
        await classifyClearing([], [allocationRow("operation_other_allocation", "inv_primary", 0, { requestPayload: { creditNoteId, invoiceId, amountCents } })])
      );
    });

    // Round 5: a row resolved in Xero holds the note's retry back only when it
    // names this note; another note's hand-fixed allocation on the booking would
    // hold it back for good (main offered the retry beside it).
    it("MUTATION: retries the note's row beside a resolved allocation row naming another credit note", async () => {
      expectNoteRetried(
        await classifyClearing(
          [],
          [
            allocationRow("operation_other_note_resolved", "inv_primary", 2500, {
              manuallyResolvedAt: new Date("2026-06-30T21:00:00.000Z"),
              requestPayload: { creditNoteId: "cn_applied_credit", invoiceId: "inv_primary", amountCents: 2500 },
            }),
          ]
        )
      );
    });

    it("MUTATION: answers a resolved row naming this note at another invoice first, and offers nothing", async () => {
      const bookingReport = await classifyClearing(
        [],
        [allocationRow("operation_resolved_other_invoice", "inv_elsewhere", 6000, { manuallyResolvedAt: new Date("2026-06-30T21:00:00.000Z") })]
      );

      expect(actionsOf(bookingReport)).toEqual([]);
      expect(bookingReport.findings.map((finding) => finding.code)).toContain("RESOLVED_IN_XERO_BY_OFFICER");
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_CREDIT_NOTE_ALLOCATION");
    });

    it("MUTATION: answers the other row, not the own attempt listed ahead of it, from the dispatcher's match", async () => {
      expectOtherRowRetried(
        await classifyClearing(
          [],
          [allocationRow("operation_own_allocation", "inv_primary", 6000), allocationRow("operation_other_allocation", "inv_primary", 10000)]
        )
      );
    });

    it("MUTATION: asks a person to allocate the invoices left when its own attempt was resolved by hand, and offers nothing (S2)", async () => {
      const bookingReport = await classifyClearing(
        [],
        [allocationRow("operation_own_allocation", "inv_primary", 6000, { manuallyResolvedAt: new Date("2026-06-30T21:00:00.000Z") })]
      );

      expect(actionsOf(bookingReport)).toEqual([]);
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "MANUAL_REVIEW_REQUIRED",
          safeToAutoApply: false,
          details: {
            creditNoteId: "cn_clear",
            operationId: "operation_partial_clearing",
            resolvedOperationIds: ["operation_own_allocation"],
            unallocatedInvoices: [{ invoiceId: "inv_supp", amountCents: 4000 }],
          },
          actions: [],
        })
      );
    });

    it("reports the resolved attempt and offers nothing once every planned invoice is linked or done by hand (S2)", async () => {
      const bookingReport = await classifyClearing(
        [allocationLink("inv_supp", 4000)],
        [allocationRow("operation_own_allocation", "inv_primary", 6000, { manuallyResolvedAt: new Date("2026-06-30T21:00:00.000Z") })]
      );

      expect(actionsOf(bookingReport)).toEqual([]);
      expect(bookingReport.findings.map((finding) => finding.code)).toContain("RESOLVED_IN_XERO_BY_OFFICER");
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MANUAL_REVIEW_REQUIRED");
    });

    // #4762: a PARTIAL row the retry refuses is reported blocked, as for an
    // edit's note. Before, it fell through to the arm's own path, which could
    // queue the whole note (10000) against the primary invoice beside the
    // spread plan - the #3535 hazard - or, with one invoice linked, say nothing.
    const UNRETRYABLE_CLEARING_SUMMARY =
      "The invoice-clearing credit note's allocations did not all complete and its operation cannot be retried here - allocate the invoices left by hand in Xero so the cancelled unpaid booking's invoice closes.";
    const PRIMARY_LEFT = { invoiceId: "inv_primary", amountCents: 6000 };
    const SUPP_LEFT = { invoiceId: "inv_supp", amountCents: 4000 };
    it.each([
      ["nothing linked", [], [PRIMARY_LEFT, SUPP_LEFT]],
      ["the primary invoice linked", [allocationLink("inv_primary", 6000)], [SUPP_LEFT]],
      ["the supplementary invoice linked", [allocationLink("inv_supp", 4000)], [PRIMARY_LEFT]],
      // #4767: read as the note's retry reads it - a role-less link counts for
      // the same note, invoice and amount only.
      ["the primary invoice linked without the note's role", [allocationLink("inv_primary", 6000, "CREDIT_NOTE_ALLOCATION")], [SUPP_LEFT]],
      ["a role-less link at another amount", [allocationLink("inv_primary", 5999, "CREDIT_NOTE_ALLOCATION")], [PRIMARY_LEFT, SUPP_LEFT]],
    ])(
      "MUTATION: reports an unretryable partial clearing note blocked and queues nothing, with %s (#4762)",
      async (_label, links, unallocatedInvoices) => {
        const bookingReport = await classifyClearing(links, [], { replayable: false });

        expect(actionsOf(bookingReport)).toEqual([]);
        expect(bookingReport.findings).toContainEqual(
          expect.objectContaining({
            code: "BLOCKED_BY_XERO_OPERATION",
            severity: "warning",
            summary: UNRETRYABLE_CLEARING_SUMMARY,
            safeToAutoApply: false,
            details: {
              operationId: "operation_partial_clearing",
              operationStatus: "PARTIAL",
              retryUnsupportedReason: "This operation is not marked replayable.",
              unallocatedInvoices,
            },
            actions: [],
          })
        );
        const codes = bookingReport.findings.map((finding) => finding.code);
        expect(codes).not.toContain("MISSING_CREDIT_NOTE_ALLOCATION");
        expect(codes).not.toContain("MANUAL_REVIEW_REQUIRED");
        expect(bookingReport.actions.map((action) => action.type)).not.toContain("QUEUE_CREDIT_NOTE_ALLOCATION");
      }
    );

    // #4762 review F1: the note's own attempts resolved by hand count as done,
    // as for its retry (S2) - never a standing allocate-by-hand on a finished note.
    it("MUTATION: reports an unretryable clearing note done when its own attempts resolved by hand leave nothing (#4762 F1)", async () => {
      const bookingReport = await classifyClearing(
        [allocationLink("inv_supp", 4000)],
        [allocationRow("operation_own_allocation", "inv_primary", 6000, { manuallyResolvedAt: new Date("2026-06-30T21:00:00.000Z") })],
        { replayable: false }
      );

      expect(actionsOf(bookingReport)).toEqual([]);
      expect(bookingReport.findings.map((finding) => finding.code)).toContain("RESOLVED_IN_XERO_BY_OFFICER");
      expect(bookingReport.findings.map((finding) => finding.summary)).not.toContain(UNRETRYABLE_CLEARING_SUMMARY);
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_CREDIT_NOTE_ALLOCATION");
    });

    it("MUTATION: lists only the invoices neither linked nor resolved by hand for an unretryable clearing note (#4762 F1)", async () => {
      const bookingReport = await classifyClearing(
        [],
        [allocationRow("operation_own_allocation", "inv_primary", 6000, { manuallyResolvedAt: new Date("2026-06-30T21:00:00.000Z") })],
        { replayable: false }
      );

      expect(actionsOf(bookingReport)).toEqual([]);
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "BLOCKED_BY_XERO_OPERATION",
          summary: UNRETRYABLE_CLEARING_SUMMARY,
          safeToAutoApply: false,
          details: {
            operationId: "operation_partial_clearing",
            operationStatus: "PARTIAL",
            retryUnsupportedReason: "This operation is not marked replayable.",
            unallocatedInvoices: [SUPP_LEFT],
          },
        })
      );
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("RESOLVED_IN_XERO_BY_OFFICER");
    });

    // #4762 review round 3: another unresolved allocation row (the old tool's
    // evidence-sized one) goes first, as beside the note's retry (#4757 S1) -
    // an allocate-by-hand beside its later retry would allocate the credit twice.
    it("MUTATION: retries another FAILED allocation row first beside an unretryable clearing note, not an allocate-by-hand (#4762)", async () => {
      const bookingReport = await classifyClearing(
        [],
        [allocationRow("operation_other_allocation", "inv_primary", 10000)],
        { replayable: false }
      );

      expectOtherRowRetried(bookingReport);
      expect(bookingReport.findings.map((finding) => finding.summary)).not.toContain(UNRETRYABLE_CLEARING_SUMMARY);
    });

    // #4757 round 5: one resolved in Xero for another note is that note's concern.
    it("MUTATION: an allocation row resolved for another note does not hold back an unretryable clearing note's report (#4762)", async () => {
      const bookingReport = await classifyClearing(
        [],
        [
          allocationRow("operation_other_note_allocation", "inv_primary", 6000, {
            manuallyResolvedAt: new Date("2026-06-30T21:00:00.000Z"),
            requestPayload: { creditNoteId: "cn_other", invoiceId: "inv_primary", amountCents: 6000 },
          }),
        ],
        { replayable: false }
      );

      expect(actionsOf(bookingReport)).toEqual([]);
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "BLOCKED_BY_XERO_OPERATION",
          summary: UNRETRYABLE_CLEARING_SUMMARY,
          details: {
            operationId: "operation_partial_clearing",
            operationStatus: "PARTIAL",
            retryUnsupportedReason: "This operation is not marked replayable.",
            unallocatedInvoices: [PRIMARY_LEFT, SUPP_LEFT],
          },
        })
      );
    });

    // #4762 review round 4: a redacted plan names no own attempt, so a row
    // resolved by hand for this note may be part of it only - it never answers
    // for the whole note - and the invoices left are unknown (null), never an
    // empty list that would read as none left.
    const redactedPlan = {
      requestPayload: {
        invoiceId: "inv_primary",
        refundAmountCents: 10000,
        clearsUnpaidInvoice: true,
        allocations: [
          { invoiceId: REDACTED_SECRET, amountCents: 6000 },
          { invoiceId: "inv_supp", amountCents: 4000 },
        ],
      },
    };
    const expectRedactedNoteBlocked = (bookingReport: Awaited<ReturnType<typeof classifyClearing>>) => {
      expect(actionsOf(bookingReport)).toEqual([]);
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "BLOCKED_BY_XERO_OPERATION",
          summary: UNRETRYABLE_CLEARING_SUMMARY,
          safeToAutoApply: false,
          details: {
            operationId: "operation_partial_clearing",
            operationStatus: "PARTIAL",
            retryUnsupportedReason: new RedactedClearingPlanError().message,
            unallocatedInvoices: null,
          },
          actions: [],
        })
      );
    };

    it("MUTATION: reports a redacted-plan clearing note blocked, the invoices left unknown (#4762 round 4)", async () => {
      expectRedactedNoteBlocked(await classifyClearing([], [], redactedPlan));
    });

    it("MUTATION: a row resolved by hand does not answer for a redacted-plan clearing note (#4762 round 4)", async () => {
      const bookingReport = await classifyClearing(
        [],
        [allocationRow("operation_hand_supp", "inv_supp", 4000, { manuallyResolvedAt: new Date("2026-06-30T21:00:00.000Z") })],
        redactedPlan
      );

      expectRedactedNoteBlocked(bookingReport);
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("RESOLVED_IN_XERO_BY_OFFICER");
    });

    // #4762 review F2: an allocation in flight beside a note the retry refuses
    // is reported first (#4757 F1) - never an allocate-by-hand instruction
    // beside it, a second route to the same allocation.
    it.each(["PENDING", "RUNNING", "WAITING_PAYMENT"])(
      "MUTATION: reports a %s allocation row beside an unretryable clearing note, not an allocate-by-hand (#4762 F2)",
      async (status) => {
        const bookingReport = await classifyClearing(
          [],
          [
            allocationRow("operation_live_allocation", "inv_primary", 6000, {
              status,
              completedAt: null,
              createdAt: new Date("2026-07-01T00:00:00.000Z"), // queued just now: not stuck
            }),
          ],
          { replayable: false }
        );

        expect(actionsOf(bookingReport)).toEqual([]);
        expect(bookingReport.findings).toContainEqual(
          expect.objectContaining({
            code: "BLOCKED_BY_XERO_OPERATION",
            summary: "A Xero invoice-clearing allocation operation is already pending or running.",
            safeToAutoApply: false,
            details: { operationId: "operation_live_allocation", operationStatus: status },
            actions: [],
          })
        );
        expect(bookingReport.findings.map((finding) => finding.summary)).not.toContain(UNRETRYABLE_CLEARING_SUMMARY);
        expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_CREDIT_NOTE_ALLOCATION");
      }
    );
  });

  it("MUTATION: another note's running row does not stand in for this PARTIAL note's retry (#4259)", async () => {
    const booking = makeBooking({
      status: "CANCELLED",
      payment: { ...makeBooking().payment, status: "FAILED" },
    });
    const clearingRow = (overrides: Record<string, unknown>) =>
      makeOperation({
        localModel: "Booking",
        localId: "booking_1",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        xeroObjectType: "CREDIT_NOTE",
        requestPayload: {
          invoiceId: "inv_primary",
          refundAmountCents: 10000,
          clearsUnpaidInvoice: true,
          allocations: [{ invoiceId: "inv_primary", amountCents: 10000 }],
        },
        ...overrides,
      });
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [booking],
        links: [
          {
            id: "link_clearing_note",
            localModel: "Booking",
            localId: "booking_1",
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: "cn_clear",
            xeroObjectNumber: "CN-9",
            xeroObjectUrl: null,
            role: "MODIFICATION_CREDIT_NOTE",
            active: true,
            metadata: null,
            createdAt: new Date("2026-05-03T00:00:00Z"),
            updatedAt: new Date("2026-05-03T00:00:00Z"),
          },
        ],
        operations: [
          clearingRow({ id: "operation_partial_clearing", status: "PARTIAL", xeroObjectId: "cn_clear" }),
          clearingRow({ id: "operation_other_note", status: "RUNNING", lastErrorCode: XERO_PARTIAL_REPAIR_RUNNING_CODE, xeroObjectId: "cn_other" }),
        ],
      }),
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings).toContainEqual(
      expect.objectContaining({ code: "MISSING_CREDIT_NOTE_ALLOCATION", safeToAutoApply: true })
    );
  });

  // #3535 delta D1: a PARTIAL clearing row stays PARTIAL after its repair, so
  // the arm must stop once every planned invoice has an allocation link.
  it("stands down on a partial clearing note whose planned allocations have all landed (#3535)", async () => {
    const booking = makeBooking({
      status: "CANCELLED",
      payment: { ...makeBooking().payment, status: "FAILED" },
    });
    const link = (overrides: Record<string, unknown>) => ({
      localModel: "Booking",
      localId: "booking_1",
      xeroObjectNumber: null,
      xeroObjectUrl: null,
      active: true,
      metadata: null,
      createdAt: new Date("2026-05-03T00:00:00Z"),
      updatedAt: new Date("2026-05-03T00:00:00Z"),
      ...overrides,
    });
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [booking],
        links: [
          link({ id: "l_note", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_clear", role: "MODIFICATION_CREDIT_NOTE" }),
          link({
            id: "l_a1",
            xeroObjectType: "ALLOCATION",
            xeroObjectId: "alloc_1",
            role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
            metadata: { creditNoteId: "cn_clear", invoiceId: "inv_primary", amountCents: 6000 },
          }),
          link({
            id: "l_a2",
            xeroObjectType: "ALLOCATION",
            xeroObjectId: "alloc_2",
            role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
            metadata: { creditNoteId: "cn_clear", invoiceId: "inv_supp", amountCents: 4000 },
          }),
        ],
        operations: [
          makeOperation({
            id: "operation_partial_clearing",
            localModel: "Booking",
            localId: "booking_1",
            entityType: "CREDIT_NOTE",
            operationType: "CREATE",
            status: "PARTIAL",
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: "cn_clear",
            requestPayload: {
              invoiceId: "inv_primary",
              refundAmountCents: 10000,
              clearsUnpaidInvoice: true,
              allocations: [
                { invoiceId: "inv_primary", amountCents: 6000 },
                { invoiceId: "inv_supp", amountCents: 4000 },
              ],
            },
          }),
        ],
      }),
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.map((finding) => finding.code)).not.toContain(
      "MISSING_CREDIT_NOTE_ALLOCATION"
    );
    expect(
      bookingReport.actions.some((action) =>
        JSON.stringify(action.payload).includes("operation_partial_clearing")
      )
    ).toBe(false);
  });

  // #3535 delta D4: a note the late-cash arm retired means the member paid; and
  // a note refused for a shortfall is a person's to look at, never auto-retried.
  it("proposes no clearing note after cash retired one, and never auto-retries a shortfall (#3535)", async () => {
    const cancelledUnpaid = () =>
      makeBooking({
        status: "CANCELLED",
        payment: { ...makeBooking().payment, status: "FAILED" },
      });
    // #3639 delta D2: the late-cash arm that retires the note also SETTLES the
    // payment, so the retired case is a captured payment, as in production.
    const cancelledPaidLate = () =>
      makeBooking({
        status: "CANCELLED",
        payment: { ...makeBooking().payment, status: "SUCCEEDED" },
      });
    const clearingOp = (overrides: Record<string, unknown>) =>
      makeOperation({
        localModel: "Booking",
        localId: "booking_1",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        queueType: "MODIFICATION_CREDIT_NOTE",
        xeroObjectType: null,
        xeroObjectId: null,
        requestPayload: { queueType: "MODIFICATION_CREDIT_NOTE", bookingId: "booking_1", refundAmountCents: 10000 },
        ...overrides,
      });

    const retired = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [cancelledPaidLate()],
        operations: [clearingOp({ id: "op_retired", status: "CANCELLED" })],
      }),
      scope: { all: true },
    });
    const retiredBooking = retired.passes[0].bookings[0];
    expect(retiredBooking.actions.map((action) => action.type)).not.toContain(
      "QUEUE_MODIFICATION_CREDIT_NOTE"
    );
    expect(retiredBooking.findings.map((finding) => finding.code)).not.toContain(
      "CANCELLED_BOOKING_OPEN_INVOICE"
    );
    expect(retiredBooking.findings).toContainEqual(
      expect.objectContaining({
        severity: "info",
        safeToAutoApply: false,
        summary: expect.stringContaining("if Money to settle has an open task for this booking, it still needs doing"),
      })
    );
    // One home for the sentence (delta D2): it appears once.
    expect(
      retiredBooking.findings.filter((f) => f.summary.startsWith(RETIRED_CLEARING_NOTE_FINDING)),
    ).toHaveLength(1);

    // ALP-1198 (`INV-INT-058`): a copy closed because its note may be, or is, in Xero already retired nothing.
    for (const skipped of ["earlier-send-unanswered", "resolved-in-xero"]) {
      const heldCopy = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        dependencies: createDependencies({
          bookings: [cancelledPaidLate()],
          operations: [clearingOp({ id: "op_copy", status: "CANCELLED", responsePayload: { skipped } })],
        }),
        scope: { all: true },
      });
      expect(heldCopy.passes[0].bookings[0].findings.filter((f) => f.summary.startsWith(RETIRED_CLEARING_NOTE_FINDING))).toEqual([]);
    }

    const shortfall = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [cancelledUnpaid()],
        operations: [
          clearingOp({
            id: "op_shortfall",
            status: "FAILED",
            lastErrorMessage:
              "The booking's open Xero invoices owe $0.00, less than this $100.00 invoice-clearing credit note; nothing was created.",
          }),
        ],
      }),
      scope: { all: true },
    });
    const shortfallBooking = shortfall.passes[0].bookings[0];
    expect(shortfallBooking.findings).toContainEqual(
      expect.objectContaining({ code: "MANUAL_REVIEW_REQUIRED", safeToAutoApply: false })
    );
    expect(shortfallBooking.actions.map((action) => action.type)).not.toContain(
      "REQUEUE_XERO_OPERATION"
    );
    expect(shortfallBooking.actions.some((action) => action.safeToAutoApply && action.type !== "SYNC_PAYMENT_PRIMARY_INVOICE_LINK")).toBe(false);
  });

  // #3643 (`INV-PAY-107`): a part payment leaves only a PAYMENT link locally.
  // A cancelled booking whose invoice carries one is owed less than a full
  // clearing note, so the tool neither queues nor retries one - manual review.
  it("never auto-queues or auto-retries a full clearing note over a recorded part payment (#3643)", async () => {
    const cancelledUnpaid = () =>
      makeBooking({
        status: "CANCELLED",
        payment: { ...makeBooking().payment, status: "FAILED" },
      });
    const partPayment = (overrides: Record<string, unknown> = {}) => ({
      id: "link_part_payment",
      localModel: "Payment",
      localId: "payment_1",
      xeroObjectType: "PAYMENT",
      xeroObjectId: "xero_payment_1",
      xeroObjectNumber: null,
      xeroObjectUrl: null,
      role: "INVOICE_PAYMENT",
      active: true,
      metadata: { invoiceId: "invoice_1", amount: 50, status: "AUTHORISED" },
      createdAt: new Date("2026-05-03T00:00:00Z"),
      updatedAt: new Date("2026-05-03T00:00:00Z"),
      ...overrides,
    });
    const expectManualReviewOnly = (report: Awaited<ReturnType<typeof runBookingXeroRepair>>) => {
      const bookingReport = report.passes[0].bookings[0];
      const types = bookingReport.actions.map((action) => action.type);
      expect(types).not.toContain("QUEUE_MODIFICATION_CREDIT_NOTE");
      expect(types).not.toContain("REQUEUE_XERO_OPERATION");
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain(
        "CANCELLED_BOOKING_OPEN_INVOICE"
      );
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "MANUAL_REVIEW_REQUIRED",
          severity: "manual_review",
          safeToAutoApply: false,
        })
      );
    };

    // No clearing operation yet: without the link this is the queue arm.
    expectManualReviewOnly(
      await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        dependencies: createDependencies({ bookings: [cancelledUnpaid()], links: [partPayment()] }),
        scope: { all: true },
      })
    );

    // A replayable FAILED clearing operation: without the link, the retry arm.
    expectManualReviewOnly(
      await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        dependencies: createDependencies({
          bookings: [cancelledUnpaid()],
          links: [partPayment()],
          operations: [
            makeOperation({
              id: "op_failed_clearing",
              localModel: "Booking",
              localId: "booking_1",
              entityType: "CREDIT_NOTE",
              operationType: "CREATE",
              queueType: "MODIFICATION_CREDIT_NOTE",
              status: "FAILED",
              xeroObjectType: null,
              xeroObjectId: null,
              lastErrorMessage: "Xero timed out",
              requestPayload: {
                queueType: "MODIFICATION_CREDIT_NOTE",
                bookingId: "booking_1",
                refundAmountCents: 10000,
              },
            }),
          ],
        }),
        scope: { all: true },
      })
    );

    // The part payment on an edit's SUPPLEMENTARY invoice counts the same way.
    expectManualReviewOnly(
      await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        dependencies: createDependencies({
          bookings: [
            makeBooking({
              status: "CANCELLED",
              payment: { ...makeBooking().payment, status: "FAILED" },
              modifications: [
                {
                  id: "mod_1",
                  bookingId: "booking_1",
                  modificationType: "DATE_CHANGE",
                  priceDiffCents: 0,
                  changeFeeCents: 0,
                  createdAt: new Date("2026-05-02T00:00:00Z"),
                },
              ],
            }),
          ],
          links: [
            partPayment({
              id: "link_supp_payment",
              localModel: "BookingModification",
              localId: "mod_1",
              role: "SUPPLEMENTARY_INVOICE_PAYMENT",
            }),
          ],
        }),
        scope: { all: true },
      })
    );

    // #3643 D2: the cancel path recorded the part payment as the receipt and
    // its unpaid-rest note failed - no note link has been recorded yet. Still
    // manual review, never a full-size re-queue or an auto-retry.
    expectManualReviewOnly(
      await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        dependencies: createDependencies({
          bookings: [recognisedPartPaymentBooking()],
          operations: [restNoteOperation({ lastErrorMessage: "Xero timed out" })],
        }),
        scope: { all: true },
      })
    );

    // A reversed (DELETED) payment is not money held: the queue arm is back.
    const reversed = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [cancelledUnpaid()],
        links: [partPayment({ metadata: { amount: 50, status: "DELETED" } })],
      }),
      scope: { all: true },
    });
    expect(reversed.passes[0].bookings[0].actions.map((action) => action.type)).toContain(
      "QUEUE_MODIFICATION_CREDIT_NOTE"
    );
  });

  // #3643 F1: a recognised booking enters the arm only while the rest its
  // cancel queued a note for is still owed. Paid in full at the cancel (no rest
  // note) or a rest an officer cleared by hand and marked resolved in Xero is
  // nothing owed, and the booking must not be flagged forever.
  it("stops flagging a recognised part payment once nothing is owed (#3643 F1)", async () => {
    const invoicePayment = paymentLink({
      id: "link_invoice_payment",
      xeroObjectType: "PAYMENT",
      xeroObjectId: "xero_payment_1",
      role: "INVOICE_PAYMENT",
      metadata: { invoiceId: "inv_primary", amount: 50, status: "AUTHORISED" },
    });
    const accountCreditNote = paymentLink({
      id: "link_account_credit_note",
      xeroObjectType: "CREDIT_NOTE",
      xeroObjectId: "cn_account_credit",
      role: "ACCOUNT_CREDIT_NOTE",
      metadata: { status: "AUTHORISED" },
    });
    const shortfall =
      "The booking's open Xero invoices owe $0.00, less than this $50.00 invoice-clearing credit note; nothing was created.";
    const classify = async (receiptCents: number, operations: any[]) =>
      (
        await runBookingXeroRepair(CLUB_FORMAT_TEST, {
          dependencies: createDependencies({
            bookings: [recognisedPartPaymentBooking(receiptCents)],
            links: [invoicePayment, accountCreditNote],
            operations,
          }),
          scope: { all: true },
        })
      ).passes[0].bookings[0];
    const expectQuiet = (bookingReport: Awaited<ReturnType<typeof classify>>) => {
      expect(
        bookingReport.findings.filter((finding) => finding.severity === "manual_review")
      ).toEqual([]);
      const types = bookingReport.actions.map((action) => action.type);
      expect(types).not.toContain("QUEUE_MODIFICATION_CREDIT_NOTE");
      expect(types).not.toContain("REQUEUE_XERO_OPERATION");
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain(
        "CANCELLED_BOOKING_OPEN_INVOICE"
      );
    };

    // Paid in full at the cancel: the whole amount became account credit and
    // the cancel queued no rest note.
    expectQuiet(await classify(10000, []));

    // The rest cleared by hand in Xero: its refused note is marked resolved.
    expectQuiet(
      await classify(5000, [
        restNoteOperation({
          lastErrorMessage: shortfall,
          manuallyResolvedAt: new Date("2026-05-05T00:00:00Z"),
        }),
      ])
    );

    // The rest still owed: the same refused note, unresolved, is manual review.
    const owed = await classify(5000, [restNoteOperation({ lastErrorMessage: shortfall })]);
    expect(owed.findings).toContainEqual(
      expect.objectContaining({
        code: "MANUAL_REVIEW_REQUIRED",
        severity: "manual_review",
        safeToAutoApply: false,
      })
    );
    expect(owed.actions.map((action) => action.type)).not.toContain("REQUEUE_XERO_OPERATION");

    // Still owed and still queued: reported as pending, never re-queued.
    const pending = await classify(5000, [restNoteOperation({ status: "PENDING" })]);
    expect(pending.findings.map((finding) => finding.code)).toContain(
      "BLOCKED_BY_XERO_OPERATION"
    );
    expect(pending.actions.map((action) => action.type)).not.toContain(
      "QUEUE_MODIFICATION_CREDIT_NOTE"
    );
  });

  // #3643 (owner decision 28 Sep 2026, `INV-PAY-107`): a DECISION 2 cancel
  // raised a hand-back task for the payment. The manual-review finding stays
  // while the task is open and goes quiet once a treasurer has closed it (a
  // review closes only as DISMISSED; COMPLETED is kept here as the loader's
  // status test covers it) - and a quiet booking never falls through to a full
  // note.
  it("quiets the part-payment finding once its hand-back task is closed (#3643)", async () => {
    const report = async (status?: "OPEN" | "COMPLETED" | "DISMISSED") =>
      (
        await runBookingXeroRepair(CLUB_FORMAT_TEST, {
          dependencies: createDependencies({
            bookings: [
              makeBooking({
                status: "CANCELLED",
                payment: { ...makeBooking().payment, status: "FAILED" },
              }),
            ],
            links: [
              paymentLink({
                id: "link_part_payment",
                xeroObjectType: "PAYMENT",
                xeroObjectId: "xero_payment_1",
                role: "INVOICE_PAYMENT",
                metadata: { invoiceId: "inv_primary", amount: 50, status: "AUTHORISED" },
              }),
            ],
            partPaymentReviewTasks: status
              ? [{ bookingId: "booking_1", partPaymentReviewPaymentId: "payment_1", status }]
              : [],
          }),
          scope: { all: true },
        })
      ).passes[0].bookings[0];
    const partPaymentFinding = expect.objectContaining({
      code: "MANUAL_REVIEW_REQUIRED",
      severity: "manual_review",
      summary: expect.stringContaining("has a payment recorded against it"),
    });

    for (const status of [undefined, "OPEN"] as const) {
      expect((await report(status)).findings).toContainEqual(partPaymentFinding);
    }
    for (const status of ["COMPLETED", "DISMISSED"] as const) {
      const closed = await report(status);
      expect(closed.findings).not.toContainEqual(partPaymentFinding);
      expect(
        closed.findings.filter((finding) =>
          ["manual_review", "critical"].includes(finding.severity),
        ),
      ).toEqual([]);
      expect(closed.actions.map((action) => action.type)).not.toContain(
        "QUEUE_MODIFICATION_CREDIT_NOTE",
      );
    }
  });

  // #3643 (task-queue review F2): an OPEN review is the cancel's own proof
  // that money was recorded against the invoice. With NO local PAYMENT link (an
  // over/prepayment allocation, or a link the inbound sync has not written yet)
  // the booking must still be manual review, never the critical full-size
  // clearing note offered for auto-apply.
  it("treats an open part-payment review as a recorded payment when the local link is absent (#3643)", async () => {
    const report = async (reviewOpen: boolean) =>
      (
        await runBookingXeroRepair(CLUB_FORMAT_TEST, {
          dependencies: createDependencies({
            bookings: [
              makeBooking({
                status: "CANCELLED",
                payment: { ...makeBooking().payment, status: "FAILED" },
              }),
            ],
            partPaymentReviewTasks: reviewOpen
              ? [{ bookingId: "booking_1", partPaymentReviewPaymentId: "payment_1", status: "OPEN" }]
              : [],
          }),
          scope: { all: true },
        })
      ).passes[0].bookings[0];

    const open = await report(true);
    expect(open.findings).toContainEqual(
      expect.objectContaining({
        code: "MANUAL_REVIEW_REQUIRED",
        severity: "manual_review",
        safeToAutoApply: false,
        summary: expect.stringContaining("has a payment recorded against it"),
      }),
    );
    expect(open.findings.filter((finding) => finding.severity === "critical")).toEqual([]);
    expect(open.actions.map((action) => action.type)).not.toContain(
      "QUEUE_MODIFICATION_CREDIT_NOTE",
    );

    // The control: with no review and no link, the ordinary full-size note is
    // what the tool offers, so the review is what changed the answer.
    const none = await report(false);
    expect(none.actions.map((action) => action.type)).toContain(
      "QUEUE_MODIFICATION_CREDIT_NOTE",
    );
  });

  // #3643 F2: the ORGANISATION late-cash arm retires the pending clearing note
  // and raises a hand-back task; it settles no payment and writes no account
  // credit note. That retired note beside the hand-back is still "cash arrived,
  // none owed" - never a manual review, and never a full clearing note.
  it("reads a retired clearing note beside an organisation hand-back as cash arrived (#3643 F2)", async () => {
    const orgBooking = () =>
      makeBooking({
        status: "CANCELLED",
        memberId: null,
        organisationId: "org_1",
        payment: { ...makeBooking().payment, status: "PENDING", stripePaymentIntentId: null },
      });
    const retiredNote = restNoteOperation({
      id: "op_retired",
      status: "CANCELLED",
      requestPayload: {
        queueType: "MODIFICATION_CREDIT_NOTE",
        bookingId: "booking_1",
        refundAmountCents: 10000,
        clearsUnpaidInvoice: true,
      },
    });
    const invoicePayment = paymentLink({
      id: "link_invoice_payment",
      xeroObjectType: "PAYMENT",
      xeroObjectId: "xero_payment_1",
      role: "INVOICE_PAYMENT",
      metadata: { invoiceId: "inv_primary", amount: 100, status: "AUTHORISED" },
    });
    const handBackTasks = [{ bookingId: "booking_1", paymentId: "payment_1" }];

    // With the inbound payment link, and without it (the queue arm's shape).
    for (const links of [[invoicePayment], []]) {
      const bookingReport = (
        await runBookingXeroRepair(CLUB_FORMAT_TEST, {
          dependencies: createDependencies({
            bookings: [orgBooking()],
            links,
            operations: [retiredNote],
            handBackTasks,
          }),
          scope: { all: true },
        })
      ).passes[0].bookings[0];
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          severity: "info",
          summary: expect.stringContaining("if Money to settle has an open task for this booking, it still needs doing"),
        })
      );
      expect(
        bookingReport.findings.filter((finding) => finding.severity === "manual_review")
      ).toEqual([]);
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain(
        "CANCELLED_BOOKING_OPEN_INVOICE"
      );
      expect(bookingReport.actions.map((action) => action.type)).not.toContain(
        "QUEUE_MODIFICATION_CREDIT_NOTE"
      );
    }
  });

  // #3643: an officer's "resolved in Xero" mark on a refused clearing note
  // counts for an ordinary (unrecognised) cancelled unpaid booking too - the
  // same rule the recognised rest note follows. #3535's shortfall finding goes
  // quiet, and the booking never falls through to a retry or a re-queue.
  it("honours the resolved-in-Xero mark on a shortfall-refused clearing note (#3643)", async () => {
    const shortfallNote = (overrides: Record<string, unknown> = {}) =>
      restNoteOperation({
        requestPayload: {
          queueType: "MODIFICATION_CREDIT_NOTE",
          bookingId: "booking_1",
          refundAmountCents: 10000,
          clearsUnpaidInvoice: true,
        },
        lastErrorMessage:
          "The booking's open Xero invoices owe $0.00, less than this $100.00 invoice-clearing credit note; nothing was created.",
        ...overrides,
      });
    const classify = async (operations: any[]) =>
      (
        await runBookingXeroRepair(CLUB_FORMAT_TEST, {
          dependencies: createDependencies({
            bookings: [
              makeBooking({
                status: "CANCELLED",
                payment: { ...makeBooking().payment, status: "FAILED" },
              }),
            ],
            operations,
          }),
          scope: { all: true },
        })
      ).passes[0].bookings[0];

    const resolved = await classify([
      shortfallNote({ manuallyResolvedAt: new Date("2026-05-05T00:00:00Z") }),
    ]);
    expect(
      resolved.findings.filter((finding) => finding.severity === "manual_review")
    ).toEqual([]);
    expect(resolved.findings.map((finding) => finding.code)).not.toContain(
      "BLOCKED_BY_XERO_OPERATION"
    );
    expect(resolved.findings.map((finding) => finding.code)).not.toContain(
      "CANCELLED_BOOKING_OPEN_INVOICE"
    );
    const resolvedTypes = resolved.actions.map((action) => action.type);
    expect(resolvedTypes).not.toContain("REQUEUE_XERO_OPERATION");
    expect(resolvedTypes).not.toContain("QUEUE_MODIFICATION_CREDIT_NOTE");

    // Control: the same refused note, unmarked, is still #3535's manual review.
    const unresolved = await classify([shortfallNote()]);
    expect(unresolved.findings).toContainEqual(
      expect.objectContaining({
        code: "MANUAL_REVIEW_REQUIRED",
        severity: "manual_review",
        summary: expect.stringContaining("owe less than it"),
      })
    );
  });

  // #3643: a recognised booking's clearing note covers only the unpaid rest,
  // so its missing allocation is sized from the note's own recorded amount -
  // the figure the cancel queued - never the booking's full clearing amount.
  it("sizes a recognised rest note's missing allocation from the note itself (#3643)", async () => {
    const createdRestNote = (requestPayload: unknown) =>
      restNoteOperation({
        status: "SUCCEEDED",
        xeroObjectType: "CREDIT_NOTE",
        xeroObjectId: "cn_rest",
        requestPayload,
        responsePayload: null,
      });
    const classify = async (operations: any[]) =>
      (
        await runBookingXeroRepair(CLUB_FORMAT_TEST, {
          dependencies: createDependencies({
            bookings: [recognisedPartPaymentBooking()],
            operations,
          }),
          scope: { all: true },
        })
      ).passes[0].bookings[0];

    const sized = await classify([
      createdRestNote({
        queueType: "MODIFICATION_CREDIT_NOTE",
        bookingId: "booking_1",
        refundAmountCents: 4000,
        clearsUnpaidInvoice: true,
        clearsUnpaidBalance: true,
      }),
    ]);
    const allocation = sized.actions.find(
      (action) => action.type === "QUEUE_CREDIT_NOTE_ALLOCATION"
    );
    expect(allocation?.payload).toMatchObject({ creditNoteId: "cn_rest", amountCents: 4000 });
    expect(sized.findings).toContainEqual(
      expect.objectContaining({
        code: "MISSING_CREDIT_NOTE_ALLOCATION",
        details: expect.objectContaining({ amountCents: 4000 }),
      })
    );

    // No recorded amount at all: a person allocates it, never a full-size guess.
    const unsized = await classify([createdRestNote(null)]);
    expect(unsized.actions.map((action) => action.type)).not.toContain(
      "QUEUE_CREDIT_NOTE_ALLOCATION"
    );
    expect(unsized.findings).toContainEqual(
      expect.objectContaining({
        code: "MANUAL_REVIEW_REQUIRED",
        severity: "manual_review",
        safeToAutoApply: false,
      })
    );
  });

  // #3535 (`INV-PAY-017`): the arm sizes the note with the release's and the
  // cancel path's own helper — applied credit already allocated to the invoice
  // is not cleared twice, and a fully allocated invoice needs no note at all.
  it("sizes a cancelled unpaid booking's clearing note net of applied credit already allocated (#3535)", async () => {
    const cancelledUnpaid = () =>
      makeBooking({
        status: "CANCELLED",
        payment: { ...makeBooking().payment, status: "FAILED", changeFeeCents: 500 },
      });

    const partly = cancelledUnpaid();
    const partlyReport = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [partly],
        allocatedAppliedCreditByBookingId: { [partly.id]: 4000 },
      }),
      scope: { all: true },
    });
    expect(
      partlyReport.passes[0].bookings[0].actions.find(
        (candidate) => candidate.type === "QUEUE_MODIFICATION_CREDIT_NOTE"
      )?.payload
    ).toMatchObject({ refundAmountCents: 10000 + 500 - 4000 });

    const fully = cancelledUnpaid();
    const fullyReport = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [fully],
        allocatedAppliedCreditByBookingId: { [fully.id]: 10500 },
      }),
      scope: { all: true },
    });
    const fullyBooking = fullyReport.passes[0].bookings[0];
    expect(fullyBooking.actions.map((action) => action.type)).not.toContain(
      "QUEUE_MODIFICATION_CREDIT_NOTE"
    );
    expect(fullyBooking.findings.map((finding) => finding.code)).not.toContain(
      "CANCELLED_BOOKING_OPEN_INVOICE"
    );
  });

  // #5204 (`INV-PAY-017`, `INV-PAY-167`, `INV-PAY-168`): overpayment- and
  // prepayment-backed credit. Held cents are coverage, returning cents are not;
  // the arm queues no clearing note beside a return; a failed return or spend
  // is reported with its stored message and only ever retried.
  describe("overpayment-backed credit on a booking invoice (#5204)", () => {
    const cancelledUnpaid = () =>
      makeBooking({ status: "CANCELLED", payment: { ...makeBooking().payment, status: "FAILED", changeFeeCents: 500 } });
    const slice = (overrides: Record<string, unknown> = {}) => ({
      id: "slice_1",
      appliedToBookingId: "booking_1",
      xeroCashCreditId: "cash_1",
      heldCents: 0,
      returningCents: 0,
      xeroAllocationId: null,
      updatedAt: new Date("2026-06-20T00:00:00.000Z"),
      xeroCashCredit: { kind: "OVERPAYMENT", remainingCents: 0, syncedAt: new Date("2026-06-10T00:00:00.000Z") },
      ...overrides,
    });
    const cashReturnOp = (overrides: Record<string, unknown> = {}) =>
      makeOperation({
        id: "op_cash_return", localModel: "Payment", localId: "payment_1", entityType: "ALLOCATION", operationType: "DELETE",
        status: "FAILED", queueType: "APPLIED_CREDIT_CASH_RETURN", xeroObjectType: null, xeroObjectId: null, completedAt: null,
        correlationKey: "xero:v1:credit:credit_restore:cash-credit-return:v1",
        requestPayload: { queueType: "APPLIED_CREDIT_CASH_RETURN", bookingId: "booking_1", restorationCreditId: "credit_restore", clearReturnedCents: true },
        ...overrides,
      });
    const allocationOp = (overrides: Record<string, unknown> = {}) =>
      makeOperation({
        id: "op_cash_spend", localModel: "Payment", localId: "payment_1", entityType: "ALLOCATION", operationType: "ALLOCATE",
        status: "FAILED", queueType: "APPLIED_CREDIT_ALLOCATION", xeroObjectType: null, xeroObjectId: null, completedAt: null,
        requestPayload: { queueType: "APPLIED_CREDIT_ALLOCATION", bookingId: "booking_1" },
        ...overrides,
      });
    const run = async (state: Parameters<typeof createDependencies>[0]) =>
      (await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: createDependencies(state), scope: { all: true } })).passes[0].bookings[0];

    it("sizes the clearing note net of the overpayment cents still held, beside the credit-note cents", async () => {
      const booking = await run({
        bookings: [cancelledUnpaid()],
        allocatedAppliedCreditByBookingId: { booking_1: 4000 },
        heldCashCreditByBookingId: { booking_1: 2500 },
      });
      expect(booking.actions.find((action) => action.type === "QUEUE_MODIFICATION_CREDIT_NOTE")?.payload).toMatchObject({
        refundAmountCents: 10000 + 500 - 4000 - 2500,
      });
    });

    it("queues no clearing note when held overpayment cents cover the whole invoice", async () => {
      const booking = await run({ bookings: [cancelledUnpaid()], heldCashCreditByBookingId: { booking_1: 10500 } });
      expect(booking.actions.map((action) => action.type)).not.toContain("QUEUE_MODIFICATION_CREDIT_NOTE");
      expect(booking.findings.map((finding) => finding.code)).not.toContain("CANCELLED_BOOKING_OPEN_INVOICE");
    });

    it.each(["PENDING", "RUNNING", "FAILED"])("queues no clearing note beside a %s overpayment return", async (status) => {
      const booking = await run({
        bookings: [cancelledUnpaid()],
        operations: [cashReturnOp({ status, lastErrorCode: status === "FAILED" ? "CASH_CREDIT_RETURN_PERIOD_LOCKED" : null })],
        cashCreditSlices: [slice({ returningCents: 6000, xeroAllocationId: "alloc_1" })],
      });
      expect(booking.actions.map((action) => action.type)).not.toContain("QUEUE_MODIFICATION_CREDIT_NOTE");
      expect(booking.findings).toContainEqual(
        expect.objectContaining({
          code: "BLOCKED_BY_XERO_OPERATION",
          safeToAutoApply: false,
          details: { operationId: "op_cash_return", operationStatus: status },
        }),
      );
    });

    it("MUTATION: queues no clearing note while cents are still marked returning, even with no return operation on record", async () => {
      const booking = await run({ bookings: [cancelledUnpaid()], cashCreditSlices: [slice({ returningCents: 6000, xeroAllocationId: "alloc_1" })] });
      expect(booking.actions.map((action) => action.type)).not.toContain("QUEUE_MODIFICATION_CREDIT_NOTE");
      expect(booking.findings).toContainEqual(
        expect.objectContaining({
          code: "CASH_CREDIT_XERO_ALLOCATION_UNRESOLVED",
          severity: "warning",
          safeToAutoApply: false,
          actions: [],
          details: expect.objectContaining({ problem: "RETURN_NOT_QUEUED", cents: 6000, cashAllocationIds: ["slice_1"] }),
        }),
      );
    });

    it("reports a return Xero refused for a locked period in the owner's exact words, with a retry that is never auto-applied", async () => {
      const lockedMessage =
        "Xero could not return this credit because the accounting period is locked or closed. Finance needs to resolve this in Xero, then retry. The invoice has not been cleared.";
      const state = {
        bookings: [cancelledUnpaid()],
        operations: [cashReturnOp({ lastErrorCode: "CASH_CREDIT_RETURN_PERIOD_LOCKED", lastErrorMessage: lockedMessage })],
        cashCreditSlices: [
          slice({ returningCents: 6000, xeroAllocationId: "alloc_1" }),
          slice({ id: "slice_2", xeroCashCreditId: "cash_2", heldCents: 500, returningCents: 1500, xeroAllocationId: "alloc_2" }),
        ],
      };
      const booking = await run(state);
      const failed = booking.findings.filter((finding) => finding.code === "CASH_CREDIT_RETURN_FAILED");
      // One finding for the one failed operation, however many slices it holds up.
      expect(failed).toEqual([
        expect.objectContaining({
          severity: "critical",
          summary: lockedMessage,
          safeToAutoApply: false,
          details: {
            problem: "RETURN_FAILED",
            cents: 7500,
            cashAllocationIds: ["slice_1", "slice_2"],
            xeroCashCreditIds: ["cash_1", "cash_2"],
            operationId: "op_cash_return",
            operationStatus: "FAILED",
            lastErrorCode: "CASH_CREDIT_RETURN_PERIOD_LOCKED",
          },
          actions: [expect.objectContaining({ key: "retry:op_cash_return", type: "REQUEUE_XERO_OPERATION", safeToAutoApply: false })],
        }),
      ]);

      // --apply leaves the refused return alone: nothing is requeued and no note is queued.
      const deps = createDependencies(state);
      const applied = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true }, apply: true });
      expect(applied.passes[0].bookings[0].actions.find((action) => action.key === "retry:op_cash_return")?.status).toBe("planned");
      expect(deps.enqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
    });

    it("shows Xero's own reason for any other refused return, and auto-retries a return that failed without a refusal", async () => {
      const refused = await run({
        bookings: [cancelledUnpaid()],
        operations: [cashReturnOp({ lastErrorCode: "CASH_CREDIT_RETURN_REFUSED", lastErrorMessage: "Xero refused to return this credit: The invoice is part of a batch payment." })],
        cashCreditSlices: [slice({ returningCents: 6000, xeroAllocationId: "alloc_1" })],
      });
      expect(refused.findings).toContainEqual(
        expect.objectContaining({
          code: "CASH_CREDIT_RETURN_FAILED",
          summary: "Xero refused to return this credit: The invoice is part of a batch payment.",
          safeToAutoApply: false,
        }),
      );

      const transient = await run({
        bookings: [cancelledUnpaid()],
        operations: [cashReturnOp({ lastErrorCode: "503", lastErrorMessage: "Xero is unavailable" })],
        cashCreditSlices: [slice({ returningCents: 6000, xeroAllocationId: "alloc_1" })],
      });
      expect(transient.findings).toContainEqual(
        expect.objectContaining({
          code: "CASH_CREDIT_RETURN_FAILED",
          summary: "Xero is unavailable",
          safeToAutoApply: true,
          actions: [expect.objectContaining({ key: "retry:op_cash_return", safeToAutoApply: true })],
        }),
      );
    });

    it.each([
      ["CASH_CREDIT_CONTACT_MISMATCH", "The overpayment op-1 is not on the same Xero contact as invoice inv_primary, so Xero would refuse to apply it."],
      ["CASH_CREDIT_EXHAUSTED", "The overpayment op-1 no longer holds the $60.00 this booking needs from it (it was used or voided in Xero)."],
    ])("reports held cents Xero never confirmed after a %s refusal, with its message and no auto-retry", async (code, message) => {
      const booking = await run({
        bookings: [makeBooking()],
        operations: [makePrimaryInvoiceCreateOperation(), allocationOp({ lastErrorCode: code, lastErrorMessage: message })],
        cashCreditSlices: [slice({ heldCents: 6000 })],
      });
      expect(booking.findings.filter((finding) => finding.code === "CASH_CREDIT_SPEND_UNCONFIRMED")).toEqual([
        expect.objectContaining({
          severity: "critical",
          summary: message,
          safeToAutoApply: false,
          details: expect.objectContaining({ problem: "SPEND_FAILED", cents: 6000, operationId: "op_cash_spend", lastErrorCode: code }),
          actions: [expect.objectContaining({ key: "retry:op_cash_spend", type: "REQUEUE_XERO_OPERATION", safeToAutoApply: false })],
        }),
      ]);
      // Never a credit note in the overpayment's place.
      expect(booking.actions.map((action) => action.type).filter((type) => type.includes("CREDIT_NOTE"))).toEqual([]);
    });

    it("warns, with no action, when a refresh taken since shows the document short of an unconfirmed slice", async () => {
      const short = slice({ heldCents: 6000, xeroCashCredit: { kind: "PREPAYMENT", remainingCents: 2000, syncedAt: new Date("2026-06-25T00:00:00.000Z") } });
      const booking = await run({ bookings: [makeBooking()], operations: [makePrimaryInvoiceCreateOperation()], cashCreditSlices: [short] });
      expect(booking.findings.filter((finding) => finding.code === "CASH_CREDIT_SPEND_UNCONFIRMED")).toEqual([
        expect.objectContaining({
          severity: "warning",
          safeToAutoApply: false,
          actions: [],
          summary: expect.stringContaining("this prepayment held less in Xero than a booking still needs from it"),
          details: expect.objectContaining({ problem: "DOCUMENT_SHORT", cents: 6000 }),
        }),
      ]);
      // A reading older than the slice says nothing about it: the app's own allocations may explain it.
      const stale = await run({
        bookings: [makeBooking()],
        operations: [makePrimaryInvoiceCreateOperation()],
        cashCreditSlices: [slice({ heldCents: 6000, xeroCashCredit: { kind: "PREPAYMENT", remainingCents: 2000, syncedAt: new Date("2026-06-10T00:00:00.000Z") } })],
      });
      expect(stale.findings.map((finding) => finding.code)).not.toContain("CASH_CREDIT_SPEND_UNCONFIRMED");
    });

    it("reports a returned slice that still records a Xero allocation, and offers nothing", async () => {
      const booking = await run({
        bookings: [makeBooking()],
        operations: [makePrimaryInvoiceCreateOperation()],
        cashCreditSlices: [slice({ xeroAllocationId: "alloc_left" })],
      });
      expect(booking.findings.filter((finding) => finding.code === "CASH_CREDIT_XERO_ALLOCATION_UNRESOLVED")).toEqual([
        expect.objectContaining({
          severity: "warning",
          safeToAutoApply: false,
          actions: [],
          details: expect.objectContaining({ problem: "ALLOCATION_LEFT_BEHIND", cashAllocationIds: ["slice_1"] }),
        }),
      ]);
    });

    it("reports nothing for a booking with no unsettled slice", async () => {
      const booking = await run({ bookings: [makeBooking()], operations: [makePrimaryInvoiceCreateOperation()] });
      expect(booking.findings.map((finding) => finding.code).filter((code) => code.startsWith("CASH_CREDIT_"))).toEqual([]);
    });
  });

  describe("ordinary price-increase payment plan (#4413)", () => {
    /** A price increase the primary invoice, raised on 1 May, does not bill. */
    function ordinaryModification(overrides: Record<string, unknown> = {}) {
      return {
        id: "mod_1",
        bookingId: "booking_1",
        modificationType: "DATE_CHANGE",
        priceDiffCents: 2500,
        changeFeeCents: 500,
        createdAt: new Date("2026-05-02T00:00:00Z"),
        ...overrides,
      };
    }

    /** This edit's own Stripe additional request. Amount defaults to the $30 net. */
    function ordinaryRequest(overrides: Record<string, unknown> = {}) {
      return {
        id: "txn_ordinary",
        paymentId: "payment_1",
        kind: "ADDITIONAL",
        source: "STRIPE",
        stripePaymentIntentId: "pi_ordinary",
        amountCents: 3000,
        refundedAmountCents: 0,
        status: "PENDING",
        paymentMethodId: "pm_123",
        reason: "guest_add",
        withdrawnAt: null,
        bookingModificationId: "mod_1",
        createdAt: new Date("2026-05-02T01:00:00Z"),
        insertionSeq: 2,
        updatedAt: new Date("2026-05-02T01:00:00Z"),
        ...overrides,
      };
    }

    function bookingWith(transactions: unknown[], modification: Record<string, unknown> = ordinaryModification()) {
      return makeBooking({
        modifications: [modification],
        payment: { ...makeBooking().payment, transactions },
      });
    }

    async function repair(booking: ReturnType<typeof makeBooking>, extra: Record<string, unknown> = {}, apply = false) {
      const deps = createDependencies({
        bookings: [booking],
        operations: [makePrimaryInvoiceCreateOperation()],
        ...extra,
      });
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        apply,
        dependencies: deps,
        scope: { all: true },
      });
      return { report, deps, bookingReport: report.passes[0].bookings[0] };
    }

    function queueAction(bookingReport: { actions: Array<{ type: string; payload: Record<string, unknown>; status?: string; resultMessage?: string | null }> }) {
      return bookingReport.actions.find((action) => action.type === "QUEUE_SUPPLEMENTARY_INVOICE");
    }

    it("parks an unpaid live card ask on its intent and does not record a Stripe payment yet", async () => {
      const { bookingReport, deps } = await repair(bookingWith([ordinaryRequest()]), {}, true);

      expect(bookingReport.findings.map((finding) => finding.code)).toContain("MISSING_SUPPLEMENTARY_INVOICE");
      expect(queueAction(bookingReport)?.payload).toMatchObject({
        bookingModificationId: "mod_1",
        priceDiffCents: 2500,
        changeFeeCents: 500,
        recordPayment: true,
        waitForConfirmedAdditionalPayment: true,
        paymentIntentId: "pi_ordinary",
        chargeKind: "ordinary",
      });
      expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
        expect.objectContaining({ bookingModificationId: "mod_1", priceDiffCents: 2500, changeFeeCents: 500 }),
        {
          recordPayment: true,
          waitForConfirmedAdditionalPayment: true,
          paymentIntentId: "pi_ordinary",
        },
      );
      expect(deps.releaseXeroSupplementaryInvoiceOperationsForPaymentIntent).not.toHaveBeenCalled();
      expect(deps.followSupersededAskInvoicesForIntentSafely).toHaveBeenCalledTimes(1);
      expect(deps.followSupersededAskInvoicesForIntentSafely).toHaveBeenCalledWith("pi_ordinary");
    });

    it("records payment when the edit's own capture covers the invoice", async () => {
      const { deps } = await repair(bookingWith([ordinaryRequest({ status: "SUCCEEDED" })]), {}, true);

      expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
        expect.anything(),
        {
          recordPayment: true,
          waitForConfirmedAdditionalPayment: false,
          paymentIntentId: "pi_ordinary",
        },
      );
      expect(deps.releaseXeroSupplementaryInvoiceOperationsForPaymentIntent).not.toHaveBeenCalled();
      expect(deps.followSupersededAskInvoicesForIntentSafely).not.toHaveBeenCalled();
    });

    it("raises the invoice unpaid when nothing attributable was captured", async () => {
      const unpaid = async (booking: ReturnType<typeof makeBooking>) => {
        const { deps } = await repair(booking, {}, true);
        expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
          expect.anything(),
          { recordPayment: false, waitForConfirmedAdditionalPayment: false, paymentIntentId: undefined },
        );
        expect(deps.followSupersededAskInvoicesForIntentSafely).not.toHaveBeenCalled();
      };
      // No request at all.
      await unpaid(bookingWith([]));
      // The booking is paid, and an old capture names no edit. That cash is not this invoice's.
      await unpaid(bookingWith([
        ordinaryRequest({ bookingModificationId: null, reason: null, status: "SUCCEEDED", stripePaymentIntentId: "pi_old" }),
      ]));
      // The legacy additional-payment mirror says succeeded. It is not a ledger attribution.
      await unpaid(makeBooking({
        modifications: [ordinaryModification()],
        payment: {
          ...makeBooking().payment,
          additionalPaymentIntentId: "pi_legacy",
          additionalAmountCents: 3000,
          additionalPaymentStatus: "SUCCEEDED",
          transactions: [],
        },
      }));
    });

    it("raises a bank-transfer ask unpaid", async () => {
      const { deps } = await repair(bookingWith([
        ordinaryRequest({ source: "INTERNET_BANKING", stripePaymentIntentId: null, status: "SUCCEEDED" }),
      ]), {}, true);

      expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
        expect.anything(),
        { recordPayment: false, waitForConfirmedAdditionalPayment: false, paymentIntentId: undefined },
      );
      expect(deps.followSupersededAskInvoicesForIntentSafely).not.toHaveBeenCalled();
    });

    it("a superseded ask still waits on its own intent, and the carry is asked to follow the later request", async () => {
      const { deps } = await repair(bookingWith([
        ordinaryRequest({ status: "FAILED" }),
      ]), {}, true);

      expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
        expect.anything(),
        {
          recordPayment: true,
          waitForConfirmedAdditionalPayment: true,
          paymentIntentId: "pi_ordinary",
        },
      );
      expect(deps.followSupersededAskInvoicesForIntentSafely).toHaveBeenCalledWith("pi_ordinary");
    });

    it("treats a missing recordPayment as unpaid, so the enqueue cannot record a Stripe payment by default", async () => {
      const deps = createDependencies({ bookings: [] });
      await applyActionsForPass(
        [{
          bookingId: "booking_1",
          bookingStatus: "CONFIRMED",
          paymentId: "payment_1",
          paymentStatus: "SUCCEEDED",
          memberId: "member_1",
          memberName: "Member",
          memberEmail: "member@example.com",
          checkIn: "2026-06-10",
          checkOut: "2026-06-12",
          findings: [],
          actions: [{
            key: "queue:supplementary-invoice:mod_1",
            bookingId: "booking_1",
            type: "QUEUE_SUPPLEMENTARY_INVOICE",
            description: "Queue the missing supplementary invoice.",
            safeToAutoApply: true,
            status: "planned",
            resultMessage: null,
            payload: {
              bookingId: "booking_1",
              bookingModificationId: "mod_1",
              priceDiffCents: 2500,
              changeFeeCents: 500,
              waitForConfirmedAdditionalPayment: true,
              paymentIntentId: "pi_ordinary",
              chargeKind: "ordinary",
            },
          }],
        }],
        deps,
        false,
        CLUB_FORMAT_TEST,
      );

      expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          recordPayment: false,
          waitForConfirmedAdditionalPayment: true,
          paymentIntentId: "pi_ordinary",
        }),
      );
    });

    it("queues nothing for a withdrawn request", async () => {
      const { bookingReport, deps } = await repair(bookingWith([
        ordinaryRequest({ status: "FAILED", withdrawnAt: new Date("2026-05-04T00:00:00Z") }),
      ]));

      expect(bookingReport.actions.map((action) => action.type)).not.toContain("QUEUE_SUPPLEMENTARY_INVOICE");
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_SUPPLEMENTARY_INVOICE");
      expect(deps.enqueueXeroSupplementaryInvoiceOperation).not.toHaveBeenCalled();
    });

    it("defers while the ordinary intent mint is still owed, and a review recovery does not", async () => {
      const open = (idempotencyKey: string) => ({ bookingId: "booking_1", idempotencyKey, status: "PENDING" });
      const deferred = await repair(bookingWith([]), {
        editReviewChargeIntentRecoveries: [open(buildAdditionalIntentRecoveryIdempotencyKey("mod_1"))],
      });
      const finding = deferred.bookingReport.findings.find((candidate) => candidate.code === "MISSING_SUPPLEMENTARY_INVOICE");
      expect(finding?.severity).toBe("manual_review");
      expect(finding?.safeToAutoApply).toBe(false);
      expect(finding?.summary).not.toContain("financial review");
      expect(finding?.details).toMatchObject({ editReviewPaymentReason: "intent-mint-awaiting-recovery" });
      expect(deferred.deps.enqueueXeroSupplementaryInvoiceOperation).not.toHaveBeenCalled();

      const { deps } = await repair(bookingWith([]), {
        editReviewChargeIntentRecoveries: [open(`edit_financial_review_additional_intent_recovery_mod_1`)],
      }, true);
      expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ recordPayment: false, waitForConfirmedAdditionalPayment: false }),
      );
    });

    it("sends a capture short of the invoice to manual review", async () => {
      const { bookingReport, deps } = await repair(bookingWith([
        ordinaryRequest({ status: "SUCCEEDED", amountCents: 1000 }),
      ]));
      const finding = bookingReport.findings.find((candidate) => candidate.code === "MISSING_SUPPLEMENTARY_INVOICE");
      expect(finding?.severity).toBe("manual_review");
      expect(finding?.summary).not.toContain("financial review");
      expect(finding?.details).toMatchObject({
        editReviewPaymentReason: "capture-short-of-ask",
        capturedAmountCents: 1000,
        netAmountCents: 3000,
      });
      expect(deps.enqueueXeroSupplementaryInvoiceOperation).not.toHaveBeenCalled();
    });

    it("follows the newest request for this edit, not an older capture or another edit's", async () => {
      const sameInstant = new Date("2026-05-02T01:00:00Z");
      const { deps } = await repair(bookingWith([
        ordinaryRequest({
          id: "txn_old",
          status: "SUCCEEDED",
          stripePaymentIntentId: "pi_old",
          createdAt: sameInstant,
          insertionSeq: 1,
        }),
        ordinaryRequest({
          id: "txn_new",
          status: "PENDING",
          stripePaymentIntentId: "pi_new",
          createdAt: sameInstant,
          insertionSeq: 5,
        }),
        ordinaryRequest({
          id: "txn_other",
          bookingModificationId: "mod_other",
          status: "SUCCEEDED",
          stripePaymentIntentId: "pi_other",
          createdAt: new Date("2026-05-03T00:00:00Z"),
          insertionSeq: 9,
        }),
      ]), {}, true);

      expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          waitForConfirmedAdditionalPayment: true,
          paymentIntentId: "pi_new",
        }),
      );
    });

    it("keeps the signed invoice components on a card ask", async () => {
      const { bookingReport } = await repair(bookingWith(
        [ordinaryRequest({ amountCents: 500, bookingModificationId: "mod_mixed" })],
        ordinaryModification({ id: "mod_mixed", priceDiffCents: -500, changeFeeCents: 1000 }),
      ));
      expect(queueAction(bookingReport)?.payload).toMatchObject({
        bookingModificationId: "mod_mixed",
        priceDiffCents: -500,
        changeFeeCents: 1000,
        recordPayment: true,
        waitForConfirmedAdditionalPayment: true,
        paymentIntentId: "pi_ordinary",
      });
    });

    it("MUTATION ALP-1125: an invoice in flight that does not hold the money is skipped, and nothing is released", async () => {
      const captured = ordinaryRequest();
      const booking = bookingWith([captured]);
      const deps = createDependencies({ bookings: [booking], operations: [makePrimaryInvoiceCreateOperation()] });
      deps.enqueueXeroSupplementaryInvoiceOperation.mockImplementationOnce(async () => {
        captured.status = "SUCCEEDED";
        return { queueOperationId: "in_flight", outcome: "short-in-flight", message: "Another invoice is being sent." };
      });
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, dependencies: deps, scope: { all: true } });
      expect(queueAction(report.passes[0].bookings[0])).toMatchObject({ status: "skipped", resultMessage: "Another invoice is being sent." });
      expect(deps.releaseXeroSupplementaryInvoiceOperationsForPaymentIntent).not.toHaveBeenCalled();
    });

    it("is idempotent: a second run does not queue the invoice again", async () => {
      const booking = bookingWith([ordinaryRequest()]);
      const deps = createDependencies({
        bookings: [booking],
        operations: [makePrimaryInvoiceCreateOperation()],
      });
      const run = () => runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, dependencies: deps, scope: { all: true } });
      await run();
      await run();
      expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledTimes(1);
    });

    it("releases exactly once when the card is captured during the sweep, and not when it is still unpaid or short", async () => {
      const captured = ordinaryRequest();
      const capturedRepair = await repair(bookingWith([captured]), {
        onSupplementaryInvoiceEnqueue: () => {
          captured.status = "SUCCEEDED";
        },
      }, true);
      expect(capturedRepair.deps.releaseXeroSupplementaryInvoiceOperationsForPaymentIntent).toHaveBeenCalledTimes(1);
      expect(capturedRepair.deps.releaseXeroSupplementaryInvoiceOperationsForPaymentIntent).toHaveBeenCalledWith("pi_ordinary");
      expect(queueAction(capturedRepair.bookingReport)?.resultMessage).toContain("released for sending");

      const pending = await repair(bookingWith([ordinaryRequest()]), {}, true);
      expect(pending.deps.releaseXeroSupplementaryInvoiceOperationsForPaymentIntent).not.toHaveBeenCalled();

      const short = ordinaryRequest({ amountCents: 1000 });
      const shortRepair = await repair(bookingWith([short]), {
        onSupplementaryInvoiceEnqueue: () => {
          short.status = "SUCCEEDED";
        },
      }, true);
      expect(shortRepair.deps.releaseXeroSupplementaryInvoiceOperationsForPaymentIntent).not.toHaveBeenCalled();
      expect(queueAction(shortRepair.bookingReport)?.status).toBe("manual_review");
    });

    it("does not release a mid-sweep capture that no longer belongs to this edit", async () => {
      const captured = ordinaryRequest();
      const moved = await repair(bookingWith([captured]), {
        onSupplementaryInvoiceEnqueue: () => {
          captured.status = "SUCCEEDED";
          captured.bookingModificationId = "mod_other";
        },
      }, true);
      expect(moved.deps.releaseXeroSupplementaryInvoiceOperationsForPaymentIntent).not.toHaveBeenCalled();
    });
  });

  // #1356: a supplementary invoice legitimately parked in WAITING_PAYMENT is
  // not "missing" — re-queueing it would mint a duplicate operation whose
  // default recordPayment books money before any capture exists.
  it("treats a WAITING_PAYMENT supplementary op as blocking, not missing (#1356)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_waiting",
          bookingId: "booking_1",
          modificationType: "DATE_CHANGE",
          priceDiffCents: -500,
          changeFeeCents: 1000,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      operations: [
        makeOperation({
          id: "op_waiting",
          entityType: "INVOICE",
          operationType: "CREATE",
          localModel: "BookingModification",
          localId: "mod_waiting",
          status: "WAITING_PAYMENT",
          xeroObjectType: null,
          xeroObjectId: null,
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.map((finding) => finding.code)).not.toContain(
      "MISSING_SUPPLEMENTARY_INVOICE"
    );
    expect(bookingReport.findings.map((finding) => finding.code)).toContain(
      "BLOCKED_BY_XERO_OPERATION"
    );
    expect(bookingReport.actions.map((action) => action.type)).not.toContain(
      "QUEUE_SUPPLEMENTARY_INVOICE"
    );
  });

  // #1356 (F16): the repair pass verifies supplementary invoices against the
  // modification NET, so the invoice it queues must carry the signed price
  // reduction — a clamped component would immediately fail its own
  // amount-evidence check.
  it("queues mixed-sign supplementary invoices with the signed price reduction (#1356)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_mixed",
          bookingId: "booking_1",
          modificationType: "DATE_CHANGE",
          priceDiffCents: -500,
          changeFeeCents: 1000,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      // #3199: invoice first, edit second.
      operations: [makePrimaryInvoiceCreateOperation()],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.map((finding) => finding.code)).toContain(
      "MISSING_SUPPLEMENTARY_INVOICE"
    );
    const queueAction = bookingReport.actions.find(
      (action) => action.type === "QUEUE_SUPPLEMENTARY_INVOICE"
    );
    expect(queueAction?.payload).toMatchObject({
      bookingModificationId: "mod_mixed",
      priceDiffCents: -500,
      changeFeeCents: 1000,
    });
  });

  it("flags supplementary invoice amount evidence mismatches for manual review", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_amount_invoice",
          bookingId: "booking_1",
          modificationType: "GUEST_ADD",
          priceDiffCents: 2500,
          changeFeeCents: 500,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      links: [
        {
          id: "link_supplementary_amount",
          localModel: "BookingModification",
          localId: "mod_amount_invoice",
          xeroObjectType: "INVOICE",
          xeroObjectId: "inv_mod_amount",
          xeroObjectNumber: "INV-AMOUNT",
          xeroObjectUrl: null,
          role: "SUPPLEMENTARY_INVOICE",
          active: true,
          metadata: { amountCents: 2500 },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const amountFinding = report.passes[0].bookings[0].findings.find(
      (finding) => finding.code === "XERO_AMOUNT_MISMATCH"
    );
    expect(amountFinding).toMatchObject({
      severity: "manual_review",
      safeToAutoApply: false,
      details: {
        modificationId: "mod_amount_invoice",
        expectedAmountCents: 3000,
        xeroObjectId: "inv_mod_amount",
      },
    });
    expect(amountFinding?.actions[0]?.type).toBe("MARK_MANUAL_REVIEW");
  });

  it("classifies stale primary invoice details after a zero-net date change", async () => {
    const booking = makeBooking({
      checkIn: new Date("2026-05-30T00:00:00Z"),
      checkOut: new Date("2026-05-31T00:00:00Z"),
      modifications: [
        {
          id: "mod_date_1",
          bookingId: "booking_1",
          modificationType: "DATE_CHANGE",
          previousData: {
            checkIn: "2026-05-29",
            checkOut: "2026-05-30",
          },
          newData: {
            checkIn: "2026-05-30",
            checkOut: "2026-05-31",
          },
          priceDiffCents: 0,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({ bookings: [booking] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.map((finding) => finding.code)).toContain(
      "STALE_PRIMARY_INVOICE_DETAILS"
    );
    expect(bookingReport.actions.map((action) => action.type)).toContain(
      "QUEUE_PRIMARY_INVOICE_UPDATE"
    );
  });

  // #1427: with a CAPTURED payment and no stored evidence, the settlement a
  // missing credit note should carry may have been policy-limited below
  // abs(net) — auto-queueing abs(net) would over-credit Xero income by the
  // policy-retained share, so a human sizes it.
  it("routes a missing modification credit note to manual review when the payment captured money and no stored evidence exists (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_2",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -3000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({ bookings: [booking] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    const finding = bookingReport.findings.find(
      (candidate) => candidate.code === "MISSING_MODIFICATION_CREDIT_NOTE"
    );
    expect(finding).toMatchObject({
      severity: "manual_review",
      safeToAutoApply: false,
    });
    expect(bookingReport.actions.map((action) => action.type)).not.toContain(
      "QUEUE_MODIFICATION_CREDIT_NOTE"
    );
    expect(bookingReport.actions.map((action) => action.type)).toContain(
      "MARK_MANUAL_REVIEW"
    );
  });

  describe("a Stripe card refund is not offered a modification note (#3993)", () => {
    const reduction = (paymentOverrides: Record<string, unknown> = {}, newData?: Record<string, unknown>) =>
      makeBooking({
        payment: { ...makeBooking().payment, source: "STRIPE", ...paymentOverrides },
        modifications: [
          {
            id: "mod_card",
            bookingId: "booking_1",
            modificationType: "GUEST_REMOVE",
            priceDiffCents: -3000,
            changeFeeCents: 0,
            ...(newData ? { newData } : {}),
            createdAt: new Date("2026-05-02T00:00:00Z"),
          },
        ],
      });
    const reportFor = async (
      booking: ReturnType<typeof makeBooking>,
      extra: { operations?: ReturnType<typeof makeOperation>[]; links?: Record<string, unknown>[] } = {},
    ) => {
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        dependencies: createDependencies({ bookings: [booking], ...extra }),
        scope: { all: true },
      });
      return report.passes[0].bookings[0];
    };

    it("MUTATION: a captured Stripe reduction with refund-note coverage reports neither a missing modification note nor a queue for one", async () => {
      const bookingReport = await reportFor(reduction({ refundedAmountCents: 3000 }), {
        links: [
          paymentLink({
            id: "link_refund_note",
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: "cn_refund",
            role: "REFUND_CREDIT_NOTE",
            metadata: { amountCents: 3000 },
          }),
        ],
      });

      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_MODIFICATION_CREDIT_NOTE");
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_CREDIT_NOTE_ALLOCATION");
      expect(bookingReport.actions.map((action) => action.type)).not.toContain("QUEUE_MODIFICATION_CREDIT_NOTE");
      expect(bookingReport.actions.map((action) => action.type)).not.toContain("QUEUE_CREDIT_NOTE_ALLOCATION");
    });

    it("still reports a missing note for an internet-banking payment, and for a stored bank wording on a Stripe payment", async () => {
      const bank = await reportFor(
        makeBooking({
          payment: { ...makeBooking().payment, source: "INTERNET_BANKING" },
          modifications: [
            {
              id: "mod_bank",
              bookingId: "booking_1",
              modificationType: "GUEST_REMOVE",
              priceDiffCents: -3000,
              changeFeeCents: 0,
              createdAt: new Date("2026-05-02T00:00:00Z"),
            },
          ],
        }),
      );
      expect(bank.findings.map((finding) => finding.code)).toContain("MISSING_MODIFICATION_CREDIT_NOTE");

      const storedBank = await reportFor(reduction(), {
        operations: [
          makeOperation({
            id: "op_bank_note",
            localId: "mod_card",
            entityType: "CREDIT_NOTE",
            operationType: "CREATE",
            status: "FAILED",
            xeroObjectId: null,
            xeroObjectType: "CREDIT_NOTE",
            lastErrorMessage: "503 Service Unavailable",
            requestPayload: { invoiceId: "inv_primary", refundAmountCents: 3000, refundMethod: "internet-banking" },
          }),
        ],
      });
      expect(storedBank.actions.map((action) => action.type)).toContain("REQUEUE_XERO_OPERATION");
    });

    it("still reports a missing scoped give-back beside a card refund", async () => {
      const bookingReport = await reportFor(
        reduction({}, { appliedCreditGiveBack: { basisCents: 2000, givenBackCents: 2000 } }),
      );
      expect(bookingReport.actions.map((action) => action.key)).toContain("queue:give-back-note:mod_card");
      expect(bookingReport.actions.map((action) => action.key)).not.toContain("queue:mod-credit-note:mod_card");
    });

    it("MUTATION: a failed edit note the invoice cannot take is manual review; a 503 on the same row still retries", async () => {
      const shortfall = "The original invoice owes $0.00, less than this $30.00 modification credit note; nothing was created.";
      const refused = await reportFor(reduction(), {
        operations: [
          makeOperation({
            id: "op_short",
            localId: "mod_card",
            entityType: "CREDIT_NOTE",
            operationType: "CREATE",
            status: "FAILED",
            xeroObjectId: null,
            xeroObjectType: "CREDIT_NOTE",
            lastErrorMessage: shortfall,
            requestPayload: { invoiceId: "inv_primary", refundAmountCents: 3000 },
          }),
        ],
      });
      expect(refused.findings).toContainEqual(
        expect.objectContaining({ code: "MANUAL_REVIEW_REQUIRED", safeToAutoApply: false }),
      );
      expect(refused.actions.map((action) => action.type)).not.toContain("REQUEUE_XERO_OPERATION");
      expect(refused.actions.map((action) => action.type)).not.toContain("QUEUE_MODIFICATION_CREDIT_NOTE");

      const transient = await reportFor(reduction(), {
        operations: [
          makeOperation({
            id: "op_503",
            localId: "mod_card",
            entityType: "CREDIT_NOTE",
            operationType: "CREATE",
            status: "FAILED",
            xeroObjectId: null,
            xeroObjectType: "CREDIT_NOTE",
            lastErrorMessage: "503 Service Unavailable",
            requestPayload: { invoiceId: "inv_primary", refundAmountCents: 3000 },
          }),
        ],
      });
      expect(transient.actions.map((action) => action.type)).toContain("REQUEUE_XERO_OPERATION");
    });
  });

  // #1427: no captured payment means no cancellation-policy tier can have
  // applied — the full delta is the correct bookkeeping correction (#1015),
  // and it stays auto-applyable.
  it("queues a missing modification credit note at abs(net) when the payment never captured money", async () => {
    const booking = makeBooking({
      payment: {
        ...makeBooking().payment,
        status: "PENDING",
      },
      modifications: [
        {
          id: "mod_2",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -3000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({ bookings: [booking] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    const action = bookingReport.actions.find(
      (candidate) => candidate.type === "QUEUE_MODIFICATION_CREDIT_NOTE"
    );
    expect(action).toMatchObject({
      safeToAutoApply: true,
      payload: {
        bookingModificationId: "mod_2",
        refundAmountCents: 3000,
      },
    });
    // #3535: an edit's reduction is not an unpaid-invoice clearing.
    expect(action?.payload).not.toHaveProperty("clearsUnpaidInvoice");
    const finding = bookingReport.findings.find(
      (candidate) => candidate.code === "MISSING_MODIFICATION_CREDIT_NOTE"
    );
    expect(finding).toMatchObject({
      severity: "critical",
      safeToAutoApply: true,
      details: { refundAmountSource: "net-amount" },
    });
  });

  // #3836: a booking paid entirely by credit on the card path, invoiced before
  // #3836 with its applied credit never allocated, so Xero shows it owing.
  function creditOnlyCardBooking(overrides: Record<string, unknown> = {}) {
    return makeBooking({
      status: "PAID",
      payment: { ...makeBooking().payment, amountCents: 0, creditAppliedCents: 10000, stripePaymentIntentId: null, stripePaymentMethodId: null, source: "STRIPE" },
      ...overrides,
    });
  }
  const unallocated = { unallocatedAppliedCreditByBookingId: { booking_1: 10000 } };
  const appliedCreditAllocationOp = (overrides: Record<string, unknown>) =>
    makeOperation({
      id: "op_applied_allocation", localModel: "Payment", localId: "payment_1", entityType: "ALLOCATION", operationType: "ALLOCATE",
      xeroObjectType: null, xeroObjectId: null, requestPayload: { queueType: "APPLIED_CREDIT_ALLOCATION", bookingId: "booking_1" }, ...overrides,
    });

  it("#4220: reports a credit note the booking still has to draw on that Xero shows spent outside the app, and offers nothing", async () => {
    const note = {
      creditNoteId: "cn_spent",
      memberId: "member_1",
      lotId: "lot_1",
      xeroRemainingCents: 3000,
      pendingAllocationCents: 6000,
      pendingSliceCents: 6000,
      unslicedDrawCents: 0,
      outsideSpendCents: 3000,
      leftForAllocationCents: 3000,
      bookingIds: ["booking_1"],
      resolvedAllocations: [],
      observedAt: new Date("2026-06-30T20:00:00.000Z"),
    };
    spentOutside.find.mockResolvedValue([note, { ...note, creditNoteId: "cn_other", bookingIds: ["booking_9"] }]);
    const deps = createDependencies({ bookings: [makeBooking()], operations: [makePrimaryInvoiceCreateOperation()] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    expect(spentOutside.find).toHaveBeenCalledWith(deps.prisma, { bookingIds: ["booking_1"] });
    const bookingReport = report.passes[0].bookings[0];
    const findings = bookingReport.findings.filter((finding) => finding.code === "APPLIED_CREDIT_NOTE_CONSUMED_EXTERNALLY");
    expect(findings).toEqual([
      expect.objectContaining({
        severity: "warning",
        safeToAutoApply: false,
        actions: [],
        details: {
          creditNoteId: "cn_spent",
          memberCreditId: "lot_1",
          xeroRemainingCents: 3000,
          pendingAllocationCents: 6000,
          pendingSliceCents: 6000,
          unslicedDrawCents: 0,
          outsideSpendCents: 3000,
          leftForAllocationCents: 3000,
          observedAt: "2026-06-30T20:00:00.000Z",
        },
      }),
    ]);
    // It plans nothing of its own: the actions are exactly those of the same run with no flag.
    spentOutside.find.mockResolvedValue([]);
    const unflagged = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: createDependencies({ bookings: [makeBooking()], operations: [makePrimaryInvoiceCreateOperation()] }), scope: { all: true } });
    expect(bookingReport.actions).toEqual(unflagged.passes[0].bookings[0].actions);
  });

  it("#4220: a booking whose allocation was resolved in Xero gets the resolved report, once, and no warning", async () => {
    const resolved = {
      ...makePrimaryInvoiceCreateOperation(),
      id: "op_alloc_resolved",
      entityType: "ALLOCATION",
      operationType: "ALLOCATE",
      status: "FAILED",
      manuallyResolvedAt: new Date("2026-06-30T21:00:00.000Z"),
      manuallyResolvedReason: "Allocated by hand in Xero",
    };
    const note = {
      creditNoteId: "cn_spent",
      memberId: "member_1",
      lotId: "lot_1",
      xeroRemainingCents: 0,
      pendingAllocationCents: 6000,
      pendingSliceCents: 0,
      unslicedDrawCents: 6000,
      outsideSpendCents: 10000,
      leftForAllocationCents: 6000,
      bookingIds: ["booking_9"],
      resolvedAllocations: [{ bookingId: "booking_1", operation: resolved }],
      observedAt: new Date("2026-06-30T20:00:00.000Z"),
    };
    // Two flagged notes resolve through the same operation: it is reported once.
    spentOutside.find.mockResolvedValue([note, { ...note, creditNoteId: "cn_other" }]);
    const deps = createDependencies({ bookings: [makeBooking()], operations: [makePrimaryInvoiceCreateOperation()] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const codes = report.passes[0].bookings[0].findings.map((finding) => finding.code);
    expect(codes).not.toContain("APPLIED_CREDIT_NOTE_CONSUMED_EXTERNALLY");
    const reported = report.passes[0].bookings[0].findings.filter((finding) => finding.code === "RESOLVED_IN_XERO_BY_OFFICER");
    expect(reported).toEqual([
      expect.objectContaining({
        severity: "info",
        actions: [],
        details: expect.objectContaining({ creditNoteId: "cn_spent", operationId: "op_alloc_resolved", unslicedDrawCents: 6000 }),
      }),
    ]);
  });

  it("#4220: reports nothing when no credit note the booking draws on is flagged", async () => {
    const deps = createDependencies({ bookings: [makeBooking()], operations: [makePrimaryInvoiceCreateOperation()] });
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });
    expect(report.passes[0].bookings[0].findings.map((finding) => finding.code)).not.toContain("APPLIED_CREDIT_NOTE_CONSUMED_EXTERNALLY");
  });

  it("MUTATION (#3836): queues the applied-credit allocation for a credit-only card invoice, and --apply queues it once", async () => {
    const deps = createDependencies({ bookings: [creditOnlyCardBooking()], operations: [makePrimaryInvoiceCreateOperation()], ...unallocated });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.find((finding) => finding.code === "UNALLOCATED_APPLIED_CREDIT")).toMatchObject({
      severity: "critical",
      safeToAutoApply: true,
      details: { paymentId: "payment_1", xeroInvoiceId: "inv_primary", unallocatedAppliedCreditCents: 10000 },
    });
    expect(bookingReport.actions.find((action) => action.type === "QUEUE_APPLIED_CREDIT_ALLOCATION")).toMatchObject({
      key: "queue:applied-credit-allocation:booking_1",
      payload: { bookingId: "booking_1" },
    });

    await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, dependencies: deps, scope: { all: true } });
    expect(deps.enqueueXeroAppliedCreditAllocationOperation).toHaveBeenCalledWith("booking_1");
  });

  it.each([
    { shape: "the credit is already allocated", state: {}, booking: {} },
    { shape: "the booking is cancelled (its cancel cleared the invoice)", state: unallocated, booking: { status: "CANCELLED" } },
    { shape: "the booking has no invoice yet", state: unallocated, booking: { payment: { ...creditOnlyCardBooking().payment, xeroInvoiceId: null } } },
    { shape: "the card captured cash", state: unallocated, booking: { payment: { ...creditOnlyCardBooking().payment, amountCents: 5000 } } },
    { shape: "it was a bank transfer (#1620 allocates those)", state: unallocated, booking: { payment: { ...creditOnlyCardBooking().payment, source: "INTERNET_BANKING" } } },
  ])("MUTATION (#3836): no allocation is queued where $shape", async ({ state, booking }) => {
    const deps = createDependencies({ bookings: [creditOnlyCardBooking(booking)], operations: [makePrimaryInvoiceCreateOperation()], ...state });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("UNALLOCATED_APPLIED_CREDIT");
    expect(bookingReport.actions.map((action) => action.type)).not.toContain("QUEUE_APPLIED_CREDIT_ALLOCATION");
  });

  it.each([
    { shape: "a pending allocation", operation: appliedCreditAllocationOp({ status: "PENDING", completedAt: null }), retried: false },
    { shape: "a failed allocation", operation: appliedCreditAllocationOp({ status: "FAILED" }), retried: true },
    { shape: "the invoice operation, failed after its raise", operation: makePrimaryInvoiceCreateOperation({ id: "op_invoice_failed", status: "FAILED", requestPayload: { queueType: "BOOKING_INVOICE", bookingId: "booking_1" } }), retried: true },
  ])("MUTATION (#3836): never queues a second allocation beside $shape", async ({ operation, retried }) => {
    const deps = createDependencies({ bookings: [creditOnlyCardBooking()], operations: [makePrimaryInvoiceCreateOperation(), operation], ...unallocated });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.actions.map((action) => action.type)).not.toContain("QUEUE_APPLIED_CREDIT_ALLOCATION");
    expect(bookingReport.actions.some((action) => action.key === `retry:${operation.id}`)).toBe(retried);
  });

  it("MUTATION (#3836 M2): a failed allocation Xero REFUSED (4xx) offers its retry as a manual action only", async () => {
    const deps = createDependencies({
      bookings: [creditOnlyCardBooking()],
      operations: [makePrimaryInvoiceCreateOperation(), appliedCreditAllocationOp({ status: "FAILED", lastErrorCode: "400" })],
      ...unallocated,
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const retry = report.passes[0].bookings[0].actions.find((action) => action.key === "retry:op_applied_allocation");
    expect(retry).toMatchObject({ type: "REQUEUE_XERO_OPERATION", safeToAutoApply: false });
    await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, dependencies: deps, scope: { all: true } });
    expect(deps.enqueueXeroSyncOperationRetry).not.toHaveBeenCalled();
  });

  it.each(["408", "429", "500", null])("MUTATION (#3836 L-2): a failed allocation with code %s is transient, not a refusal - its retry stays auto-applied", async (lastErrorCode) => {
    const deps = createDependencies({
      bookings: [creditOnlyCardBooking()],
      operations: [makePrimaryInvoiceCreateOperation(), appliedCreditAllocationOp({ status: "FAILED", lastErrorCode })],
      ...unallocated,
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    expect(report.passes[0].bookings[0].actions.find((action) => action.key === "retry:op_applied_allocation")).toMatchObject({ safeToAutoApply: true });
  });

  it.each([
    { shape: "a pending allocation", operation: appliedCreditAllocationOp({ status: "PENDING", completedAt: null }) },
    { shape: "a failed invoice operation", operation: makePrimaryInvoiceCreateOperation({ id: "op_invoice_failed", status: "FAILED", requestPayload: { queueType: "BOOKING_INVOICE", bookingId: "booking_1" } }) },
  ])("MUTATION (#3836 H1): a cancelled credit-only booking's clearing note waits beside $shape", async ({ operation }) => {
    const deps = createDependencies({ bookings: [creditOnlyCardBooking({ status: "CANCELLED" })], operations: [makePrimaryInvoiceCreateOperation(), operation], ...unallocated });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.actions.map((action) => action.key)).not.toContain("queue:cancelled-open-invoice:booking_1");
    expect(bookingReport.findings.map((finding) => finding.code)).toContain("BLOCKED_BY_XERO_OPERATION");
  });

  it("MUTATION (#3836 H1): a partial invoice operation nothing can retry (its email failed) will not run again, so the clearing note does not wait for it", async () => {
    const partialEmail = makePrimaryInvoiceCreateOperation({ id: "op_invoice_partial", status: "PARTIAL", requestPayload: { queueType: "BOOKING_INVOICE", bookingId: "booking_1" } });
    const deps = createDependencies({ bookings: [creditOnlyCardBooking({ status: "CANCELLED" })], operations: [partialEmail], ...unallocated });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    expect(report.passes[0].bookings[0].actions.map((action) => action.key)).toContain("queue:cancelled-open-invoice:booking_1");
  });

  it("MUTATION (#3836 H1): with nothing unfinished, the cancelled credit-only booking's invoice is cleared as before", async () => {
    const deps = createDependencies({ bookings: [creditOnlyCardBooking({ status: "CANCELLED" })], operations: [makePrimaryInvoiceCreateOperation()], ...unallocated });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    expect(report.passes[0].bookings[0].actions.map((action) => action.key)).toContain("queue:cancelled-open-invoice:booking_1");
  });

  // #3809: a credit-paid booking's reduction settled as applied credit given
  // back, as the edit's history row records. Its note is the give-back - none
  // where the tier gave nothing back - so a note whose post-commit queue failed
  // after the deallocation committed is recovered at that figure, never at the
  // whole reduction the policy partly kept.
  function creditPaidReduction(givenBackCents: number) {
    return makeBooking({
      // Paid by credit: nothing captured, no card intent.
      payment: { ...makeBooking().payment, status: "SUCCEEDED", amountCents: 0, stripePaymentIntentId: null, stripePaymentMethodId: null },
      modifications: [
        {
          id: "mod_give_back",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -5000,
          changeFeeCents: 0,
          newData: { appliedCreditGiveBack: { basisCents: 5000, givenBackCents } },
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
  }

  it("MUTATION (#3809): queues a lost give-back note at the recorded give-back, worded as account credit", async () => {
    const deps = createDependencies({ bookings: [creditPaidReduction(500)] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.actions.find((candidate) => candidate.type === "QUEUE_MODIFICATION_CREDIT_NOTE")).toMatchObject({
      safeToAutoApply: true,
      payload: { bookingModificationId: "mod_give_back", refundAmountCents: 500, refundMethod: "account-credit", reviewTaskId: "applied-credit-give-back" },
    });
    expect(bookingReport.findings.find((candidate) => candidate.code === "MISSING_MODIFICATION_CREDIT_NOTE")).toMatchObject({
      details: { refundAmountSource: "recorded-give-back" },
    });
  });

  it("MUTATION (#3809): expects no note where the give-back was nothing", async () => {
    const deps = createDependencies({ bookings: [creditPaidReduction(0)] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.actions.map((action) => action.type)).not.toContain("QUEUE_MODIFICATION_CREDIT_NOTE");
    expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_MODIFICATION_CREDIT_NOTE");
  });

  // #3809 (review M1): $100 by card and $100 by credit, $150 removed at 100%:
  // the card refund's note AND the give-back's own note, scoped. Whichever
  // exists must not hide the other.
  function cardAndCreditReduction() {
    return makeBooking({
      modifications: [
        {
          id: "mod_mixed",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -15000,
          changeFeeCents: 0,
          newData: { appliedCreditGiveBack: { basisCents: 5000, givenBackCents: 5000 } },
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
  }
  const editNote = (overrides: Record<string, unknown>) =>
    makeOperation({
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localId: "mod_mixed",
      xeroObjectType: "CREDIT_NOTE",
      ...overrides,
    });
  const giveBackScoped = { reviewTaskId: "applied-credit-give-back" };

  it.each([
    {
      shape: "the card refund's note exists",
      operations: [editNote({ id: "op_card", xeroObjectId: "cn_card", requestPayload: { queueType: "MODIFICATION_CREDIT_NOTE", bookingModificationId: "mod_mixed", refundAmountCents: 10000, refundMethod: "card" } })],
    },
    {
      shape: "a credit election's unallocated note exists",
      operations: [editNote({ id: "op_account", queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE", xeroObjectId: "cn_account", requestPayload: { queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE", bookingModificationId: "mod_mixed", refundAmountCents: 10000 } })],
    },
  ])("MUTATION (#3809 M1): re-queues a lost give-back note under its own scope where $shape", async ({ operations }) => {
    const deps = createDependencies({ bookings: [cardAndCreditReduction()], operations });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.actions.find((candidate) => candidate.key === "queue:give-back-note:mod_mixed")).toMatchObject({
      type: "QUEUE_MODIFICATION_CREDIT_NOTE",
      safeToAutoApply: true,
      payload: { bookingModificationId: "mod_mixed", refundAmountCents: 5000, refundMethod: "account-credit", ...giveBackScoped },
    });
  });

  it("MUTATION (#3809 M1): applying the re-queue keeps the give-back's own scope and wording", async () => {
    const deps = createDependencies({
      bookings: [cardAndCreditReduction()],
      operations: [editNote({ id: "op_card", xeroObjectId: "cn_card", requestPayload: { queueType: "MODIFICATION_CREDIT_NOTE", bookingModificationId: "mod_mixed", refundAmountCents: 10000, refundMethod: "card" } })],
    });

    await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, dependencies: deps, scope: { all: true } });

    expect(deps.enqueueXeroModificationCreditNoteOperation).toHaveBeenCalledWith(
      expect.objectContaining({ bookingModificationId: "mod_mixed", refundAmountCents: 5000, refundMethod: "account-credit", ...giveBackScoped }),
    );
  });

  it("MUTATION (#3809 delta H1): where the fee absorbed the card's share, the one $40 give-back note already raised is found under its scope - no second is queued", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_fee",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -5000,
          changeFeeCents: 0,
          newData: { appliedCreditGiveBack: { basisCents: 4500, givenBackCents: 4000 } },
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      operations: [
        makeOperation({ id: "op_give_back", entityType: "CREDIT_NOTE", operationType: "CREATE", localId: "mod_fee", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_give_back", requestPayload: { queueType: "MODIFICATION_CREDIT_NOTE", bookingModificationId: "mod_fee", refundAmountCents: 4000, refundMethod: "account-credit", ...giveBackScoped } }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.actions.map((action) => action.key)).not.toContain("queue:give-back-note:mod_fee");
    expect(deps.enqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalledWith(expect.objectContaining({ refundAmountCents: 4000 }));
  });

  it("MUTATION (#3809 M1): retries a FAILED give-back note rather than queueing a second", async () => {
    const deps = createDependencies({
      bookings: [cardAndCreditReduction()],
      operations: [
        editNote({ id: "op_card", xeroObjectId: "cn_card", requestPayload: { queueType: "MODIFICATION_CREDIT_NOTE", bookingModificationId: "mod_mixed", refundAmountCents: 10000, refundMethod: "card" } }),
        editNote({ id: "op_give_back", status: "FAILED", xeroObjectId: null, requestPayload: { queueType: "MODIFICATION_CREDIT_NOTE", bookingModificationId: "mod_mixed", refundAmountCents: 5000, refundMethod: "account-credit", ...giveBackScoped } }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.actions.map((action) => action.key)).not.toContain("queue:give-back-note:mod_mixed");
    expect(bookingReport.findings.find((finding) => finding.details?.operationId === "op_give_back")).toMatchObject({ code: "BLOCKED_BY_XERO_OPERATION" });
  });

  it("(#3809 M1) a raised give-back note is not queued again, and does not stand in for the edit's own", async () => {
    const deps = createDependencies({
      bookings: [cardAndCreditReduction()],
      operations: [
        editNote({ id: "op_give_back", xeroObjectId: "cn_give_back", requestPayload: { queueType: "MODIFICATION_CREDIT_NOTE", bookingModificationId: "mod_mixed", refundAmountCents: 5000, refundMethod: "account-credit", ...giveBackScoped } }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.actions.map((action) => action.key)).not.toContain("queue:give-back-note:mod_mixed");
    // The card refund's note is still missing, and is still reported.
    expect(bookingReport.findings.map((finding) => finding.code)).toContain("MISSING_MODIFICATION_CREDIT_NOTE");
  });

  // #1427 failure scenario 1: the lost note was enqueued at the
  // policy-limited settlement (5000 of a 10000 reduction). The requeue must
  // replay the STORED amount — abs(net) would over-credit Xero by the
  // policy-retained half and mint a different amount-embedding correlation
  // key (duplicate-note risk if the original attempt reached Xero).
  it("sizes a missing modification credit note from the stored operation payload, not abs(net) (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_stored",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -10000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      operations: [
        makeOperation({
          id: "operation_cancelled_note",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_stored",
          // CANCELLED: not blocking, not resolvable as an existing note —
          // but its enqueue-time payload still records the settlement.
          status: "CANCELLED",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: null,
          requestPayload: {
            queueType: "MODIFICATION_CREDIT_NOTE",
            bookingId: "booking_1",
            bookingModificationId: "mod_stored",
            refundAmountCents: 5000,
          },
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    const action = bookingReport.actions.find(
      (candidate) => candidate.type === "QUEUE_MODIFICATION_CREDIT_NOTE"
    );
    expect(action).toMatchObject({
      safeToAutoApply: true,
      payload: {
        bookingModificationId: "mod_stored",
        refundAmountCents: 5000,
      },
    });
    const finding = bookingReport.findings.find(
      (candidate) => candidate.code === "MISSING_MODIFICATION_CREDIT_NOTE"
    );
    expect(finding).toMatchObject({
      severity: "critical",
      safeToAutoApply: true,
      details: {
        refundAmountCents: 5000,
        refundAmountSource: "operation-request",
      },
    });
  });

  // #3536: the repair re-queues the note the original attempt queued, so it
  // must say what that attempt said - the officer's "Refunded in cash", or an
  // unpaid invoice's "Invoice correction" - not fall back to the card default.
  it.each(["cash", "invoice-correction"] as const)(
    "re-queues a missing modification credit note with the wording the original attempt recorded (%s, #3536)",
    async (noteWording) => {
      const booking = makeBooking({
        modifications: [
          {
            id: "mod_worded",
            bookingId: "booking_1",
            modificationType: "GUEST_REMOVE",
            priceDiffCents: -7300,
            changeFeeCents: 0,
            createdAt: new Date("2026-05-02T00:00:00Z"),
          },
        ],
      });
      const original = {
        queueType: "MODIFICATION_CREDIT_NOTE",
        bookingId: "booking_1",
        bookingModificationId: "mod_worded",
        refundAmountCents: 7300,
        ...(noteWording === "cash" ? { refundMethod: "internet-banking" } : {}),
        noteWording,
      };
      const deps = createDependencies({
        bookings: [booking],
        operations: [
          makeOperation({
            id: "operation_cancelled_worded_note",
            entityType: "CREDIT_NOTE",
            operationType: "CREATE",
            localId: "mod_worded",
            status: "CANCELLED",
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: null,
            requestPayload: original,
          }),
        ],
      });

      await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        apply: true,
        dependencies: deps,
        scope: { all: true },
      });

      const [params] = (deps.enqueueXeroModificationCreditNoteOperation as ReturnType<typeof vi.fn>)
        .mock.calls[0]!;
      expect(params).toMatchObject({ bookingModificationId: "mod_worded", refundAmountCents: 7300 });
      // The same reading the note builder applies, on both records.
      expect(modificationNoteWording(readModificationNoteWording(params))).toBe(noteWording);
      expect(modificationNoteWording(readModificationNoteWording(params))).toBe(
        modificationNoteWording(readModificationNoteWording(original)),
      );
    },
  );

  // #1427: an ACCOUNT-credit-note op shares entityType/operationType with
  // the invoice-applied note op on the same modification — its amount must
  // never size the invoice-applied note. With no usable evidence and a
  // captured payment, the safe route is manual review.
  it("ignores account-credit-note operation payloads when sizing the invoice-applied note (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_account_credit",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -10000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      operations: [
        makeOperation({
          id: "operation_account_credit",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_account_credit",
          status: "CANCELLED",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: null,
          requestPayload: {
            queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE",
            bookingId: "booking_1",
            bookingModificationId: "mod_account_credit",
            refundAmountCents: 2000,
          },
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.actions.map((action) => action.type)).not.toContain(
      "QUEUE_MODIFICATION_CREDIT_NOTE"
    );
    const finding = bookingReport.findings.find(
      (candidate) => candidate.code === "MISSING_MODIFICATION_CREDIT_NOTE"
    );
    expect(finding).toMatchObject({
      severity: "manual_review",
      safeToAutoApply: false,
    });
  });

  // #1427: executors overwrite requestPayload at dispatch — the executed
  // account-credit op's payload becomes a bare document with NO queueType.
  // The immutable queueType COLUMN must still keep it out of the
  // invoice-applied note's resolution and evidence.
  it("discriminates an EXECUTED account-credit note by its queueType column despite the overwritten payload (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_exec_account",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -10000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      operations: [
        makeOperation({
          id: "operation_exec_account",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_exec_account",
          status: "SUCCEEDED",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_exec_account",
          queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE",
          // The executor replaced the enqueue payload with the raw Xero
          // document — no queueType, no refundAmountCents.
          requestPayload: {
            creditNotes: [{ type: "ACCRECCREDIT", total: 20.0 }],
          },
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(
      bookingReport.actions.filter(
        (candidate) => candidate.type === "QUEUE_CREDIT_NOTE_ALLOCATION"
      )
    ).toEqual([]);
    // The executed account note IS the settlement — no missing-note nag.
    expect(
      bookingReport.findings.filter((candidate) =>
        [
          "MISSING_MODIFICATION_CREDIT_NOTE",
          "XERO_AMOUNT_MISMATCH",
        ].includes(candidate.code)
      )
    ).toEqual([]);
  });

  // #1427: the executed invoice-applied note's overwritten payload keeps
  // refundAmountCents — the column-vetted loose read must still recover it.
  it("recovers the settlement from an EXECUTED invoice-applied note's overwritten payload (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_exec_note",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -10000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      links: [
        {
          id: "link_exec_note",
          localModel: "BookingModification",
          localId: "mod_exec_note",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_exec_note",
          xeroObjectNumber: "CN-EXEC",
          xeroObjectUrl: null,
          role: "MODIFICATION_CREDIT_NOTE",
          active: true,
          metadata: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      operations: [
        makeOperation({
          id: "operation_exec_note",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_exec_note",
          status: "SUCCEEDED",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_exec_note",
          queueType: "MODIFICATION_CREDIT_NOTE",
          // Executor-overwritten shape: document + invoiceId +
          // refundAmountCents, queueType key gone.
          requestPayload: {
            creditNotes: [{ type: "ACCRECCREDIT", total: 50.0 }],
            invoiceId: "inv_primary",
            refundAmountCents: 5000,
          },
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(
      bookingReport.findings.filter(
        (finding) =>
          finding.code === "XERO_AMOUNT_MISMATCH" &&
          finding.details.xeroObjectId === "cn_exec_note"
      )
    ).toEqual([]);
    const action = bookingReport.actions.find(
      (candidate) => candidate.type === "QUEUE_CREDIT_NOTE_ALLOCATION"
    );
    expect(action).toMatchObject({
      payload: { creditNoteId: "cn_exec_note", amountCents: 5000 },
    });
  });

  // #1427 (the #1356 third-arm rule): a pending/running credit-note
  // operation must surface as blocked instead of silence.
  it("surfaces a pending modification credit-note operation as blocked instead of staying silent (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_pending",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -3000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      operations: [
        makeOperation({
          id: "operation_pending_note",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_pending",
          status: "PENDING",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: null,
          requestPayload: {
            queueType: "MODIFICATION_CREDIT_NOTE",
            bookingId: "booking_1",
            bookingModificationId: "mod_pending",
            refundAmountCents: 3000,
          },
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    const blocked = bookingReport.findings.find(
      (candidate) => candidate.code === "BLOCKED_BY_XERO_OPERATION"
    );
    expect(blocked).toMatchObject({
      severity: "warning",
      safeToAutoApply: false,
      details: { operationId: "operation_pending_note" },
    });
    expect(bookingReport.actions.map((action) => action.type)).not.toContain(
      "QUEUE_MODIFICATION_CREDIT_NOTE"
    );
  });

  // #1427: the expected amount is now the STORED settlement (op request
  // 3000), so the policy-limited note itself is clean — but the allocation
  // evidence (4000) exceeds the note's settlement and must surface.
  it("flags allocation evidence that disagrees with the stored note settlement (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_amount_credit",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -4000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      links: [
        {
          id: "link_credit_amount",
          localModel: "BookingModification",
          localId: "mod_amount_credit",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_amount",
          xeroObjectNumber: "CN-AMOUNT",
          xeroObjectUrl: null,
          role: "MODIFICATION_CREDIT_NOTE",
          active: true,
          metadata: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: "link_allocation_amount",
          localModel: "BookingModification",
          localId: "mod_amount_credit",
          xeroObjectType: "ALLOCATION",
          xeroObjectId: "alloc_amount",
          xeroObjectNumber: null,
          xeroObjectUrl: null,
          role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
          active: true,
          metadata: {
            creditNoteId: "cn_amount",
            invoiceId: "inv_primary",
            amountCents: 4000,
          },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      operations: [
        makeOperation({
          id: "operation_credit_amount",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_amount_credit",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_amount",
          requestPayload: {
            queueType: "MODIFICATION_CREDIT_NOTE",
            bookingId: "booking_1",
            bookingModificationId: "mod_amount_credit",
            refundAmountCents: 3000,
          },
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    const amountFindings = bookingReport.findings.filter(
      (finding) => finding.code === "XERO_AMOUNT_MISMATCH"
    );
    // The note itself matches its stored settlement — no note mismatch.
    expect(
      amountFindings.find(
        (finding) => finding.details.xeroObjectId === "cn_amount"
      )
    ).toBeUndefined();
    const allocationFinding = amountFindings.find(
      (finding) => finding.details.xeroObjectId === "alloc_amount"
    );
    expect(allocationFinding).toMatchObject({
      severity: "manual_review",
      safeToAutoApply: false,
      details: {
        modificationId: "mod_amount_credit",
        expectedAmountCents: 3000,
        xeroObjectId: "alloc_amount",
      },
    });
    expect(allocationFinding?.details.mismatches).toEqual([
      {
        source: "link",
        amountCents: 4000,
        linkId: "link_allocation_amount",
      },
    ]);
  });

  // #1427 failure scenario 2 regression: a correct policy-limited note
  // (5000 of a 10000 reduction) with consistent stored evidence must NOT be
  // flagged against abs(net).
  it("does not flag a policy-limited credit note whose stored evidence agrees (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_policy",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -10000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      links: [
        {
          id: "link_policy_note",
          localModel: "BookingModification",
          localId: "mod_policy",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_policy",
          xeroObjectNumber: "CN-POLICY",
          xeroObjectUrl: null,
          role: "MODIFICATION_CREDIT_NOTE",
          active: true,
          metadata: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: "link_policy_allocation",
          localModel: "BookingModification",
          localId: "mod_policy",
          xeroObjectType: "ALLOCATION",
          xeroObjectId: "alloc_policy",
          xeroObjectNumber: null,
          xeroObjectUrl: null,
          role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
          active: true,
          metadata: {
            creditNoteId: "cn_policy",
            invoiceId: "inv_primary",
            amountCents: 5000,
          },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      operations: [
        makeOperation({
          id: "operation_policy_note",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_policy",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_policy",
          requestPayload: {
            queueType: "MODIFICATION_CREDIT_NOTE",
            bookingId: "booking_1",
            bookingModificationId: "mod_policy",
            refundAmountCents: 5000,
          },
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(
      bookingReport.findings.filter(
        (finding) => finding.code === "XERO_AMOUNT_MISMATCH"
      )
    ).toEqual([]);
    expect(bookingReport.actions.map((action) => action.type)).not.toContain(
      "MARK_MANUAL_REVIEW"
    );
  });

  // Genuine drift still surfaces: the note Xero actually holds disagrees
  // with the settlement it was enqueued with.
  it("still flags a note whose executed total drifted from its stored settlement (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_drift",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -10000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      operations: [
        makeOperation({
          id: "operation_drift_note",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_drift",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_drift",
          requestPayload: {
            queueType: "MODIFICATION_CREDIT_NOTE",
            bookingId: "booking_1",
            bookingModificationId: "mod_drift",
            refundAmountCents: 5000,
          },
          responsePayload: {
            creditNotes: [{ creditNoteID: "cn_drift", total: 65.0 }],
          },
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const amountFinding = report.passes[0].bookings[0].findings.find(
      (finding) =>
        finding.code === "XERO_AMOUNT_MISMATCH" &&
        finding.details.xeroObjectId === "cn_drift"
    );
    expect(amountFinding).toMatchObject({
      severity: "manual_review",
      safeToAutoApply: false,
      details: { expectedAmountCents: 5000 },
    });
    expect(amountFinding?.details.mismatches).toEqual([
      {
        source: "operation-response",
        amountCents: 6500,
        operationId: "operation_drift_note",
      },
    ]);
  });

  // #1427: the note exists but nothing records its settlement and the
  // payment captured money — allocating abs(net) against a possibly
  // policy-limited note over-repairs the books, so a human confirms first.
  it("routes a missing allocation to manual review when the note's settlement is unknown and money was captured (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_3",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -4000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      links: [
        {
          id: "link_credit_note",
          localModel: "BookingModification",
          localId: "mod_3",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_mod_3",
          xeroObjectNumber: "CN-003",
          xeroObjectUrl: null,
          role: "MODIFICATION_CREDIT_NOTE",
          active: true,
          metadata: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    const finding = bookingReport.findings.find(
      (candidate) => candidate.code === "MISSING_CREDIT_NOTE_ALLOCATION"
    );
    expect(finding).toMatchObject({
      severity: "manual_review",
      safeToAutoApply: false,
    });
    expect(bookingReport.actions.map((action) => action.type)).not.toContain(
      "QUEUE_CREDIT_NOTE_ALLOCATION"
    );
  });

  it("queues a missing allocation at abs(net) when the payment never captured money", async () => {
    const booking = makeBooking({
      payment: {
        ...makeBooking().payment,
        status: "PENDING",
      },
      modifications: [
        {
          id: "mod_3",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -4000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      links: [
        {
          id: "link_credit_note",
          localModel: "BookingModification",
          localId: "mod_3",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_mod_3",
          xeroObjectNumber: "CN-003",
          xeroObjectUrl: null,
          role: "MODIFICATION_CREDIT_NOTE",
          active: true,
          metadata: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    const action = bookingReport.actions.find(
      (candidate) => candidate.type === "QUEUE_CREDIT_NOTE_ALLOCATION"
    );
    expect(action).toMatchObject({
      safeToAutoApply: true,
      payload: {
        creditNoteId: "cn_mod_3",
        amountCents: 4000,
      },
    });
  });

  // #4757: an edit's note whose own create row went PARTIAL (the note made, its
  // allocation refused) is repaired by retrying that row, and while a retry
  // holds the row's claim (RUNNING) nothing is queued beside it. A fresh
  // allocation beside either would allocate the note twice.
  describe("an edit's note whose own row is PARTIAL or under repair (#4757)", () => {
    const pendingBooking = () =>
      makeBooking({
        payment: { ...makeBooking().payment, status: "PENDING" },
        modifications: [
          {
            id: "mod_3",
            bookingId: "booking_1",
            modificationType: "GUEST_REMOVE",
            priceDiffCents: -4000,
            changeFeeCents: 0,
            createdAt: new Date("2026-05-02T00:00:00Z"),
          },
        ],
      });
    const noteLink = {
      id: "link_credit_note",
      localModel: "BookingModification",
      localId: "mod_3",
      xeroObjectType: "CREDIT_NOTE",
      xeroObjectId: "cn_mod_3",
      xeroObjectNumber: "CN-003",
      xeroObjectUrl: null,
      role: "MODIFICATION_CREDIT_NOTE",
      active: true,
      metadata: null,
      createdAt: new Date("2026-05-02T00:00:00Z"),
      updatedAt: new Date("2026-05-02T00:00:00Z"),
    };
    const noteRow = (overrides: Record<string, unknown>) =>
      makeOperation({
        localId: "mod_3",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        xeroObjectType: "CREDIT_NOTE",
        xeroObjectId: "cn_mod_3",
        requestPayload: { invoiceId: "inv_primary", refundAmountCents: 4000 },
        ...overrides,
      });
    const classify = async (operations: ReturnType<typeof makeOperation>[]) => {
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        dependencies: createDependencies({ bookings: [pendingBooking()], links: [noteLink], operations }),
        scope: { all: true },
      });
      return report.passes[0].bookings[0];
    };

    it("MUTATION: retries the note's own PARTIAL row instead of queueing a fresh allocation", async () => {
      const bookingReport = await classify([noteRow({ id: "operation_partial_note", status: "PARTIAL" })]);

      expect(bookingReport.actions.map((action) => action.type)).not.toContain("QUEUE_CREDIT_NOTE_ALLOCATION");
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "MISSING_CREDIT_NOTE_ALLOCATION",
          safeToAutoApply: true,
          details: { modificationId: "mod_3", creditNoteId: "cn_mod_3", operationId: "operation_partial_note" },
        })
      );
      expect(
        bookingReport.actions.some((action) => JSON.stringify(action.payload).includes("operation_partial_note"))
      ).toBe(true);
    });

    it("MUTATION (#3993): a PARTIAL note Xero refused as already paid off is manual review, and the same row without that error still retries", async () => {
      const paidOff = await classify([
        noteRow({
          id: "operation_paid_off",
          status: "PARTIAL",
          requestPayload: { invoiceId: "inv_primary", refundAmountCents: 4000, refundMethod: "card" },
          responsePayload: { allocationError: "The invoice you are trying to allocate to has already been paid off" },
        }),
      ]);

      expect(paidOff.findings).toContainEqual(
        expect.objectContaining({ code: "MANUAL_REVIEW_REQUIRED", safeToAutoApply: false }),
      );
      expect(paidOff.actions.map((action) => action.type)).not.toContain("QUEUE_CREDIT_NOTE_ALLOCATION");
      expect(paidOff.actions.map((action) => action.type)).not.toContain("REQUEUE_XERO_OPERATION");
      expect(JSON.stringify(paidOff.findings)).toContain("Keep the refund note");

      const transient = await classify([noteRow({ id: "operation_transient", status: "PARTIAL", lastErrorMessage: "503 Service Unavailable" })]);
      expect(transient.findings).toContainEqual(
        expect.objectContaining({ code: "MISSING_CREDIT_NOTE_ALLOCATION", safeToAutoApply: true }),
      );
    });

    it("MUTATION (#3993 review L1): a paid-off bank-transfer or method-less note is not told about a refund note", async () => {
      for (const requestPayload of [
        { invoiceId: "inv_primary", refundAmountCents: 4000, refundMethod: "internet-banking" },
        { invoiceId: "inv_primary", refundAmountCents: 4000 },
      ]) {
        const paidOff = await classify([
          noteRow({
            id: "operation_paid_off_bank",
            status: "PARTIAL",
            requestPayload,
            responsePayload: { allocationError: "The invoice you are trying to allocate to has already been paid off" },
          }),
        ]);
        const text = JSON.stringify(paidOff.findings);
        expect(paidOff.findings).toContainEqual(
          expect.objectContaining({ code: "MANUAL_REVIEW_REQUIRED", safeToAutoApply: false }),
        );
        expect(text).toContain("already paid off");
        expect(text).not.toContain("refund note");
        expect(text).not.toContain("Stripe");
      }
    });

    it("MUTATION: reports a PARTIAL row whose retry is running, and queues nothing beside it", async () => {
      const bookingReport = await classify([
        noteRow({
          id: "operation_repairing_note",
          status: "RUNNING",
          lastErrorCode: XERO_PARTIAL_REPAIR_RUNNING_CODE,
          completedAt: null,
        }),
      ]);

      expect(bookingReport.actions.map((action) => action.type)).not.toContain("QUEUE_CREDIT_NOTE_ALLOCATION");
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "BLOCKED_BY_XERO_OPERATION",
          summary: "A retry is working on this modification credit note now; check again when it finishes.",
          safeToAutoApply: false,
          details: { modificationId: "mod_3", operationId: "operation_repairing_note", operationStatus: "RUNNING" },
          actions: [],
        })
      );
    });

    it("MUTATION: reports a PARTIAL row the retry refuses, and queues nothing beside it", async () => {
      const bookingReport = await classify([
        noteRow({ id: "operation_unreplayable_note", status: "PARTIAL", replayable: false }),
      ]);

      expect(bookingReport.actions.map((action) => action.type)).not.toContain("QUEUE_CREDIT_NOTE_ALLOCATION");
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "BLOCKED_BY_XERO_OPERATION",
          safeToAutoApply: false,
          details: {
            modificationId: "mod_3",
            operationId: "operation_unreplayable_note",
            operationStatus: "PARTIAL",
            retryUnsupportedReason: "This operation is not marked replayable.",
            unallocatedInvoices: [{ invoiceId: "inv_primary", amountCents: 4000 }],
          },
          actions: [],
        })
      );
    });

    // #4763 (`INV-INT-025`): resolved is done, but still reported - naming the
    // note's own row, with no action.
    it("MUTATION: reports a PARTIAL row an officer resolved in Xero, and queues nothing beside it (#4763)", async () => {
      const bookingReport = await classify([
        noteRow({ id: "operation_resolved_note", status: "PARTIAL", manuallyResolvedAt: new Date("2026-05-03T00:00:00Z") }),
      ]);

      expect(bookingReport.actions.map((action) => action.type)).not.toContain("QUEUE_CREDIT_NOTE_ALLOCATION");
      expect(bookingReport.actions.map((action) => action.type)).not.toContain("REQUEUE_XERO_OPERATION");
      expect(bookingReport.actions.some((action) => JSON.stringify(action.payload).includes("operation_resolved_note"))).toBe(false);
      expect(bookingReport.findings.filter((finding) => finding.code === "RESOLVED_IN_XERO_BY_OFFICER")).toEqual([
        expect.objectContaining({
          severity: "info",
          summary:
            "An officer marked this modification credit note's operation resolved in Xero: they finished its allocation by hand there, so it is treated as done and is never re-run. Any allocation of this note not linked here was made in Xero; if the resolve was a mistake, allocate the rest by hand in Xero.",
          safeToAutoApply: false,
          details: expect.objectContaining({
            modificationId: "mod_3",
            creditNoteId: "cn_mod_3",
            operationId: "operation_resolved_note",
            operationStatus: "PARTIAL",
            manuallyResolvedAt: new Date("2026-05-03T00:00:00Z"),
          }),
          actions: [],
        }),
      ]);
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_CREDIT_NOTE_ALLOCATION");
    });

    // #4757 review F1: an allocation row in flight beside the PARTIAL row (one the
    // tool queued before #4757) - the retry's allocation key embeds the amount,
    // so a retry beside it could allocate the note twice. Reported, nothing offered.
    it.each(["PENDING", "RUNNING", "WAITING_PAYMENT"])(
      "MUTATION: offers no retry of a PARTIAL row beside a %s allocation row, and reports that row",
      async (status) => {
        const bookingReport = await classify([
          noteRow({ id: "operation_partial_note", status: "PARTIAL" }),
          makeOperation({
            id: "operation_live_allocation",
            localId: "mod_3",
            entityType: "ALLOCATION",
            operationType: "ALLOCATE",
            status,
            completedAt: null,
            createdAt: new Date("2026-07-01T00:00:00.000Z"), // queued just now: not stuck
            xeroObjectType: "ALLOCATION",
            xeroObjectId: null,
            requestPayload: { creditNoteId: "cn_mod_3", invoiceId: "inv_primary", amountCents: 3500 },
          }),
        ]);

        expect(bookingReport.actions.map((action) => action.type)).not.toContain("REQUEUE_XERO_OPERATION");
        expect(bookingReport.actions.map((action) => action.type)).not.toContain("QUEUE_CREDIT_NOTE_ALLOCATION");
        expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_CREDIT_NOTE_ALLOCATION");
        expect(bookingReport.findings).toContainEqual(
          expect.objectContaining({
            code: "BLOCKED_BY_XERO_OPERATION",
            summary: "A Xero credit-note allocation operation is already pending or running.",
            safeToAutoApply: false,
            details: { modificationId: "mod_3", operationId: "operation_live_allocation", operationStatus: status },
            actions: [],
          })
        );
      }
    );

    // #4757 review round 3: beside any other allocation row of the note's, the
    // edit arm gives exactly main's answer for that row - its own retry, a
    // blocked report, or the resolved report - and never the note's retry too,
    // a second route to one allocation.
    const allocationRow = (overrides: Record<string, unknown>) =>
      makeOperation({
        localId: "mod_3",
        entityType: "ALLOCATION",
        operationType: "ALLOCATE",
        xeroObjectType: "ALLOCATION",
        xeroObjectId: null,
        requestPayload: { creditNoteId: "cn_mod_3", invoiceId: "inv_primary", amountCents: 3500 },
        ...overrides,
      });
    // The fixture's unrelated primary-invoice link backfill aside.
    const actionsOf = (bookingReport: Awaited<ReturnType<typeof classify>>) =>
      bookingReport.actions
        .filter((action) => action.type !== "SYNC_PAYMENT_PRIMARY_INVOICE_LINK")
        .map((action) => [action.type, action.safeToAutoApply, action.payload]);

    it("MUTATION: retries a FAILED allocation row beside a PARTIAL row, as main did, and not the PARTIAL row", async () => {
      const bookingReport = await classify([
        noteRow({ id: "operation_partial_note", status: "PARTIAL" }),
        allocationRow({ id: "operation_failed_allocation", status: "FAILED" }),
      ]);

      expect(actionsOf(bookingReport)).toEqual([["REQUEUE_XERO_OPERATION", true, { operationId: "operation_failed_allocation" }]]);
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "BLOCKED_BY_XERO_OPERATION",
          safeToAutoApply: true,
          details: { modificationId: "mod_3", operationId: "operation_failed_allocation", operationStatus: "FAILED" },
        })
      );
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_CREDIT_NOTE_ALLOCATION");
    });

    it("MUTATION: reports an unretryable FAILED allocation row beside a PARTIAL row, as main did, and offers nothing", async () => {
      const bookingReport = await classify([
        noteRow({ id: "operation_partial_note", status: "PARTIAL" }),
        allocationRow({ id: "operation_failed_allocation", status: "FAILED", replayable: false }),
      ]);

      expect(actionsOf(bookingReport)).toEqual([]);
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "BLOCKED_BY_XERO_OPERATION",
          summary: "A Xero credit-note allocation operation failed and cannot be auto-retried - resolve the operation manually.",
          safeToAutoApply: false,
          details: { modificationId: "mod_3", operationId: "operation_failed_allocation", operationStatus: "FAILED" },
        })
      );
    });

    it("MUTATION: offers no retry of a PARTIAL row beside an allocation row resolved in Xero, as main did (INV-INT-025)", async () => {
      const bookingReport = await classify([
        noteRow({ id: "operation_partial_note", status: "PARTIAL" }),
        allocationRow({ id: "operation_resolved_allocation", status: "FAILED", manuallyResolvedAt: new Date("2026-06-30T21:00:00.000Z") }),
      ]);

      expect(actionsOf(bookingReport)).toEqual([]);
      // An allocation row keeps the general wording; only the note's own row
      // gets the finished-by-hand one (#4763).
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "RESOLVED_IN_XERO_BY_OFFICER",
          summary:
            "An officer marked this booking's Xero credit-note allocation operation resolved in Xero, so it is treated as done and is never re-run. The club's records hold no Xero credit-note allocation for it; if the resolve was a mistake, raise it by hand in Xero.",
          details: expect.objectContaining({ modificationId: "mod_3", operationId: "operation_resolved_allocation" }),
        })
      );
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_CREDIT_NOTE_ALLOCATION");
    });

    // #4763 with Xero review F8: the resolved note row is reported, and a
    // separate allocation failure beside it too - report-only, never retried,
    // since the officer allocated the note by hand.
    it.each([
      ["FAILED", {}],
      ["FAILED and unretryable", { replayable: false }],
      ["PENDING", { status: "PENDING", completedAt: null, createdAt: new Date("2026-07-01T00:00:00.000Z") }],
    ])(
      "MUTATION: reports both a resolved PARTIAL row and a %s allocation row beside it, and offers nothing (#4763)",
      async (_label, overrides) => {
        const bookingReport = await classify([
          noteRow({ id: "operation_resolved_note", status: "PARTIAL", manuallyResolvedAt: new Date("2026-05-03T00:00:00Z") }),
          allocationRow({ id: "operation_failed_allocation", status: "FAILED", ...overrides }),
        ]);

        expect(actionsOf(bookingReport)).toEqual([]);
        expect(bookingReport.findings).toContainEqual(
          expect.objectContaining({
            code: "RESOLVED_IN_XERO_BY_OFFICER",
            details: expect.objectContaining({ creditNoteId: "cn_mod_3", operationId: "operation_resolved_note" }),
            actions: [],
          })
        );
        expect(bookingReport.findings).toContainEqual(
          expect.objectContaining({
            code: "BLOCKED_BY_XERO_OPERATION",
            safeToAutoApply: false,
            details: expect.objectContaining({ modificationId: "mod_3", operationId: "operation_failed_allocation" }),
            actions: [],
          })
        );
      }
    );

    // #4757 review S1: the note's own attempt (this note, its invoice AND
    // amount: Xero's key) is covered by the note's retry, which links it with
    // the note's role; resolved by hand, the note is done.
    it("MUTATION: retries the PARTIAL row beside its own FAILED attempt", async () => {
      const bookingReport = await classify([
        noteRow({ id: "operation_partial_note", status: "PARTIAL" }),
        allocationRow({ id: "operation_own_allocation", status: "FAILED", requestPayload: { creditNoteId: "cn_mod_3", invoiceId: "inv_primary", amountCents: 4000 } }),
      ]);

      expect(actionsOf(bookingReport)).toEqual([["REQUEUE_XERO_OPERATION", true, { operationId: "operation_partial_note" }]]);
    });

    it("MUTATION: retries the evidence-sized row, not the own attempt listed ahead of it, from the dispatcher's match", async () => {
      const bookingReport = await classify([
        noteRow({ id: "operation_partial_note", status: "PARTIAL" }),
        allocationRow({ id: "operation_own_allocation", status: "FAILED", requestPayload: { creditNoteId: "cn_mod_3", invoiceId: "inv_primary", amountCents: 4000 } }),
        allocationRow({ id: "operation_failed_allocation", status: "FAILED" }),
      ]);

      expect(actionsOf(bookingReport)).toEqual([["REQUEUE_XERO_OPERATION", true, { operationId: "operation_failed_allocation" }]]);
    });

    const UNRETRYABLE_EDIT_SUMMARY =
      "A modification credit note's allocation did not complete and its operation cannot be retried here - allocate it by hand in Xero.";

    // #4762 review F1: a PARTIAL row the retry refuses, whose own attempt was
    // resolved by hand: done, never a standing allocate-by-hand.
    it("MUTATION: reports a PARTIAL row the retry refuses done when its own attempt was resolved by hand (#4762 F1)", async () => {
      const bookingReport = await classify([
        noteRow({ id: "operation_unreplayable_note", status: "PARTIAL", replayable: false }),
        allocationRow({
          id: "operation_own_allocation",
          status: "FAILED",
          manuallyResolvedAt: new Date("2026-06-30T21:00:00.000Z"),
          requestPayload: { creditNoteId: "cn_mod_3", invoiceId: "inv_primary", amountCents: 4000 },
        }),
      ]);

      expect(actionsOf(bookingReport)).toEqual([]);
      expect(bookingReport.findings.map((finding) => finding.code)).toContain("RESOLVED_IN_XERO_BY_OFFICER");
      expect(bookingReport.findings.map((finding) => finding.summary)).not.toContain(UNRETRYABLE_EDIT_SUMMARY);
    });

    // #4762 review round 3: another unresolved allocation row goes first, as
    // beside the note's retry (#4757 S1): retried, or reported if it cannot be.
    it.each([
      ["retried", {}, [["REQUEUE_XERO_OPERATION", true, { operationId: "operation_failed_allocation" }]], true],
      ["reported blocked", { replayable: false }, [], false],
    ])(
      "MUTATION: another FAILED allocation row beside a PARTIAL row the retry refuses is %s first, not an allocate-by-hand (#4762)",
      async (_label, overrides, actions, safeToAutoApply) => {
        const bookingReport = await classify([
          noteRow({ id: "operation_unreplayable_note", status: "PARTIAL", replayable: false }),
          allocationRow({ id: "operation_failed_allocation", status: "FAILED", ...overrides }),
        ]);

        expect(actionsOf(bookingReport)).toEqual(actions);
        expect(bookingReport.findings).toContainEqual(
          expect.objectContaining({
            code: "BLOCKED_BY_XERO_OPERATION",
            safeToAutoApply,
            details: { modificationId: "mod_3", operationId: "operation_failed_allocation", operationStatus: "FAILED" },
          })
        );
        expect(bookingReport.findings.map((finding) => finding.summary)).not.toContain(UNRETRYABLE_EDIT_SUMMARY);
      }
    );

    // #4757 round 5: one resolved in Xero for another note is that note's concern.
    it("MUTATION: an allocation row resolved for another note does not hold back the report of a PARTIAL row the retry refuses (#4762)", async () => {
      const bookingReport = await classify([
        noteRow({ id: "operation_unreplayable_note", status: "PARTIAL", replayable: false }),
        allocationRow({
          id: "operation_other_note_allocation",
          status: "FAILED",
          manuallyResolvedAt: new Date("2026-06-30T21:00:00.000Z"),
          requestPayload: { creditNoteId: "cn_other", invoiceId: "inv_primary", amountCents: 4000 },
        }),
      ]);

      expect(actionsOf(bookingReport)).toEqual([]);
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "BLOCKED_BY_XERO_OPERATION",
          summary: UNRETRYABLE_EDIT_SUMMARY,
          details: expect.objectContaining({ operationId: "operation_unreplayable_note", unallocatedInvoices: [{ invoiceId: "inv_primary", amountCents: 4000 }] }),
        })
      );
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("RESOLVED_IN_XERO_BY_OFFICER");
    });

    // #4762 review F2: an allocation in flight beside a PARTIAL row the retry
    // refuses is reported, never an allocate-by-hand beside it.
    it("MUTATION: reports a PENDING allocation row beside a PARTIAL row the retry refuses, not an allocate-by-hand (#4762 F2)", async () => {
      const bookingReport = await classify([
        noteRow({ id: "operation_unreplayable_note", status: "PARTIAL", replayable: false }),
        allocationRow({ id: "operation_live_allocation", status: "PENDING", completedAt: null, createdAt: new Date("2026-07-01T00:00:00.000Z") }),
      ]);

      expect(actionsOf(bookingReport)).toEqual([]);
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "BLOCKED_BY_XERO_OPERATION",
          summary: "A Xero credit-note allocation operation is already pending or running.",
          safeToAutoApply: false,
          details: { modificationId: "mod_3", operationId: "operation_live_allocation", operationStatus: "PENDING" },
        })
      );
      expect(bookingReport.findings.map((finding) => finding.summary)).not.toContain(UNRETRYABLE_EDIT_SUMMARY);
    });

    it("reports, and offers nothing for, a PARTIAL row whose own attempt was resolved by hand", async () => {
      const bookingReport = await classify([
        noteRow({ id: "operation_partial_note", status: "PARTIAL" }),
        allocationRow({
          id: "operation_own_allocation",
          status: "FAILED",
          manuallyResolvedAt: new Date("2026-06-30T21:00:00.000Z"),
          requestPayload: { creditNoteId: "cn_mod_3", invoiceId: "inv_primary", amountCents: 4000 },
        }),
      ]);

      expect(actionsOf(bookingReport)).toEqual([]);
      expect(bookingReport.findings.map((finding) => finding.code)).toContain("RESOLVED_IN_XERO_BY_OFFICER");
    });

    // Stricter than main, which ranks the FAILED row first and would retry it
    // beside the one in flight: a row in flight is reported, nothing offered.
    it("MUTATION: offers no retry at all beside an allocation row in flight, even with a FAILED one too", async () => {
      const bookingReport = await classify([
        noteRow({ id: "operation_partial_note", status: "PARTIAL" }),
        allocationRow({ id: "operation_failed_allocation", status: "FAILED" }),
        allocationRow({ id: "operation_live_allocation", status: "PENDING", completedAt: null, createdAt: new Date("2026-07-01T00:00:00.000Z") }),
      ]);

      expect(actionsOf(bookingReport)).toEqual([]);
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "BLOCKED_BY_XERO_OPERATION",
          safeToAutoApply: false,
          details: { modificationId: "mod_3", operationId: "operation_live_allocation", operationStatus: "PENDING" },
        })
      );
    });

    // Not main's answer, deliberately: while a retry runs on the note's row, a
    // retry of the FAILED allocation row beside it is the same second route
    // (#4259 review F1). Reported; offered once the repair ends.
    it("MUTATION: offers no allocation row's retry beside a running repair of the note's row", async () => {
      const bookingReport = await classify([
        noteRow({ id: "operation_repairing_note", status: "RUNNING", lastErrorCode: XERO_PARTIAL_REPAIR_RUNNING_CODE, completedAt: null }),
        allocationRow({ id: "operation_failed_allocation", status: "FAILED" }),
      ]);

      expect(actionsOf(bookingReport)).toEqual([]);
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "BLOCKED_BY_XERO_OPERATION",
          summary: "A retry is working on this modification credit note now; check again when it finishes.",
          details: { modificationId: "mod_3", operationId: "operation_repairing_note", operationStatus: "RUNNING" },
        })
      );
    });

    it("MUTATION: another note's rows do not stand in for this note's missing allocation", async () => {
      const bookingReport = await classify([
        noteRow({ id: "operation_other_partial", status: "PARTIAL", xeroObjectId: "cn_other" }),
        noteRow({ id: "operation_other_running", status: "RUNNING", lastErrorCode: XERO_PARTIAL_REPAIR_RUNNING_CODE, xeroObjectId: "cn_other" }),
      ]);

      expect(bookingReport.actions.find((action) => action.type === "QUEUE_CREDIT_NOTE_ALLOCATION")).toMatchObject({
        safeToAutoApply: true,
        payload: { creditNoteId: "cn_mod_3", amountCents: 4000 },
      });
    });

    it("stands down on a PARTIAL row whose allocation has since landed", async () => {
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        dependencies: createDependencies({
          bookings: [pendingBooking()],
          links: [
            noteLink,
            {
              ...noteLink,
              id: "link_allocation",
              xeroObjectType: "ALLOCATION",
              xeroObjectId: "alloc_mod_3",
              role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
              metadata: { creditNoteId: "cn_mod_3", invoiceId: "inv_primary", amountCents: 4000 },
            },
          ],
          operations: [noteRow({ id: "operation_partial_note", status: "PARTIAL" })],
        }),
        scope: { all: true },
      });
      const bookingReport = report.passes[0].bookings[0];

      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_CREDIT_NOTE_ALLOCATION");
      expect(bookingReport.actions.some((action) => JSON.stringify(action.payload).includes("operation_partial_note"))).toBe(false);
    });
  });

  // #1427 (B1): the resolved note's own enqueue payload outranks a later
  // CANCELLED null-id attempt at a different amount — a retired mis-sized
  // re-queue must neither flag the healthy note nor size its allocation.
  it("prefers the resolved note's own payload over a newer cancelled attempt (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_order",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -10000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      links: [
        {
          id: "link_order_note",
          localModel: "BookingModification",
          localId: "mod_order",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_order",
          xeroObjectNumber: "CN-ORDER",
          xeroObjectUrl: null,
          role: "MODIFICATION_CREDIT_NOTE",
          active: true,
          metadata: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      operations: [
        makeOperation({
          id: "operation_order_original",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_order",
          status: "SUCCEEDED",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_order",
          createdAt: new Date("2026-05-02T10:00:00Z"),
          requestPayload: {
            queueType: "MODIFICATION_CREDIT_NOTE",
            bookingId: "booking_1",
            bookingModificationId: "mod_order",
            refundAmountCents: 5000,
          },
        }),
        makeOperation({
          id: "operation_order_cancelled",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_order",
          status: "CANCELLED",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: null,
          createdAt: new Date("2026-05-02T10:05:00Z"),
          requestPayload: {
            queueType: "MODIFICATION_CREDIT_NOTE",
            bookingId: "booking_1",
            bookingModificationId: "mod_order",
            refundAmountCents: 8000,
          },
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    // The 5000 note reads clean against its own payload.
    expect(
      bookingReport.findings.filter(
        (finding) =>
          finding.code === "XERO_AMOUNT_MISMATCH" &&
          finding.details.xeroObjectId === "cn_order"
      )
    ).toEqual([]);
    // And the missing allocation is sized from the note's payload, not the
    // cancelled attempt and not abs(net).
    const action = bookingReport.actions.find(
      (candidate) => candidate.type === "QUEUE_CREDIT_NOTE_ALLOCATION"
    );
    expect(action).toMatchObject({
      payload: { creditNoteId: "cn_order", amountCents: 5000 },
    });
  });

  // #1427: a bare legacy payload (no queueType) still sizes the expectation
  // as a last resort — it must not fall back to abs(net) and flag the note
  // it itself describes.
  it("sizes from a bare legacy payload instead of flagging the note against abs(net) (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_legacy",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -4000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      links: [
        {
          id: "link_legacy_note",
          localModel: "BookingModification",
          localId: "mod_legacy",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_legacy",
          xeroObjectNumber: "CN-LEGACY",
          xeroObjectUrl: null,
          role: "MODIFICATION_CREDIT_NOTE",
          active: true,
          metadata: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      operations: [
        makeOperation({
          id: "operation_legacy_note",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_legacy",
          status: "SUCCEEDED",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_legacy",
          requestPayload: { refundAmountCents: 3000 },
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(
      bookingReport.findings.filter(
        (finding) =>
          finding.code === "XERO_AMOUNT_MISMATCH" &&
          finding.details.xeroObjectId === "cn_legacy"
      )
    ).toEqual([]);
    const action = bookingReport.actions.find(
      (candidate) => candidate.type === "QUEUE_CREDIT_NOTE_ALLOCATION"
    );
    expect(action).toMatchObject({
      payload: { creditNoteId: "cn_legacy", amountCents: 3000 },
    });
  });

  // #1427: a PARTIAL account-credit-note op with no object id must not
  // pollute the invoice-applied note's mismatch evidence.
  it("keeps account-credit operation payloads out of the note's mismatch evidence (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_pollute",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -10000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      links: [
        {
          id: "link_pollute_note",
          localModel: "BookingModification",
          localId: "mod_pollute",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_pollute",
          xeroObjectNumber: "CN-POLLUTE",
          xeroObjectUrl: null,
          role: "MODIFICATION_CREDIT_NOTE",
          active: true,
          metadata: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: "link_pollute_allocation",
          localModel: "BookingModification",
          localId: "mod_pollute",
          xeroObjectType: "ALLOCATION",
          xeroObjectId: "alloc_pollute",
          xeroObjectNumber: null,
          xeroObjectUrl: null,
          role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
          active: true,
          metadata: {
            creditNoteId: "cn_pollute",
            invoiceId: "inv_primary",
            amountCents: 5000,
          },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      operations: [
        makeOperation({
          id: "operation_pollute_note",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_pollute",
          status: "SUCCEEDED",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_pollute",
          requestPayload: {
            queueType: "MODIFICATION_CREDIT_NOTE",
            bookingId: "booking_1",
            bookingModificationId: "mod_pollute",
            refundAmountCents: 5000,
          },
        }),
        makeOperation({
          id: "operation_pollute_account",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_pollute",
          status: "PARTIAL",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: null,
          requestPayload: {
            queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE",
            bookingId: "booking_1",
            paymentId: "payment_1",
            bookingModificationId: "mod_pollute",
            refundAmountCents: 2000,
          },
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    expect(
      report.passes[0].bookings[0].findings.filter(
        (finding) => finding.code === "XERO_AMOUNT_MISMATCH"
      )
    ).toEqual([]);
  });

  // #1427 (C4): a SUCCEEDED account-credit-note op must not resolve as the
  // invoice-applied note (its allocation against the primary invoice would
  // double-count the credit) nor block the missing-note classification.
  it("does not resolve or block on an account-credit note when the invoice-applied note is missing (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_misresolve",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -10000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      operations: [
        makeOperation({
          id: "operation_account_success",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_misresolve",
          status: "SUCCEEDED",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_account_note",
          requestPayload: {
            queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE",
            bookingId: "booking_1",
            paymentId: "payment_1",
            bookingModificationId: "mod_misresolve",
            refundAmountCents: 2000,
          },
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    // No allocation of the account note against the primary invoice, no
    // wrong link, no blocked finding — and no "missing note" nag either:
    // the account credit IS this modification's legitimate settlement.
    const allocationActions = bookingReport.actions.filter(
      (candidate) => candidate.type === "QUEUE_CREDIT_NOTE_ALLOCATION"
    );
    expect(allocationActions).toEqual([]);
    expect(
      bookingReport.findings.filter((candidate) =>
        [
          "MISSING_MODIFICATION_CREDIT_NOTE",
          "MISSING_CREDIT_NOTE_ALLOCATION",
          "BLOCKED_BY_XERO_OPERATION",
          "XERO_AMOUNT_MISMATCH",
        ].includes(candidate.code)
      )
    ).toEqual([]);
  });

  // #1427 BLOCKER regression (review, empirically reproduced): the
  // pre-column executed ledger has queueType NULL in BOTH the column (the
  // #1347 backfill copied from already-overwritten payloads) and the
  // payload (the account-credit executor leaves a bare document). The
  // correlation-key segment is the only surviving discriminator — without
  // it, the member's unapplied account-credit note resolves as the
  // invoice-applied note and gets allocated against the PAID primary
  // invoice, sized to its own total so Xero silently accepts.
  it("discriminates a PRE-COLUMN executed account-credit note by its correlation key (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_precol_account",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -10000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      operations: [
        makeOperation({
          id: "operation_precol_account",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_precol_account",
          status: "SUCCEEDED",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_precol_account",
          queueType: null,
          correlationKey:
            "booking-mod:mod_precol_account:mod-unapplied-credit-note:5000:v1",
          idempotencyKey:
            "booking-mod:mod_precol_account:mod-unapplied-credit-note:5000:v1",
          requestPayload: {
            creditNotes: [{ type: "ACCRECCREDIT", total: 50.0 }],
          },
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(
      bookingReport.actions.filter(
        (candidate) => candidate.type === "QUEUE_CREDIT_NOTE_ALLOCATION"
      )
    ).toEqual([]);
    // Settled by account credit: nothing to repair, nothing to nag.
    expect(
      bookingReport.findings.filter((candidate) =>
        [
          "MISSING_MODIFICATION_CREDIT_NOTE",
          "MISSING_CREDIT_NOTE_ALLOCATION",
          "XERO_AMOUNT_MISMATCH",
        ].includes(candidate.code)
      )
    ).toEqual([]);
  });

  // The pre-column executed INVOICE-APPLIED note keeps working through the
  // same correlation-key hint: overwritten payload, null column.
  it("recovers a PRE-COLUMN executed invoice-applied note via its correlation key (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_precol_note",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -10000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      links: [
        {
          id: "link_precol_note",
          localModel: "BookingModification",
          localId: "mod_precol_note",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_precol_note",
          xeroObjectNumber: "CN-PRECOL",
          xeroObjectUrl: null,
          role: "MODIFICATION_CREDIT_NOTE",
          active: true,
          metadata: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      operations: [
        makeOperation({
          id: "operation_precol_note",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_precol_note",
          status: "SUCCEEDED",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_precol_note",
          queueType: null,
          correlationKey:
            "booking-mod:mod_precol_note:mod-credit-note:5000:v1",
          idempotencyKey:
            "booking-mod:mod_precol_note:mod-credit-note:5000:v1",
          requestPayload: {
            creditNotes: [{ type: "ACCRECCREDIT", total: 50.0 }],
            invoiceId: "inv_primary",
            refundAmountCents: 5000,
          },
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(
      bookingReport.findings.filter(
        (finding) =>
          finding.code === "XERO_AMOUNT_MISMATCH" &&
          finding.details.xeroObjectId === "cn_precol_note"
      )
    ).toEqual([]);
    const action = bookingReport.actions.find(
      (candidate) => candidate.type === "QUEUE_CREDIT_NOTE_ALLOCATION"
    );
    expect(action).toMatchObject({
      payload: { creditNoteId: "cn_precol_note", amountCents: 5000 },
    });
  });

  // #1427 third arm for allocations: a live-but-not-retryable allocation op
  // blocks instead of minting a differently-sized sibling.
  it("surfaces a pending allocation operation as blocked instead of re-queueing beside it (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_alloc_pending",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -4000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      links: [
        {
          id: "link_alloc_pending_note",
          localModel: "BookingModification",
          localId: "mod_alloc_pending",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_alloc_pending",
          xeroObjectNumber: "CN-AP",
          xeroObjectUrl: null,
          role: "MODIFICATION_CREDIT_NOTE",
          active: true,
          metadata: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      operations: [
        makeOperation({
          id: "operation_alloc_pending",
          entityType: "ALLOCATION",
          operationType: "ALLOCATE",
          localId: "mod_alloc_pending",
          status: "PENDING",
          xeroObjectType: "ALLOCATION",
          xeroObjectId: null,
          requestPayload: {
            queueType: "CREDIT_NOTE_ALLOCATION",
            creditNoteId: "cn_alloc_pending",
            invoiceId: "inv_primary",
            amountCents: 4000,
          },
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.actions.map((action) => action.type)).not.toContain(
      "QUEUE_CREDIT_NOTE_ALLOCATION"
    );
    const blocked = bookingReport.findings.find(
      (candidate) =>
        candidate.code === "BLOCKED_BY_XERO_OPERATION" &&
        candidate.details.operationId === "operation_alloc_pending"
    );
    expect(blocked).toMatchObject({
      severity: "warning",
      safeToAutoApply: false,
    });
  });

  // #1427: a FAILED-unretryable blocking op must say so — not claim to be
  // "pending or running".
  it("labels a failed unretryable credit-note operation accurately in the blocked finding (#1427)", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_failed_note",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -3000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      operations: [
        makeOperation({
          id: "operation_failed_note",
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localId: "mod_failed_note",
          status: "FAILED",
          replayable: false,
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: null,
          requestPayload: {
            queueType: "MODIFICATION_CREDIT_NOTE",
            bookingId: "booking_1",
            bookingModificationId: "mod_failed_note",
            refundAmountCents: 3000,
          },
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const blocked = report.passes[0].bookings[0].findings.find(
      (candidate) =>
        candidate.code === "BLOCKED_BY_XERO_OPERATION" &&
        candidate.details.operationId === "operation_failed_note"
    );
    expect(blocked).toMatchObject({ safeToAutoApply: false });
    expect(blocked?.summary).toContain("cannot be auto-retried");
  });

  it("is idempotent on reruns once a missing supplementary invoice has been repaired", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_4",
          bookingId: "booking_1",
          modificationType: "GUEST_ADD",
          priceDiffCents: 1500,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    });
    const state = {
      bookings: [booking],
      links: [] as any[],
      // #3199: invoice first, edit second - so the repair is offered at all.
      operations: [makePrimaryInvoiceCreateOperation()] as any[],
    };
    const deps = createDependencies(state);

    const firstRun = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    expect(firstRun.passes.length).toBeGreaterThan(1);
    expect(firstRun.summary.bookingsWithFindings).toBe(0);
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledTimes(1);

    const secondRun = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    expect(secondRun.summary.bookingsWithFindings).toBe(0);
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledTimes(1);
  });

  // #4104 (#4128 review C5): a late capture's refund that Stripe failed later
  // is owed again by a row of its own; the repair must not offer it as well.
  it("MUTATION: leaves out of the late-capture refund what a failed-later card refund row still owes", async () => {
    const transaction = {
      id: "txn_primary",
      paymentId: "payment_1",
      kind: "PRIMARY",
      source: "STRIPE",
      stripePaymentIntentId: "pi_primary_captured",
      amountCents: 10000,
      refundedAmountCents: 0,
      status: "SUCCEEDED",
      paymentMethodId: "pm_123",
      reason: null,
      createdAt: new Date("2026-05-01T00:00:00Z"),
      updatedAt: new Date("2026-05-01T00:00:00Z"),
    };
    const booking = makeBooking({
      status: "CANCELLED",
      payment: { ...makeBooking().payment, amountCents: 10000, refundedAmountCents: 0, status: "SUCCEEDED", transactions: [transaction] },
    });
    const owing = (amountCents: number) =>
      createDependencies({
        bookings: [booking],
        failedLaterRows: [
          { paymentId: "payment_1", idempotencyKey: "card_refund_failed_later_re_1", allocationPlan: [{ paymentTransactionId: "txn_primary", amountCents }] },
        ],
      });
    const lateCaptureRefund = async (deps: ReturnType<typeof createDependencies>) =>
      (await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } })).passes[0].bookings[0].actions.find(
        (action) => action.type === "AUTO_REFUND_LATE_CAPTURED_PAYMENT",
      );

    expect((await lateCaptureRefund(owing(4000)))?.payload).toMatchObject({
      refundAmountCents: 6000,
      allocation: [{ paymentTransactionId: "txn_primary", amountCents: 6000 }],
    });
    // All of it owed by the row: nothing is offered.
    expect(await lateCaptureRefund(owing(10000))).toBeUndefined();
  });

  it("classifies cancelled bookings using per-intent transaction state instead of aggregate payment status", async () => {
    const booking = makeBooking({
      status: "CANCELLED",
      payment: {
        ...makeBooking().payment,
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
        additionalPaymentIntentId: "pi_additional_pending",
        additionalAmountCents: 3000,
        additionalPaymentStatus: "PENDING",
        transactions: [
          {
            id: "txn_primary",
            paymentId: "payment_1",
            kind: "PRIMARY",
            source: "STRIPE",
            stripePaymentIntentId: "pi_primary_captured",
            amountCents: 10000,
            refundedAmountCents: 0,
            status: "SUCCEEDED",
            paymentMethodId: "pm_123",
            reason: null,
            createdAt: new Date("2026-05-01T00:00:00Z"),
            updatedAt: new Date("2026-05-01T00:00:00Z"),
          },
          {
            id: "txn_additional",
            paymentId: "payment_1",
            kind: "ADDITIONAL",
            source: "STRIPE",
            stripePaymentIntentId: "pi_additional_pending",
            amountCents: 3000,
            refundedAmountCents: 0,
            status: "PENDING",
            paymentMethodId: null,
            reason: "date_change",
            createdAt: new Date("2026-05-02T00:00:00Z"),
            updatedAt: new Date("2026-05-02T00:00:00Z"),
          },
        ],
      },
    });
    const deps = createDependencies({ bookings: [booking] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.map((finding) => finding.code)).toContain(
      "CANCELLED_IN_FLIGHT_PAYMENT"
    );
    expect(bookingReport.findings.map((finding) => finding.code)).toContain(
      "LATE_CAPTURE_AFTER_CANCELLATION"
    );
    expect(bookingReport.findings.map((finding) => finding.code)).not.toContain(
      "CANCELLED_BOOKING_OPEN_INVOICE"
    );

    const inFlightAction = bookingReport.actions.find(
      (action) => action.type === "REPAIR_CANCELLED_IN_FLIGHT_PAYMENT"
    );
    expect(inFlightAction?.payload).toMatchObject({
      paymentIntentIds: ["pi_additional_pending"],
    });

    const lateCaptureAction = bookingReport.actions.find(
      (action) => action.type === "AUTO_REFUND_LATE_CAPTURED_PAYMENT"
    );
    expect(lateCaptureAction?.payload).toMatchObject({
      paymentId: "payment_1",
      refundAmountCents: 10000,
    });
    // #1491: with no recorded cancellation-refund decision, the finding
    // surfaces but the refund is NEVER auto-applied — an operator confirms
    // late capture vs a deliberate 0%-tier policy retention first.
    expect(lateCaptureAction?.safeToAutoApply).toBe(false);
    const lateCaptureFinding = bookingReport.findings.find(
      (finding) => finding.code === "LATE_CAPTURE_AFTER_CANCELLATION"
    );
    expect(lateCaptureFinding?.safeToAutoApply).toBe(false);
  });

  it("offers no refund of a late capture a treasurer-approval task owns, open or kept (#3639 review F3)", async () => {
    const booking = makeBooking({
      status: "CANCELLED",
      payment: {
        ...makeBooking().payment,
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
        transactions: [
          {
            id: "txn_primary",
            paymentId: "payment_1",
            kind: "PRIMARY",
            source: "STRIPE",
            stripePaymentIntentId: "pi_held",
            amountCents: 10000,
            refundedAmountCents: 0,
            status: "SUCCEEDED",
            paymentMethodId: "pm_123",
            reason: "cancelled_booking_late_capture",
            createdAt: new Date("2026-05-01T00:00:00Z"),
            updatedAt: new Date("2026-05-01T00:00:00Z"),
          },
        ],
      },
    });
    // The loader asks for every approval task on the booking, any status: an
    // OPEN one is waiting for a treasurer, a DISMISSED one was kept.
    const deps = createDependencies({
      bookings: [booking],
      lateCaptureApprovalTasks: [
        { bookingId: booking.id, lateCaptureApprovalIntentId: "pi_held" },
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.map((f) => f.code)).not.toContain(
      "LATE_CAPTURE_AFTER_CANCELLATION"
    );
    expect(
      bookingReport.actions.some((a) => a.type === "AUTO_REFUND_LATE_CAPTURED_PAYMENT")
    ).toBe(false);

    // CONTROL: the same booking with no approval task still reports it.
    const control = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({ bookings: [booking] }),
      scope: { all: true },
    });
    expect(control.passes[0].bookings[0].findings.map((f) => f.code)).toContain(
      "LATE_CAPTURE_AFTER_CANCELLATION"
    );
  });

  /**
   * #3635 (owner and orchestrator decisions 29 Sep 2026, `INV-PAY-110`): a late
   * capture a treasurer KEPT - the booking's own payment, or a change payment on
   * a booking Xero never invoiced - is recorded by its own kept-capture invoice
   * for the GROSS capture, anchored on the approval task, dated the capture day.
   * The dismissal queues it; this queues one nobody queued, automatically, and
   * the pass re-reads the task under its row lock before it does.
   */
  describe("a kept late capture recorded by its own invoice (#3635)", () => {
    const RAISED_AT = new Date("2026-05-01T00:05:00Z");
    const keptBooking = (
      payment: Record<string, unknown> = {},
      capture: Record<string, unknown> = {},
    ) =>
      makeBooking({
        status: "CANCELLED",
        payment: {
          ...makeBooking().payment,
          xeroInvoiceId: null,
          xeroInvoiceNumber: null,
          amountCents: 10000,
          refundedAmountCents: 0,
          status: "SUCCEEDED",
          transactions: [
            {
              id: "txn_primary",
              paymentId: "payment_1",
              kind: "PRIMARY",
              source: "STRIPE",
              stripePaymentIntentId: "pi_kept",
              amountCents: 10000,
              refundedAmountCents: 0,
              status: "SUCCEEDED",
              paymentMethodId: "pm_123",
              reason: "cancelled_booking_late_capture",
              createdAt: new Date("2026-05-01T00:00:00Z"),
              updatedAt: new Date("2026-05-01T00:00:00Z"),
              ...capture,
            },
          ],
          ...payment,
        },
      });
    const keptOperation = (status: string) => ({
      id: "op_kept_invoice",
      direction: "OUTBOUND",
      entityType: "INVOICE",
      operationType: "CREATE",
      localModel: "ManualRefundTask",
      localId: "task_kept",
      status,
      queueType: "KEPT_LATE_CAPTURE_INVOICE",
      requestPayload: {
        queueType: "KEPT_LATE_CAPTURE_INVOICE",
        bookingId: "booking_1",
        manualRefundTaskId: "task_kept",
        paymentIntentId: "pi_kept",
        capturedCents: 10000,
        capturedOn: "2026-05-01",
      },
      replayable: true,
      manuallyResolvedAt: null,
      createdAt: new Date("2026-05-02T00:00:00Z"),
      updatedAt: new Date("2026-05-02T00:00:00Z"),
    });
    const run = async (
      booking: ReturnType<typeof makeBooking>,
      status: string,
      operations: unknown[] = [],
      lateCaptureCardRefundsByHand?: Record<string, CardByHand>,
    ) => {
      const deps = createDependencies({
        bookings: [booking],
        operations,
        lateCaptureCardRefundsByHand,
        lateCaptureApprovalTasks: [
          {
            id: "task_kept",
            bookingId: booking.id,
            lateCaptureApprovalIntentId: "pi_kept",
            status,
            createdAt: RAISED_AT,
          },
        ],
      });
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        dependencies: deps,
        scope: { all: true },
      });
      return { bookingReport: report.passes[0].bookings[0], deps };
    };
    const keptFinding = (bookingReport: { findings: { code: string }[] }) =>
      bookingReport.findings.find(
        (finding) => finding.code === "KEPT_LATE_CAPTURE_WITHOUT_XERO_INVOICE",
      );
    const byHandOf = (bookingReport: { findings: { code: string }[] }, code: string) =>
      bookingReport.findings.find((finding) => finding.code === code);

    it("queues the kept invoice automatically, for the gross capture, anchored on the task, dated from its raise", async () => {
      const { bookingReport } = await run(keptBooking(), "DISMISSED");

      expect(keptFinding(bookingReport)).toMatchObject({
        safeToAutoApply: true,
        details: expect.objectContaining({
          manualRefundTaskId: "task_kept",
          paymentIntentId: "pi_kept",
          capturedCents: 10000,
        }),
      });
      expect(
        bookingReport.actions.find((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_INVOICE"),
      ).toMatchObject({
        safeToAutoApply: true,
        payload: {
          manualRefundTaskId: "task_kept",
          bookingId: "booking_1",
          paymentIntentId: "pi_kept",
          capturedCents: 10000,
          capturedAt: RAISED_AT.toISOString(),
        },
      });
    });

    it("records the gross even when the capture was refunded in the dashboard since (its refund is its own note)", async () => {
      const refunded = keptBooking(
        { refundedAmountCents: 10000, status: "REFUNDED" },
        { refundedAmountCents: 10000, status: "REFUNDED" },
      );
      expect(keptFinding((await run(refunded, "DISMISSED")).bookingReport)).toMatchObject({
        details: expect.objectContaining({ capturedCents: 10000 }),
      });
    });

    it("covers a kept change payment on a booking Xero never invoiced (review F3), not one on an invoiced booking", async () => {
      const change = keptBooking({}, { kind: "ADDITIONAL", amountCents: 2500 });
      expect(keptFinding((await run(change, "DISMISSED")).bookingReport)).toMatchObject({
        details: expect.objectContaining({ captureKind: "ADDITIONAL", capturedCents: 2500 }),
      });
      const invoiced = keptBooking(
        { xeroInvoiceId: "inv_primary" },
        { kind: "ADDITIONAL", amountCents: 2500 },
      );
      // #4324: that one is decided by its change's evidence (below).
      expect(keptFinding((await run(invoiced, "DISMISSED")).bookingReport)).toBeUndefined();
    });

    it("reports nothing while the treasurer decides, after an approved refund, or once queued", async () => {
      for (const status of ["OPEN", "COMPLETED"]) {
        expect(keptFinding((await run(keptBooking(), status)).bookingReport)).toBeUndefined();
      }
      for (const status of ["PENDING", "RUNNING", "SUCCEEDED"]) {
        const { bookingReport } = await run(keptBooking(), "DISMISSED", [keptOperation(status)]);
        expect(keptFinding(bookingReport)).toBeUndefined();
      }
    });

    /**
     * #4324 (owner decision 25 Oct 2026, Q3 "apply automatically";
     * `INV-PAY-144`): a kept CHANGE capture on an invoiced booking, which the
     * keep before #4324 left unrecorded. The dry run lists it with the
     * document that will record it; `--apply` runs the keep's own decision.
     */
    describe("#4324: a kept change capture on an invoiced booking", () => {
      const changeBooking = (capture: Record<string, unknown> = {}) =>
        keptBooking({ xeroInvoiceId: "inv_primary", source: "STRIPE" }, { kind: "ADDITIONAL", amountCents: 8000, bookingModificationId: "mod_change", ...capture });
      const runChange = async (
        booking: ReturnType<typeof makeBooking>,
        options: {
          operations?: unknown[];
          links?: unknown[];
          marked?: boolean;
          apply?: boolean;
          /** The #4253 sweep's $30 credit-release ask before the capture: carried into it (its share), or not (held). */
          sweep?: "share" | "held";
          /** #4381: the approval was COMPLETED and its card refund closed paid another way, the note waiting for the receipt - or (`none`) the close planned no Xero record. */
          closedPaidAnotherWay?: true | "none";
          /** #4381: the close's note was already asked for. */
          noteAsked?: true;
        } = {},
      ) => {
        const deps = createDependencies({
          ...(options.noteAsked ? { paidAnotherWayNoteAsked: true } : {}),
          bookings: [booking],
          operations: options.operations ?? [],
          links: options.links ?? [],
          modificationsById: {
            mod_change: { newData: options.marked === false ? {} : { primaryInvoiceSettlement: { settledAgainstPrimaryInvoice: true } } },
          },
          lateCaptureApprovalTasks: [
            {
              id: "task_kept",
              bookingId: booking.id,
              lateCaptureApprovalIntentId: "pi_kept",
              status: options.closedPaidAnotherWay ? "COMPLETED" : "DISMISSED",
              createdAt: RAISED_AT,
            },
          ],
          ...(options.closedPaidAnotherWay
            ? {
                lateCaptureApprovalRefunds: [{ id: "op_dead", idempotencyKey: buildLateCaptureApprovalRefundRecoveryIdempotencyKey("pi_kept") }],
                paidAnotherWayCloses: [
                  {
                    kind: "CANCELLED_BOOKING_HAND_BACK",
                    occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("op_dead", {
                      xeroRefundNote: options.closedPaidAnotherWay === "none" ? "none" : "after-receipt",
                    }),
                  },
                ],
              }
            : {}),
        });
        // Exercise the loader's separate invoice and receipt reads against one store.
        const operations = options.operations ?? [];
        const operationQueries = deps.prisma.xeroSyncOperation as unknown as { findMany: ReturnType<typeof vi.fn> };
        operationQueries.findMany.mockImplementation(async ({ where }: any = {}) =>
          operations.filter((row) => matchesWhere(row as object, where)),
        );
        if (options.sweep) {
          const transactions = deps.prisma.paymentTransaction as unknown as Record<string, ReturnType<typeof vi.fn>>;
          const ledger = [
            { id: "ask_credit_release", source: "STRIPE", status: "PENDING", reason: CREDIT_RELEASE_ASK_REASON, amountCents: 3000, carriedAskCents: 0, withdrawnAt: null, stripePaymentIntentId: null },
            { id: "txn_primary", source: "STRIPE", status: "SUCCEEDED", reason: null, amountCents: 8000, carriedAskCents: options.sweep === "share" ? 3000 : 0, withdrawnAt: null, stripePaymentIntentId: "pi_kept" },
          ];
          transactions.findUnique.mockImplementation(async ({ where }: any) =>
            where?.stripePaymentIntentId === "pi_kept"
              ? { kind: "ADDITIONAL", paymentId: "payment_1", amountCents: 8000, carriedAskCents: 0, bookingModificationId: "mod_change", reason: null, payment: { booking: { status: "CANCELLED" } } }
              : null,
          );
          transactions.findMany.mockImplementation(async ({ where }: any) =>
            where?.paymentId === "payment_1" && where?.kind === "ADDITIONAL" ? ledger : [],
          );
        }
        const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: options.apply ?? false, dependencies: deps, scope: { all: true } });
        return { bookingReport: report.passes[0].bookings[0], deps };
      };
      const changeFinding = (bookingReport: { findings: { code: string }[] }) =>
        bookingReport.findings.find((finding) => finding.code === "KEPT_LATE_CAPTURE_NOT_RECORDED_IN_XERO") as
          | { severity: string; safeToAutoApply: boolean; details: Record<string, unknown> }
          | undefined;
      const changeOperation = (status: string, lastErrorCode: string | null, paymentIntentId: string) => ({
        id: `op_change_${status}`,
        direction: "OUTBOUND",
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_change",
        status,
        lastErrorCode,
        queueType: "SUPPLEMENTARY_INVOICE",
        requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", bookingId: "booking_1", bookingModificationId: "mod_change", paymentIntentId },
        replayable: true,
        manuallyResolvedAt: null,
        createdAt: new Date("2026-05-02T00:00:00Z"),
        updatedAt: new Date("2026-05-02T00:00:00Z"),
      });

      it("MUTATION: the dry run lists it, to be recorded as a payment on the invoice that bills its change; --apply records it", async () => {
        const { bookingReport, deps } = await runChange(changeBooking());
        expect(changeFinding(bookingReport)).toMatchObject({
          severity: "critical",
          safeToAutoApply: true,
          details: expect.objectContaining({
            manualRefundTaskId: "task_kept",
            paymentIntentId: "pi_kept",
            bookingModificationId: "mod_change",
            capturedCents: 8000,
            recordedBy: "ADDITIONAL_CAPTURE_RECEIPT",
          }),
        });
        expect(bookingReport.actions.find((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_RECORD")).toMatchObject({
          key: "queue:kept-late-capture-record:task_kept",
          safeToAutoApply: true,
          payload: { manualRefundTaskId: "task_kept", bookingId: "booking_1", paymentIntentId: "pi_kept" },
        });
        expect(keptFinding(bookingReport)).toBeUndefined();
        expect(deps.planKeptLateCaptureXeroRecord).not.toHaveBeenCalled();

        const applied = await runChange(changeBooking(), { apply: true });
        expect(applied.deps.planKeptLateCaptureXeroRecord).toHaveBeenCalledWith(
          expect.objectContaining({ manualRefundTaskId: "task_kept", bookingId: "booking_1", paymentIntentId: "pi_kept" }),
        );
        expect(applied.bookingReport.actions.find((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_RECORD")).toMatchObject({
          status: "queued",
        });
      });

      it("an issued unpaid invoice naming a kept capture still lists and applies its missing receipt", async () => {
        const operation = changeOperation("SUCCEEDED", null, "pi_kept");
        const unpaid = { ...operation, requestPayload: { ...operation.requestPayload, recordPayment: false } };
        const dry = await runChange(changeBooking(), { operations: [unpaid] });
        expect(changeFinding(dry.bookingReport)).toMatchObject({
          safeToAutoApply: true, details: expect.objectContaining({ recordedBy: "ADDITIONAL_CAPTURE_RECEIPT" }),
        });
        const applied = await runChange(changeBooking(), { operations: [unpaid], apply: true });
        expect(applied.deps.planKeptLateCaptureXeroRecord).toHaveBeenCalledWith(
          expect.objectContaining({ manualRefundTaskId: "task_kept", paymentIntentId: "pi_kept" }),
        );
      });

      describe("MUTATION Codex re-review: a MARKED edit that raced the primary, its gap invoice voided in Xero", () => {
        const voidedGap = {
          anchorIds: ["mod_change"],
          operation: { id: "op_gap", status: "SUCCEEDED", requestPayload: {}, responsePayload: null, manuallyResolvedAt: null },
          link: { id: "link_gap", xeroObjectId: "inv_gap", active: false },
        };
        const answerGap = (racingIds: string[]) => {
          vi.mocked(gapAnchors.readPrimaryInvoiceFeeAtLink).mockResolvedValue({ atLink: {}, operationId: "op_primary" } as never);
          vi.mocked(gapAnchors.readPrimaryInvoiceGapBilling).mockResolvedValue({ racingKnown: true, racingIds, anchorIds: voidedGap.anchorIds, gap: voidedGap } as never);
        };
        afterEach(async () => {
          const actual = await vi.importActual<typeof gapAnchors>("@/lib/xero-primary-invoice-gap-anchors");
          vi.mocked(gapAnchors.readPrimaryInvoiceFeeAtLink).mockImplementation(actual.readPrimaryInvoiceFeeAtLink);
          vi.mocked(gapAnchors.readPrimaryInvoiceGapBilling).mockImplementation(actual.readPrimaryInvoiceGapBilling);
        });

        it("the dry run lists the kept-capture invoice for the whole $80, never the refused receipt; --apply runs the keep's decision", async () => {
          answerGap(["mod_change"]);
          const { bookingReport } = await runChange(changeBooking());
          expect(changeFinding(bookingReport)).toMatchObject({
            safeToAutoApply: true,
            details: expect.objectContaining({ recordedBy: "KEPT_LATE_CAPTURE_INVOICE", capturedCents: 8000, recordsCents: 8000 }),
          });
          const applied = await runChange(changeBooking(), { apply: true });
          expect(applied.deps.planKeptLateCaptureXeroRecord).toHaveBeenCalledWith(
            expect.objectContaining({ manualRefundTaskId: "task_kept", bookingId: "booking_1", paymentIntentId: "pi_kept" }),
          );
        });

        it("control: the same marked edit in the primary's snapshot (the primary billed it) still lists its receipt", async () => {
          answerGap([]);
          const { bookingReport } = await runChange(changeBooking());
          expect(changeFinding(bookingReport)).toMatchObject({
            details: expect.objectContaining({ recordedBy: "ADDITIONAL_CAPTURE_RECEIPT" }),
          });
        });
      });

      it("lists the kept-capture invoice where the change's own invoice was withdrawn, so nothing bills it", async () => {
        const { bookingReport } = await runChange(changeBooking(), {
          marked: false,
          operations: [changeOperation("CANCELLED", "WITHDRAWN_BY_OFFICER", "pi_superseded")],
        });
        expect(changeFinding(bookingReport)).toMatchObject({
          safeToAutoApply: true,
          details: expect.objectContaining({ recordedBy: "KEPT_LATE_CAPTURE_INVOICE" }),
        });
      });

      it("MUTATION: names one no change can be read from for an officer, and never applies it", async () => {
        const { bookingReport } = await runChange(changeBooking({ bookingModificationId: null }));
        expect(changeFinding(bookingReport)).toMatchObject({
          severity: "manual_review",
          safeToAutoApply: false,
          summary: expect.stringContaining("names no booking change"),
        });
        expect(bookingReport.actions.some((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_RECORD")).toBe(false);
      });

      it("review D-F1: never asks the officer to mark it done - it says the finding comes back after the payment is recorded by hand", async () => {
        const { bookingReport } = await runChange(changeBooking({ bookingModificationId: null }));
        const summary = String((changeFinding(bookingReport) as unknown as { summary: string }).summary);
        expect(summary).not.toMatch(/mark it done\.?$|then mark it done/);
        expect(summary).toContain("raised again on every run after you record it");
      });

      describe("review M-F1: a capture another writer records (the #4253 credit-release sweep) is never reported as unrecorded", () => {
        const call = (found: KeptChangeCaptureRepairEvidence) => {
          const findings: Array<{ code: string; severity: string }> = [];
          addKeptChangeCaptureFinding({
            findings: findings as never,
            actionMap: new Map(),
            booking: { id: "booking_1" },
            payment: { id: "payment_1", source: "STRIPE", xeroInvoiceId: "inv_primary" },
            transaction: { stripePaymentIntentId: "pi_kept", status: "SUCCEEDED", amountCents: 8000 },
            kept: { taskId: "task_kept" },
            found,
          });
          return findings;
        };
        const unknown = (recordedElsewhere: boolean): KeptChangeCaptureRepairEvidence => ({
          changeId: null,
          route: "change-unknown",
          liveKeptInvoice: false,
          receiptOperations: [],
          receiptLinked: false,
          receiptLinks: [],
          receiptStoodDown: false,
          recordedElsewhere,
          creditReleaseSweep: false,
          alreadyRecordedCents: 0,
          primaryInvoiceIdSynced: true,
        });

        it("MUTATION: no change can be read from it, but the sweep records it: no finding", () => {
          expect(call(unknown(true))).toEqual([]);
        });

        it("control: no change can be read from it and nothing records it: named for an officer", () => {
          expect(call(unknown(false))).toEqual([
            expect.objectContaining({ code: "KEPT_LATE_CAPTURE_NOT_RECORDED_IN_XERO", severity: "manual_review" }),
          ]);
        });
      });

      it("MUTATION review D-F3: a booking invoiced only by its link, its payment's invoice id empty, is named for an officer - never applied unlisted", async () => {
        const primaryInvoiceLink = {
          id: "link_primary_invoice",
          localModel: "Payment",
          localId: "payment_1",
          xeroObjectType: "INVOICE",
          xeroObjectId: "inv_primary",
          xeroObjectNumber: "INV-001",
          xeroObjectUrl: null,
          role: "PRIMARY_INVOICE",
          active: true,
          metadata: null,
          createdAt: new Date("2026-05-01T00:00:00Z"),
          updatedAt: new Date("2026-05-01T00:00:00Z"),
        };
        const unsynced = keptBooking({ xeroInvoiceId: null, source: "STRIPE" }, { kind: "ADDITIONAL", amountCents: 8000, bookingModificationId: "mod_change" });
        const { bookingReport } = await runChange(unsynced, { links: [primaryInvoiceLink] });
        expect(changeFinding(bookingReport)).toMatchObject({
          severity: "manual_review",
          safeToAutoApply: false,
          summary: expect.stringContaining("SYNC_PAYMENT_PRIMARY_INVOICE_FIELD"),
        });
        // Review DF3 (round 3): it says it cannot tell yet, never that the payment is unrecorded.
        expect(String((changeFinding(bookingReport) as unknown as { summary: string }).summary)).toContain(
          "cannot tell yet whether Xero records it until the booking's primary invoice id is synced",
        );
        expect(String((changeFinding(bookingReport) as unknown as { summary: string }).summary)).not.toContain("is not recorded in Xero");
        expect(bookingReport.actions.some((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_RECORD")).toBe(false);

        // MUTATION review DF3: what can be read without the id records it - no finding.
        const held = await runChange(unsynced, { links: [primaryInvoiceLink], sweep: "held" });
        expect(changeFinding(held.bookingReport)).toBeUndefined();
        // (A kept-capture invoice naming it is the keep's test: this fake store reads every row as the task's own.)
        const receiptLink = { ...primaryInvoiceLink, id: "link_receipt", localModel: "PaymentTransaction", localId: "txn_primary", xeroObjectType: "PAYMENT", role: "ADDITIONAL_CAPTURE_PAYMENT" };
        const receipted = await runChange(unsynced, { links: [primaryInvoiceLink, receiptLink] });
        expect(changeFinding(receipted.bookingReport)).toBeUndefined();

        // #4381 MUTATION: the same for a capture whose approved refund was closed paid another way, on a change nothing bills - never passed over unlisted.
        const closed = await runChange(unsynced, {
          links: [primaryInvoiceLink],
          closedPaidAnotherWay: true,
          marked: false,
          operations: [changeOperation("CANCELLED", "WITHDRAWN_BY_OFFICER", "pi_superseded")],
        });
        expect(changeFinding(closed.bookingReport)).toMatchObject({
          severity: "manual_review",
          summary: expect.stringMatching(/^A late card payment whose approved refund was paid another way for a booking change.*SYNC_PAYMENT_PRIMARY_INVOICE_FIELD/),
        });
        expect(closed.bookingReport.actions.some((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_RECORD" || a.type === "QUEUE_KEPT_LATE_CAPTURE_INVOICE")).toBe(false);
      });

      /**
       * #4381 (owner, 25 Oct 2026 on #4324; `INV-PAY-144`): the same capture,
       * its approved refund closed as paid another way, the close's note waiting
       * for the receipt. The tool splits it as the close does - never a
       * kept-capture invoice beside the invoice that bills the change.
       */
      describe("#4381: the same capture, its approved refund closed paid another way", () => {
        const closeFinding = (bookingReport: { findings: { code: string }[] }) =>
          bookingReport.findings.find((finding) => finding.code === "PAID_ANOTHER_WAY_LATE_CAPTURE_WITHOUT_XERO_RECEIPT");
        // #4381 (owner, 28 Nov 2026): a close with no note raised and none queued.
        const noNoteFinding = (bookingReport: { findings: { code: string }[] }) =>
          bookingReport.findings.find((finding) => finding.code === "PAID_ANOTHER_WAY_REFUND_NOTE_RECORD_BY_HAND") as
            | { severity: string; safeToAutoApply: boolean; summary: string; details: Record<string, unknown> }
            | undefined;
        // #4381: a close whose capture the credit-release sweep holds waits for its note.
        const sweepWaitFinding = (bookingReport: { findings: { code: string }[] }) =>
          bookingReport.findings.find((finding) => finding.code === "PAID_ANOTHER_WAY_REFUND_NOTE_AWAITS_CREDIT_RELEASE") as
            | { severity: string; safeToAutoApply: boolean; summary: string; actions: unknown[]; details: Record<string, unknown> }
            | undefined;

        it("MUTATION: the primary invoice bills the change - its receipt, by the close's own split on --apply, and no kept-capture invoice", async () => {
          const { bookingReport } = await runChange(changeBooking(), { closedPaidAnotherWay: true });
          expect(changeFinding(bookingReport)).toMatchObject({
            severity: "critical",
            safeToAutoApply: true,
            details: expect.objectContaining({ manualRefundTaskId: "task_kept", capturedCents: 8000, recordedBy: "ADDITIONAL_CAPTURE_RECEIPT" }),
          });
          expect(String((changeFinding(bookingReport) as unknown as { summary: string }).summary)).toMatch(/^A treasurer paid back, another way, a late card payment/);
          expect(bookingReport.actions.find((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_RECORD")).toMatchObject({
            payload: { manualRefundTaskId: "task_kept", bookingId: "booking_1", paymentIntentId: "pi_kept", paidAnotherWayClose: true },
          });
          expect(bookingReport.actions.find((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_INVOICE")).toBeUndefined();
          expect(closeFinding(bookingReport)).toBeUndefined();

          const applied = await runChange(changeBooking(), { closedPaidAnotherWay: true, apply: true });
          expect(applied.deps.queueMissingPaidAnotherWayReceipt).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ manualRefundTaskId: "task_kept", paymentIntentId: "pi_kept" }),
          );
          expect(applied.deps.planKeptLateCaptureXeroRecord).not.toHaveBeenCalled();
          expect(applied.bookingReport.actions.find((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_RECORD")).toMatchObject({ status: "queued" });
        });

        // The close of a capture no change can be read from plans no Xero record (owner Q1), so it stores `none`.
        it("MUTATION no change can be read from it: named for an officer in the close's words, nothing queued", async () => {
          const { bookingReport } = await runChange(changeBooking({ bookingModificationId: null }), { closedPaidAnotherWay: "none" });
          expect(changeFinding(bookingReport)).toMatchObject({ severity: "manual_review", safeToAutoApply: false });
          expect(String((changeFinding(bookingReport) as unknown as { summary: string }).summary)).toMatch(
            /^A late card payment whose approved refund was paid another way on this cancelled booking names no booking change/,
          );
          expect(bookingReport.actions.some((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_INVOICE" || a.type === "QUEUE_KEPT_LATE_CAPTURE_RECORD")).toBe(false);
        });

        it("MUTATION #4381 (owner, 28 Nov 2026): a close that planned no Xero record for a change that can be read queues no receipt, and is named for an officer to record by hand", async () => {
          const { bookingReport } = await runChange(changeBooking(), { closedPaidAnotherWay: "none" });
          expect(changeFinding(bookingReport)).toBeUndefined();
          expect(closeFinding(bookingReport)).toBeUndefined();
          expect(bookingReport.actions.some((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_INVOICE" || a.type === "QUEUE_KEPT_LATE_CAPTURE_RECORD")).toBe(false);
          expect(noNoteFinding(bookingReport)).toMatchObject({
            severity: "warning",
            safeToAutoApply: false,
            details: expect.objectContaining({ noRefundNote: "none", recordByHandCents: 6000 }),
          });
          expect(noNoteFinding(bookingReport)?.summary).toMatch(/Record the \$60\.00 paid back as a refund by hand in Xero/);
        });

        it("MUTATION nothing bills the change: the kept-capture invoice net of what the sweep records, by the close's own split on --apply", async () => {
          const { bookingReport } = await runChange(changeBooking(), {
            closedPaidAnotherWay: true,
            marked: false,
            operations: [changeOperation("CANCELLED", "WITHDRAWN_BY_OFFICER", "pi_superseded")],
            sweep: "share",
          });
          expect(changeFinding(bookingReport)).toMatchObject({
            severity: "critical",
            safeToAutoApply: true,
            details: expect.objectContaining({ recordedBy: "KEPT_LATE_CAPTURE_INVOICE", capturedCents: 8000, alreadyRecordedCents: 3000, recordsCents: 5000 }),
          });
          // Sized under the task row and the anchor by the apply, never from this pass's snapshot.
          const action = bookingReport.actions.find((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_RECORD");
          expect(action).toMatchObject({ payload: { manualRefundTaskId: "task_kept", bookingId: "booking_1", paymentIntentId: "pi_kept", paidAnotherWayClose: true } });
          expect(action?.description).toContain("records a card payment whose refund was paid another way for a booking change nothing in Xero bills. The close's own decision");
          expect(bookingReport.actions.find((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_INVOICE")).toBeUndefined();
          expect(closeFinding(bookingReport)).toBeUndefined();
        });

        it("MUTATION the sweep holds all of it: nothing queued, and (#4381, owner 28 Nov 2026) the close is named as waiting for its note, never to record by hand", async () => {
          const { bookingReport } = await runChange(changeBooking(), {
            closedPaidAnotherWay: true,
            marked: false,
            operations: [changeOperation("CANCELLED", "WITHDRAWN_BY_OFFICER", "pi_superseded")],
            sweep: "held",
          });
          expect(changeFinding(bookingReport)).toBeUndefined();
          expect(closeFinding(bookingReport)).toBeUndefined();
          expect(bookingReport.actions.some((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_INVOICE" || a.type === "QUEUE_KEPT_LATE_CAPTURE_RECORD")).toBe(false);
          // The close keeps its waiting key, so a refund recorded by hand would be credited twice.
          expect(noNoteFinding(bookingReport)).toBeUndefined();
          expect(sweepWaitFinding(bookingReport)).toMatchObject({
            severity: "info",
            safeToAutoApply: false,
            actions: [],
            details: expect.objectContaining({ noRefundNote: "credit-release-sweep", closeAmountCents: 6000 }),
          });
          expect(sweepWaitFinding(bookingReport)?.summary).toMatch(/One for the \$60\.00 paid back is queued automatically once that payment is recorded\. Do not record it by hand in Xero/);
          expect(sweepWaitFinding(bookingReport)?.summary).not.toMatch(/Record .* as a refund by hand/);

          // Once its note was asked for, nothing is named.
          const asked = await runChange(changeBooking(), {
            closedPaidAnotherWay: true,
            marked: false,
            operations: [changeOperation("CANCELLED", "WITHDRAWN_BY_OFFICER", "pi_superseded")],
            sweep: "held",
            noteAsked: true,
          });
          expect(noNoteFinding(asked.bookingReport)).toBeUndefined();
          expect(sweepWaitFinding(asked.bookingReport)).toBeUndefined();
        });

        it("the change's own invoice names the capture and was never sent: the kept-capture invoice for the gross capture, as before", async () => {
          const { bookingReport } = await runChange(changeBooking(), {
            closedPaidAnotherWay: true,
            operations: [changeOperation("WAITING_PAYMENT", null, "pi_kept")],
          });
          expect(closeFinding(bookingReport)).toMatchObject({ severity: "critical", safeToAutoApply: true });
          expect(bookingReport.actions.find((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_INVOICE")).toMatchObject({
            payload: expect.objectContaining({ manualRefundTaskId: "task_kept", capturedCents: 8000 }),
          });
          expect(changeFinding(bookingReport)).toBeUndefined();
        });
      });

      describe("review MF2 (round 3): the dry run lists the figure --apply records", () => {
        it("MUTATION kept-invoice route: the kept invoice is sized net of the sweep's share", async () => {
          const { bookingReport } = await runChange(changeBooking(), {
            marked: false,
            operations: [changeOperation("CANCELLED", "WITHDRAWN_BY_OFFICER", "pi_superseded")],
            sweep: "share",
          });
          expect(changeFinding(bookingReport)).toMatchObject({
            details: expect.objectContaining({ recordedBy: "KEPT_LATE_CAPTURE_INVOICE", capturedCents: 8000, alreadyRecordedCents: 3000, recordsCents: 5000 }),
          });
        });

        it("MUTATION receipt route: the gross capture, what is already recorded, and the AmountDue cap", async () => {
          const { bookingReport } = await runChange(changeBooking(), { sweep: "share" });
          expect(changeFinding(bookingReport)).toMatchObject({
            details: expect.objectContaining({
              recordedBy: "ADDITIONAL_CAPTURE_RECEIPT",
              capturedCents: 8000,
              alreadyRecordedCents: 3000,
              recordsCents: 5000,
              recordsNote: expect.stringContaining("what Xero shows due"),
            }),
          });
        });
      });

      describe("item 11 (`INV-PAY-144`): a change whose kept capture its kept-capture invoice records gets no supplementary invoice", () => {
        const pricedChange = () =>
          makeBooking({
            ...changeBooking(),
            modifications: [
              {
                id: "mod_change",
                bookingId: "booking_1",
                modificationType: "GUEST_ADD",
                priceDiffCents: 8000,
                changeFeeCents: 0,
                createdAt: new Date("2026-05-02T00:00:00Z"),
              },
            ],
          });
        const withdrawnAsk = () => changeOperation("CANCELLED", "WITHDRAWN_BY_OFFICER", "pi_superseded");

        // The fake store answers every row to every read, so a primary create in it would read as a change invoice naming the capture.
        it("MUTATION: the dry run lists the kept-capture invoice and no supplementary invoice for the same $80", async () => {
          const { bookingReport } = await runChange(pricedChange(), {
            marked: false,
            operations: [withdrawnAsk()],
          });
          expect(changeFinding(bookingReport)).toMatchObject({ details: expect.objectContaining({ recordedBy: "KEPT_LATE_CAPTURE_INVOICE" }) });
          expect(bookingReport.actions.some((a) => a.type === "QUEUE_SUPPLEMENTARY_INVOICE")).toBe(false);
          expect(bookingReport.findings.some((finding) => finding.code === "MISSING_SUPPLEMENTARY_INVOICE")).toBe(false);
        });

        it("MUTATION: nor once the kept-capture invoice was queued", async () => {
          const keptRow = { ...keptOperation("PENDING"), requestPayload: { ...keptOperation("PENDING").requestPayload, capturedCents: 8000 } };
          const { bookingReport } = await runChange(pricedChange(), { marked: false, operations: [withdrawnAsk(), keptRow] });
          expect(bookingReport.findings.some((finding) => finding.code === "MISSING_SUPPLEMENTARY_INVOICE")).toBe(false);
        });

        it("MUTATION review I11 (round 3): routed to the kept invoice but held by the sweep, so no kept invoice is raised - the change's own missing invoice is still reported", async () => {
          const { bookingReport } = await runChange(pricedChange(), { marked: false, operations: [withdrawnAsk()], sweep: "held" });
          expect(bookingReport.actions.some((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_RECORD")).toBe(false);
          expect(bookingReport.findings.some((finding) => finding.code === "MISSING_SUPPLEMENTARY_INVOICE")).toBe(true);
        });

        it("review I11: one predicate - a kept invoice bills the change only where it is asked for, or this pass raises it", () => {
          const found = (over: Partial<KeptChangeCaptureRepairEvidence> = {}): KeptChangeCaptureRepairEvidence => ({
            changeId: "mod_change",
            route: "kept-invoice",
            liveKeptInvoice: false,
            receiptOperations: [],
            receiptLinked: false,
            receiptLinks: [],
            receiptStoodDown: false,
            recordedElsewhere: false,
            creditReleaseSweep: false,
            alreadyRecordedCents: 0,
            primaryInvoiceIdSynced: true,
            ...over,
          });
          const context = (entry: KeptChangeCaptureRepairEvidence | null, operations: unknown[] = [], status = "DISMISSED") => ({
            booking: pricedChange() as never,
            lateCaptureTasks: new Map([["pi_kept", { taskId: "task_kept", status, operations: operations as never }]]),
            keptChangeCaptures: new Map<string, KeptChangeCaptureRepairEvidence>(entry ? [["pi_kept", entry]] : []),
          });
          const captures = [{ stripePaymentIntentId: "pi_kept", status: "SUCCEEDED" as const, amountCents: 8000 }];
          expect(keptInvoiceBillsChange(context(found()), "mod_change", captures)).toBe(true);
          expect(keptInvoiceBillsChange(context(found({ recordedElsewhere: true })), "mod_change", captures)).toBe(false);
          expect(keptInvoiceBillsChange(context(found({ alreadyRecordedCents: 8000 })), "mod_change", captures)).toBe(false);
          expect(keptInvoiceBillsChange(context(found({ primaryInvoiceIdSynced: false })), "mod_change", captures)).toBe(false);
          expect(keptInvoiceBillsChange(context(found({ route: "receipt" })), "mod_change", captures)).toBe(false);
          expect(keptInvoiceBillsChange(context(found({ recordedElsewhere: true }), [keptOperation("PENDING")]), "mod_change", captures)).toBe(true);
          expect(keptInvoiceBillsChange(context(found()), "mod_other", captures)).toBe(false);
          // Review F1: one asked for on a task in ANY status - the enqueue's own reading (`keptInvoiceBillsChangeCapture`).
          expect(keptInvoiceBillsChange(context(null, [keptOperation("SUCCEEDED")], "COMPLETED"), "mod_change", captures)).toBe(true);
          expect(keptInvoiceBillsChange(context(null, [keptOperation("CANCELLED")], "COMPLETED"), "mod_change", captures)).toBe(false);
          expect(keptInvoiceBillsChange(context(null, [keptOperation("SUCCEEDED")], "COMPLETED"), "mod_other", captures)).toBe(false);
        });

        it("MUTATION review F1 (`INV-SSOT`): a paid-another-way close queued the kept invoice on a COMPLETED task - the dry run lists no supplementary invoice the enqueue would refuse", async () => {
          const keptRow = { ...keptOperation("SUCCEEDED"), requestPayload: { ...keptOperation("SUCCEEDED").requestPayload, capturedCents: 8000 } };
          const deps = createDependencies({
            bookings: [pricedChange()],
            operations: [withdrawnAsk(), keptRow],
            modificationsById: { mod_change: { newData: {} } },
            lateCaptureApprovalTasks: [
              { id: "task_kept", bookingId: "booking_1", lateCaptureApprovalIntentId: "pi_kept", status: "COMPLETED", createdAt: RAISED_AT },
            ],
          });
          const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });
          const bookingReport = report.passes[0].bookings[0];
          expect(bookingReport.actions.some((a) => a.type === "QUEUE_SUPPLEMENTARY_INVOICE")).toBe(false);
          expect(bookingReport.findings.some((finding) => finding.code === "MISSING_SUPPLEMENTARY_INVOICE")).toBe(false);
        });

        it("control: the same change with its capture not kept still gets its supplementary invoice", async () => {
          const deps = createDependencies({
            bookings: [pricedChange()],
            operations: [withdrawnAsk()],
            modificationsById: { mod_change: { newData: {} } },
            lateCaptureApprovalTasks: [
              { id: "task_kept", bookingId: "booking_1", lateCaptureApprovalIntentId: "pi_kept", status: "OPEN", createdAt: RAISED_AT },
            ],
          });
          const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });
          // The fake store answers every row to every read, so with no primary
          // create in it the ordinary arm asks an officer about timing instead.
          expect(report.passes[0].bookings[0].findings.some((finding) => finding.code === "MISSING_SUPPLEMENTARY_INVOICE")).toBe(true);
        });
      });

      it("names one on a booking paid by internet banking for an officer: no card payment is recorded against its invoice", async () => {
        const { bookingReport } = await runChange(
          keptBooking({ xeroInvoiceId: "inv_primary", source: "INTERNET_BANKING" }, { kind: "ADDITIONAL", amountCents: 8000, bookingModificationId: "mod_change" }),
        );
        expect(changeFinding(bookingReport)).toMatchObject({
          severity: "manual_review",
          safeToAutoApply: false,
          summary: expect.stringContaining("internet banking"),
        });
      });

      it("reports nothing where a change invoice answers it, or its receipt is queued or linked", async () => {
        const waiting = await runChange(changeBooking(), { operations: [changeOperation("WAITING_PAYMENT", null, "pi_kept")] });
        expect(changeFinding(waiting.bookingReport)).toBeUndefined();
        const receiptRow = {
          id: "op_receipt",
          direction: "OUTBOUND",
          entityType: "PAYMENT",
          operationType: "CREATE",
          localModel: "PaymentTransaction",
          localId: "txn_primary",
          status: "PENDING",
          queueType: "ADDITIONAL_CAPTURE_RECEIPT",
          requestPayload: { queueType: "ADDITIONAL_CAPTURE_RECEIPT", paymentIntentId: "pi_kept" },
          replayable: true,
          manuallyResolvedAt: null,
          createdAt: new Date("2026-05-02T00:00:00Z"),
          updatedAt: new Date("2026-05-02T00:00:00Z"),
        };
        const queued = await runChange(changeBooking(), { operations: [receiptRow] });
        expect(changeFinding(queued.bookingReport)).toBeUndefined();
        expect(queued.bookingReport.actions.some((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_RECORD")).toBe(false);
      });
    });

    it("asks again once a row was withdrawn (CANCELLED), and offers a failed one for retry instead", async () => {
      const withdrawn = await run(keptBooking(), "DISMISSED", [keptOperation("CANCELLED")]);
      expect(keptFinding(withdrawn.bookingReport)).toBeDefined();

      const failed = await run(keptBooking(), "DISMISSED", [keptOperation("FAILED")]);
      expect(keptFinding(failed.bookingReport)).toBeUndefined();
      expect(
        failed.bookingReport.actions.find((a) => a.type === "REQUEUE_XERO_OPERATION"),
      ).toBeDefined();
    });

    // #3635 composition (`INV-INT-025`): an officer recorded the kept payment by
    // hand in Xero and resolved the failed row. Done: never re-run, never queued
    // again, and still reported at info level.
    it("gives the info finding for a kept invoice resolved in Xero, and neither retries nor re-queues it", async () => {
      for (const status of ["FAILED", "PARTIAL"]) {
        const resolved = {
          ...keptOperation(status),
          manuallyResolvedAt: new Date("2026-05-03T00:00:00Z"),
          manuallyResolvedReason: "Invoice raised by hand in Xero",
        };
        const { bookingReport } = await run(keptBooking(), "DISMISSED", [resolved]);
        expect(keptFinding(bookingReport)).toBeUndefined();
        expect(bookingReport.actions.find((a) => a.type === "REQUEUE_XERO_OPERATION")).toBeUndefined();
        expect(
          bookingReport.actions.find((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_INVOICE"),
        ).toBeUndefined();
        expect(
          bookingReport.findings.find((finding) => finding.code === "RESOLVED_IN_XERO_BY_OFFICER"),
        ).toMatchObject({
          severity: "info",
          safeToAutoApply: false,
          details: expect.objectContaining({ operationId: "op_kept_invoice", paymentIntentId: "pi_kept" }),
        });
      }
    });

    // #3635 round-3 N1: an invoice raised before a reopen and approval whose
    // Stripe payment never recorded is still offered its payment retry.
    it("offers the payment retry of a raised kept invoice even once the task was reopened and approved", async () => {
      const partial = { ...keptOperation("PARTIAL"), xeroObjectId: "inv_kept" };
      const { bookingReport } = await run(keptBooking(), "COMPLETED", [partial]);
      expect(bookingReport.actions.find((a) => a.type === "REQUEUE_XERO_OPERATION")).toBeDefined();
      expect(
        bookingReport.findings.find(
          (finding) =>
            finding.code === "BLOCKED_BY_XERO_OPERATION" &&
            (finding.details as { operationId?: string }).operationId === "op_kept_invoice",
        ),
      ).toBeDefined();
      // A FAILED one before its invoice was raised is not: the approval withdrew it.
      const failed = await run(keptBooking(), "COMPLETED", [keptOperation("FAILED")]);
      expect(failed.bookingReport.actions.find((a) => a.type === "REQUEUE_XERO_OPERATION")).toBeUndefined();
    });

    // #3635 round-3 R5: the app raises no refund note for a receipt an officer
    // recorded by hand, so once it is refunded an officer is told to record
    // that refund by hand too. Report-only.
    it("asks for the refund to be recorded by hand once a kept invoice resolved by hand is refunded", async () => {
      const resolved = {
        ...keptOperation("FAILED"),
        manuallyResolvedAt: new Date("2026-05-03T00:00:00Z"),
        manuallyResolvedReason: "Raised by hand in Xero",
      };
      const byHand = (report: { findings: { code: string }[] }) =>
        report.findings.find((finding) => finding.code === "KEPT_LATE_CAPTURE_REFUND_RECORD_BY_HAND");

      const refunded = keptBooking(
        { refundedAmountCents: 10000, status: "REFUNDED" },
        { refundedAmountCents: 10000, status: "REFUNDED" },
      );
      // Round 13 (#4039): sized by what no note in Xero answers, as the card-refund reader reads it.
      const { bookingReport } = await run(refunded, "COMPLETED", [resolved], { pi_kept: 7500 });
      expect(byHand(bookingReport)).toMatchObject({
        severity: "warning",
        safeToAutoApply: false,
        summary: expect.stringMatching(/record the \$75\.00 refunded by hand in Xero too/),
        details: expect.objectContaining({ paymentIntentId: "pi_kept", recordByHandCents: 7500, operationId: resolved.id }),
      });
      expect(bookingReport.actions).toEqual([]);

      expect(byHand((await run(keptBooking(), "DISMISSED", [resolved])).bookingReport)).toBeUndefined();

      // Round 14: a card note sent without a reply is named apart, to check
      // in Xero first, and never in the amount to record by hand.
      const sent = await run(refunded, "COMPLETED", [resolved], { pi_kept: { byHandCents: 2500, mayBeInXeroCents: 5000 } });
      expect(byHand(sent.bookingReport)).toMatchObject({
        summary: expect.stringMatching(
          /record the \$25\.00 refunded by hand in Xero too\. A refund credit note for \$50\.00 refunded to the card may be in Xero: the app sent one, or tried to, and cannot tell whether Xero holds one now\. Check Xero for that credit note first, and record that \$50\.00 by hand only if Xero does not hold it\. This finding is report-only/,
        ),
        details: expect.objectContaining({ recordByHandCents: 2500, cardNoteMayBeInXeroCents: 5000 }),
      });
    });

    // #3924 round 13 (#4039): a PARTIAL kept row resolved by hand whose
    // invoice link stays active is still the app's receipt for every
    // card-refund path, so its refunds get the app's card note - the
    // card-refund reader names nothing, and nothing says to record them by
    // hand, however much the capture row says was refunded.
    it("MUTATION: round 13: a resolved PARTIAL kept row whose link stays active is never told to record its refunds by hand", async () => {
      const resolvedPartial = {
        ...keptOperation("PARTIAL"),
        xeroObjectId: "inv_kept",
        manuallyResolvedAt: new Date("2026-05-03T00:00:00Z"),
      };
      const refunded = keptBooking(
        { refundedAmountCents: 10000, status: "REFUNDED" },
        { refundedAmountCents: 10000, status: "REFUNDED" },
      );
      const { bookingReport } = await run(refunded, "COMPLETED", [resolvedPartial], {});
      expect(byHandOf(bookingReport, "KEPT_LATE_CAPTURE_REFUND_RECORD_BY_HAND")).toBeUndefined();
      expect(byHandOf(bookingReport, "LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND")).toBeUndefined();
      expect(bookingReport.actions).toEqual([]);
    });

    // #3924 round 12: every record-by-hand finding says it keeps appearing.
    it("round 12: the kept invoice's record-by-hand finding says it keeps appearing, and no card finding repeats it", async () => {
      const resolvedSent = {
        ...keptOperation("PARTIAL"),
        xeroObjectId: "inv_kept",
        manuallyResolvedAt: new Date("2026-05-03T00:00:00Z"),
      };
      const refunded = keptBooking(
        { refundedAmountCents: 10000, status: "REFUNDED" },
        { refundedAmountCents: 10000, status: "REFUNDED" },
      );
      const { bookingReport } = await run(refunded, "COMPLETED", [resolvedSent], { pi_kept: 10000 });
      const kept = bookingReport.findings.find((finding) => finding.code === "KEPT_LATE_CAPTURE_REFUND_RECORD_BY_HAND");
      expect(kept?.summary).toMatch(/keeps appearing after the refund is recorded by hand, which is expected/);
      expect(bookingReport.findings.find((finding) => finding.code === "LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND")).toBeUndefined();
    });

    // #3924 round 12 (F1): an approved capture refunded to the card, whose
    // change invoice was linked in Xero and then marked resolved as its 409
    // said - every card-refund path reads it resolved by hand, so no card note
    // follows and the officer is told to record the card refund by hand.
    it("MUTATION: round 12: a card-only capture whose receipt is the app's invoice but resolved by hand is reported to record by hand", async () => {
      const refunded = keptBooking(
        { refundedAmountCents: 10000, status: "REFUNDED" },
        { refundedAmountCents: 10000, status: "REFUNDED" },
      );
      const { bookingReport, deps } = await run(refunded, "COMPLETED", [], { pi_kept: 10000 });
      const card = bookingReport.findings.find((finding) => finding.code === "LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND");
      expect(card).toMatchObject({
        severity: "warning",
        safeToAutoApply: false,
        details: { paymentId: "payment_1", paymentIntentId: "pi_kept", recordByHandCents: 10000 },
      });
      expect(card?.summary).toMatch(/record the \$100\.00 refunded to the card by hand in Xero\. This finding is report-only and keeps appearing/);
      expect(bookingReport.actions).toEqual([]);
      expect(deps.readLateCaptureCardRefundsByHand).toHaveBeenCalledWith("payment_1", ["pi_kept"]);
    });

    // #4380 (A4): a capture the credit-release sweep recorded before this
    // release noted its refunds: the treasurer checks what was recorded by hand.
    it("MUTATION A4: a capture the sweep recorded before the cut-over asks the treasurer to check its card refunds, not to record them blind", async () => {
      const refunded = keptBooking(
        { refundedAmountCents: 10000, status: "REFUNDED" },
        { refundedAmountCents: 10000, status: "REFUNDED" },
      );
      const { bookingReport } = await run(refunded, "COMPLETED", [], {
        pi_kept: { byHandCents: 10000, mayBeInXeroCents: 0, sweptBeforeCutover: true },
      });
      const card = bookingReport.findings.find((finding) => finding.code === "LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND");
      expect(card).toMatchObject({
        details: { paymentId: "payment_1", paymentIntentId: "pi_kept", recordByHandCents: 10000, sweptBeforeCutover: true },
      });
      expect(card?.summary).toMatch(
        /recorded in Xero by the app before it raised refund notes for such payments, so it raises none for the card refunds of it now: check whether the \$100\.00 refunded to the card was recorded by hand in Xero, and record any part that was not\./,
      );
      expect(card?.summary).not.toMatch(/resolved by hand/);
    });

    // Round 14: a capture whose only card refunds a note sent without a reply
    // may answer is still named - nothing to record yet, Xero to check first.
    it("MUTATION: round 14: a card note sent without a reply is named apart, with nothing said to record by hand", async () => {
      const refunded = keptBooking(
        { refundedAmountCents: 10000, status: "REFUNDED" },
        { refundedAmountCents: 10000, status: "REFUNDED" },
      );
      const { bookingReport } = await run(refunded, "COMPLETED", [], { pi_kept: { byHandCents: 0, mayBeInXeroCents: 10000 } });
      const card = bookingReport.findings.find((finding) => finding.code === "LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND");
      expect(card).toMatchObject({
        details: { paymentId: "payment_1", paymentIntentId: "pi_kept", recordByHandCents: 0, cardNoteMayBeInXeroCents: 10000 },
      });
      expect(card?.summary).toMatch(
        /raises no refund note for the card refunds of it\. A refund credit note for \$100\.00 refunded to the card may be in Xero: the app sent one, or tried to, and cannot tell whether Xero holds one now\. Check Xero for that credit note first/,
      );
      expect(card?.summary).not.toMatch(/record the \$/);
    });

    // #4383: a receipt the app recorded for only part of the capture caps
    // its refund note there; the refunds above it are named with the
    // conditional sentence, never as a plain amount to record by hand.
    it("MUTATION: #4383: a capped capture refunded above what was recorded is named, conditionally, on its own", async () => {
      const refunded = keptBooking(
        { refundedAmountCents: 8000, status: "REFUNDED" },
        { refundedAmountCents: 8000, status: "REFUNDED" },
      );
      const { bookingReport } = await run(refunded, "COMPLETED", [], { pi_kept: { byHandCents: 0, mayBeInXeroCents: 0, aboveRecordedCents: 3000 } });
      const card = bookingReport.findings.find((finding) => finding.code === "LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND");
      expect(card).toMatchObject({
        severity: "warning",
        safeToAutoApply: false,
        details: { paymentId: "payment_1", paymentIntentId: "pi_kept", recordByHandCents: 0, aboveRecordedCents: 3000 },
      });
      expect(card?.summary).toMatch(
        /recorded only part of it, so the app's refund credit note stops at that part\. If the rest of the payment was recorded in Xero by hand, as the receipt's alert asks, record the \$30\.00 of the refund above it by hand too; if not, record nothing\. This finding is report-only/,
      );
      expect(card?.summary).not.toMatch(/resolved by hand/);
      expect(bookingReport.actions).toEqual([]);
    });

    it("#4383: an uncapped capture says nothing of a part above what was recorded", async () => {
      const refunded = keptBooking(
        { refundedAmountCents: 10000, status: "REFUNDED" },
        { refundedAmountCents: 10000, status: "REFUNDED" },
      );
      const { bookingReport } = await run(refunded, "COMPLETED", [], { pi_kept: 10000 });
      const card = bookingReport.findings.find((finding) => finding.code === "LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND");
      expect(card?.summary).not.toMatch(/recorded only part of it/);
      expect(card?.details).not.toHaveProperty("aboveRecordedCents");
    });

    it("round 12: the card finding is read only for a cancelled booking", async () => {
      const { bookingReport, deps } = await run(
        makeBooking({ payment: { ...keptBooking().payment } }),
        "COMPLETED",
        [],
        { pi_kept: 10000 },
      );
      expect(bookingReport.findings.find((finding) => finding.code === "LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND")).toBeUndefined();
      expect(deps.readLateCaptureCardRefundsByHand).not.toHaveBeenCalled();
    });

    // #3924 round 7 (money M2, `INV-PAY-122`): an APPROVED capture whose card
    // refund Stripe gave up on and the treasurer closed as paid another way,
    // with its note waiting for the receipt.
    describe("a late capture's refund paid another way, waiting for its receipt", () => {
      const receiptFinding = (report: { findings: { code: string }[] }) =>
        report.findings.find((finding) => finding.code === "PAID_ANOTHER_WAY_LATE_CAPTURE_WITHOUT_XERO_RECEIPT");
      const runClosed = async (
        xeroRefundNote: "now" | "after-receipt" | "none",
        operations: unknown[] = [],
        booking = keptBooking(),
        receiptState: Pick<
          Parameters<typeof createDependencies>[0],
          | "paidAnotherWayReceipt"
          | "paidAnotherWayNoteAsked"
          | "paidAnotherWayNotesQueuedNow"
          | "paidAnotherWayReceiptLinks"
          | "paidAnotherWayCloseRecord"
          | "paidAnotherWayRecordByHandCents"
          | "paidAnotherWayCardNoteMayBeInXeroCents"
          | "lateCaptureCardRefundsByHand"
        > = {},
        apply = false,
      ) => {
        const deps = createDependencies({
          bookings: [booking],
          operations,
          ...receiptState,
          lateCaptureApprovalTasks: [
            { id: "task_kept", bookingId: booking.id, lateCaptureApprovalIntentId: "pi_kept", status: "COMPLETED", createdAt: RAISED_AT },
          ],
          lateCaptureApprovalRefunds: [
            { id: "op_dead", idempotencyKey: buildLateCaptureApprovalRefundRecoveryIdempotencyKey("pi_kept") },
          ],
          paidAnotherWayCloses: [
            {
              kind: "CANCELLED_BOOKING_HAND_BACK",
              occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("op_dead", { xeroRefundNote }),
            },
          ],
        });
        const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true }, apply });
        return Object.assign(report.passes[0].bookings[0], { deps });
      };

      it("MUTATION: a receipt that FAILED before reaching Xero is retried automatically", async () => {
        const bookingReport = await runClosed("after-receipt", [keptOperation("FAILED")]);
        expect(receiptFinding(bookingReport)).toMatchObject({
          severity: "critical",
          safeToAutoApply: true,
          details: expect.objectContaining({ operationId: "op_kept_invoice", manualRefundTaskId: "task_kept" }),
        });
        expect(bookingReport.actions.find((a) => a.type === "REQUEUE_XERO_OPERATION")).toMatchObject({
          safeToAutoApply: true,
          payload: { operationId: "op_kept_invoice" },
        });
      });

      it("MUTATION: a receipt never queued (or withdrawn) is queued automatically, for the gross capture, dated from its raise", async () => {
        for (const operations of [[], [keptOperation("CANCELLED")]]) {
          const bookingReport = await runClosed("after-receipt", operations);
          expect(receiptFinding(bookingReport)).toMatchObject({ safeToAutoApply: true });
          expect(bookingReport.actions.find((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_INVOICE")).toMatchObject({
            safeToAutoApply: true,
            payload: {
              manualRefundTaskId: "task_kept",
              bookingId: "booking_1",
              paymentIntentId: "pi_kept",
              capturedCents: 10000,
              capturedAt: RAISED_AT.toISOString(),
            },
          });
        }
      });

      it("nothing while the receipt is queued, running or sent, or once an officer resolved it in Xero", async () => {
        for (const status of ["PENDING", "RUNNING", "SUCCEEDED"]) {
          expect(receiptFinding(await runClosed("after-receipt", [keptOperation(status)]))).toBeUndefined();
        }
        const resolved = { ...keptOperation("FAILED"), manuallyResolvedAt: new Date("2026-05-03T00:00:00Z") };
        const bookingReport = await runClosed("after-receipt", [resolved]);
        expect(receiptFinding(bookingReport)).toBeUndefined();
        expect(bookingReport.actions.find((a) => a.type === "REQUEUE_XERO_OPERATION")).toBeUndefined();
      });

      it("MUTATION: nothing for a close whose note did not wait for a receipt, or a charge never taken", async () => {
        expect(receiptFinding(await runClosed("now"))).toBeUndefined();
        expect(receiptFinding(await runClosed("none"))).toBeUndefined();
        const never = keptBooking({}, { status: "FAILED" });
        expect(receiptFinding(await runClosed("after-receipt", [], never))).toBeUndefined();
      });

      // #3924 round 8 (money review).
      describe("round 8", () => {
        const noteFinding = (report: { findings: { code: string }[] }) =>
          report.findings.find((finding) => finding.code === "PAID_ANOTHER_WAY_REFUND_NOTE_NOT_QUEUED");
        const inXero = { kind: "recorded", invoiceId: "inv_receipt" } as const;

        it("MUTATION: a receipt in Xero whose note was never queued: the note is queued automatically, through the one note step", async () => {
          const bookingReport = await runClosed("after-receipt", [], keptBooking(), { paidAnotherWayReceipt: inXero }, true);
          expect(noteFinding(bookingReport)).toMatchObject({
            severity: "critical",
            safeToAutoApply: true,
            details: expect.objectContaining({ receiptInvoiceId: "inv_receipt", paymentIntentId: "pi_kept" }),
          });
          expect(bookingReport.actions.find((a) => a.type === "QUEUE_PAID_ANOTHER_WAY_REFUND_NOTE")).toMatchObject({
            safeToAutoApply: true,
            payload: { paymentIntentId: "pi_kept" },
          });
          expect(bookingReport.deps.queueWaitingPaidAnotherWayNote).toHaveBeenCalledWith("pi_kept");
          expect(bookingReport.actions.find((a) => a.type === "QUEUE_PAID_ANOTHER_WAY_REFUND_NOTE")).toMatchObject({ status: "queued" });
          // Never a second receipt beside the one in Xero.
          expect(bookingReport.actions.find((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_INVOICE")).toBeUndefined();
        });

        // #4516 round-3 review 2: two waiting closes, one note asked for before and the other's enqueue queuing
        // nothing - the step queued no note now, so the action is skipped, never "queued".
        it("MUTATION: an apply whose note step queued nothing new reports skipped", async () => {
          const bookingReport = await runClosed("after-receipt", [], keptBooking(), { paidAnotherWayReceipt: inXero, paidAnotherWayNotesQueuedNow: 0 }, true);
          expect(bookingReport.deps.queueWaitingPaidAnotherWayNote).toHaveBeenCalledWith("pi_kept");
          expect(bookingReport.actions.find((a) => a.type === "QUEUE_PAID_ANOTHER_WAY_REFUND_NOTE")).toMatchObject({
            status: "skipped",
            resultMessage: expect.stringMatching(/^Nothing queued: .*already asked for/),
          });
        });

        it("nothing once the note was asked for", async () => {
          const bookingReport = await runClosed("after-receipt", [], keptBooking(), {
            paidAnotherWayReceipt: inXero,
            paidAnotherWayNoteAsked: true,
          });
          expect(noteFinding(bookingReport)).toBeUndefined();
          expect(receiptFinding(bookingReport)).toBeUndefined();
        });

        it("MUTATION: a receipt on its way to Xero (a change's invoice) gets no second receipt and no finding: the note follows it", async () => {
          const bookingReport = await runClosed("after-receipt", [], keptBooking(), {
            paidAnotherWayReceipt: { kind: "recorded", invoiceId: null },
          });
          expect(receiptFinding(bookingReport)).toBeUndefined();
          expect(noteFinding(bookingReport)).toBeUndefined();
          expect(bookingReport.actions.find((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_INVOICE")).toBeUndefined();
        });

        it("MUTATION: a FAILED receipt whose invoice is linked in Xero says so, and its retry - which sends nothing again - is automatic", async () => {
          const bookingReport = await runClosed("after-receipt", [keptOperation("FAILED")], keptBooking(), {
            paidAnotherWayReceipt: inXero,
            paidAnotherWayReceiptLinks: ["invoice"],
          });
          const finding = receiptFinding(bookingReport) as { summary: string; safeToAutoApply: boolean } | undefined;
          expect(finding?.summary).toMatch(/has its Xero receipt in Xero, but the receipt's operation failed after it was recorded/);
          expect(finding?.summary).not.toMatch(/before reaching Xero/);
          expect(bookingReport.actions.find((a) => a.type === "REQUEUE_XERO_OPERATION")).toMatchObject({ safeToAutoApply: true });
        });

        // #3924 round 9: the change's invoice was resolved by hand in Xero
        // AFTER the close planned to wait for it, so the note never comes.
        it("MUTATION: round 9: a receipt resolved by hand after the close asks an officer, report-only, to record the close's refund by hand", async () => {
          const bookingReport = await runClosed("after-receipt", [], keptBooking(), {
            paidAnotherWayReceipt: { kind: "resolved-by-hand" },
          });
          const finding = bookingReport.findings.find(
            (candidate) => candidate.code === "PAID_ANOTHER_WAY_REFUND_NOTE_RECORD_BY_HAND",
          ) as { summary: string; severity: string; safeToAutoApply: boolean; details: Record<string, unknown> } | undefined;
          expect(finding).toMatchObject({
            severity: "warning",
            safeToAutoApply: false,
            details: expect.objectContaining({ closeRecordId: "close_1", closeAmountCents: 6000, paymentIntentId: "pi_kept" }),
          });
          expect(finding?.summary).toMatch(/record the \$60\.00 refunded on it by hand in Xero\. This finding is report-only and keeps appearing/);
          expect(receiptFinding(bookingReport)).toBeUndefined();
          expect(noteFinding(bookingReport)).toBeUndefined();
          expect(bookingReport.actions.find((a) => a.type === "QUEUE_KEPT_LATE_CAPTURE_INVOICE")).toBeUndefined();
        });

        // #3924 round 10 (finding 1): the finding never asks for a refund
        // already raised, and names only what is left of the close.
        it("MUTATION: round 10: a record-by-hand close whose note row exists - resolved by hand included - raises no finding", async () => {
          const bookingReport = await runClosed("after-receipt", [], keptBooking(), {
            paidAnotherWayReceipt: { kind: "resolved-by-hand" },
            paidAnotherWayNoteAsked: true,
          });
          expect(
            bookingReport.findings.find((candidate) => candidate.code === "PAID_ANOTHER_WAY_REFUND_NOTE_RECORD_BY_HAND"),
          ).toBeUndefined();
        });

        it("MUTATION: round 10: a receipt PARTIAL then resolved by hand, its note landed, raises no finding", async () => {
          // The reader answers such a row as recorded against its invoice id
          // (`readLateCaptureXeroReceipt`), and the note row exists.
          const bookingReport = await runClosed("after-receipt", [], keptBooking(), {
            paidAnotherWayReceipt: { kind: "recorded", invoiceId: "inv_change" },
            paidAnotherWayNoteAsked: true,
          });
          expect(bookingReport.findings.filter((f) => f.code.startsWith("PAID_ANOTHER_WAY_"))).toEqual([]);
          expect(bookingReport.actions).toEqual([]);
        });

        // Round 11: sized from the capture's refunds less the notes naming it
        // (`readPaidAnotherWayReceiptState`), as the kept invoice's was.
        it("MUTATION: round 11: the finding names what is left to record by hand, never what the close paid back in all", async () => {
          const bookingReport = await runClosed("after-receipt", [], keptBooking(), {
            paidAnotherWayReceipt: { kind: "resolved-by-hand" },
            paidAnotherWayRecordByHandCents: 2500,
          });
          const finding = bookingReport.findings.find(
            (candidate) => candidate.code === "PAID_ANOTHER_WAY_REFUND_NOTE_RECORD_BY_HAND",
          ) as { summary: string; details: Record<string, unknown> } | undefined;
          expect(finding?.summary).toMatch(/the change invoice or the late charge's own receipt/);
          expect(finding?.summary).toMatch(/record the \$25\.00 refunded on it by hand in Xero\. This finding is report-only and keeps appearing/);
          expect(finding?.details).toMatchObject({ closeAmountCents: 6000, recordByHandCents: 2500 });
        });

        // Round 14: a card note sent without a reply is never in the close's
        // amount to record by hand, but named apart, to check in Xero first.
        it("MUTATION: round 14: the close's finding names a card note sent without a reply apart", async () => {
          const bookingReport = await runClosed("after-receipt", [], keptBooking(), {
            paidAnotherWayReceipt: { kind: "resolved-by-hand" },
            paidAnotherWayRecordByHandCents: 6000,
            paidAnotherWayCardNoteMayBeInXeroCents: 1500,
          });
          const finding = bookingReport.findings.find(
            (candidate) => candidate.code === "PAID_ANOTHER_WAY_REFUND_NOTE_RECORD_BY_HAND",
          ) as { summary: string; details: Record<string, unknown> } | undefined;
          expect(finding?.summary).toMatch(
            /record the \$60\.00 refunded on it by hand in Xero\. A refund credit note for \$15\.00 refunded to the card may be in Xero: the app sent one, or tried to, and cannot tell whether Xero holds one now\. Check Xero for that credit note first/,
          );
          expect(finding?.details).toMatchObject({ recordByHandCents: 6000, cardNoteMayBeInXeroCents: 1500 });

          // A $0 close whose only card refund a note sent without a reply may
          // answer: nothing to record yet, but the capture is still named.
          const onlySent = await runClosed("after-receipt", [], keptBooking(), {
            paidAnotherWayReceipt: { kind: "resolved-by-hand" },
            paidAnotherWayRecordByHandCents: 0,
            paidAnotherWayCardNoteMayBeInXeroCents: 1500,
          });
          const sentOnly = onlySent.findings.find(
            (candidate) => candidate.code === "PAID_ANOTHER_WAY_REFUND_NOTE_RECORD_BY_HAND",
          ) as { summary: string } | undefined;
          expect(sentOnly?.summary).toMatch(
            /so the app raises no refund note for it\. A refund credit note for \$15\.00 refunded to the card may be in Xero/,
          );
          expect(sentOnly?.summary).not.toMatch(/record the \$/);
        });

        // #3924 round 11 (F1): a kept receipt row resolved by hand, on a
        // capture whose approved refund was closed as paid another way, is
        // answered by the close's finding under the paid-another-way verdict -
        // never by the kept invoice's record-by-hand finding, which would ask
        // an officer to record by hand a refund whose note the app raises.
        describe("round 11: a resolved receipt row with a close", () => {
          const resolvedKept = {
            ...keptOperation("PARTIAL"),
            xeroObjectId: "inv_kept",
            manuallyResolvedAt: new Date("2026-05-03T00:00:00Z"),
            manuallyResolvedReason: "Payment recorded by hand in Xero",
          };
          const refunded = () =>
            keptBooking(
              { refundedAmountCents: 10000, status: "REFUNDED" },
              { refundedAmountCents: 10000, status: "REFUNDED" },
            );
          const keptByHand = (report: { findings: { code: string }[] }) =>
            report.findings.find((finding) => finding.code === "KEPT_LATE_CAPTURE_REFUND_RECORD_BY_HAND");
          const closeByHand = (report: { findings: { code: string }[] }) =>
            report.findings.find((finding) => finding.code === "PAID_ANOTHER_WAY_REFUND_NOTE_RECORD_BY_HAND") as
              | { summary: string; details: Record<string, unknown> }
              | undefined;

          it("MUTATION: note will follow - resolved after the app sent it: the note is queued, never recorded by hand", async () => {
            const bookingReport = await runClosed("after-receipt", [resolvedKept], refunded(), {
              paidAnotherWayReceipt: { kind: "recorded", invoiceId: "inv_kept" },
            });
            expect(keptByHand(bookingReport)).toBeUndefined();
            expect(closeByHand(bookingReport)).toBeUndefined();
            expect(noteFinding(bookingReport)).toMatchObject({
              details: expect.objectContaining({ receiptInvoiceId: "inv_kept" }),
            });
            expect(bookingReport.actions.find((a) => a.type === "QUEUE_PAID_ANOTHER_WAY_REFUND_NOTE")).toBeDefined();
            expect(bookingReport.actions.find((a) => a.type === "REQUEUE_XERO_OPERATION")).toBeUndefined();
          });

          it("MUTATION: note will follow - a close planned now with its receipt in Xero gets no record-by-hand finding", async () => {
            const bookingReport = await runClosed("now", [resolvedKept], refunded(), {
              paidAnotherWayReceipt: { kind: "recorded", invoiceId: "inv_kept" },
              paidAnotherWayNoteAsked: true,
            });
            expect(keptByHand(bookingReport)).toBeUndefined();
            expect(closeByHand(bookingReport)).toBeUndefined();
          });

          // #4381 (owner, 28 Nov 2026): a close that planned no note has none raised and none queued, so it is
          // named - never as a receipt resolved by hand, which it is not.
          it("MUTATION: a close planned none with no note asked is named for an officer to record by hand", async () => {
            const bookingReport = await runClosed("none", [resolvedKept], refunded(), {
              paidAnotherWayReceipt: { kind: "recorded", invoiceId: "inv_kept" },
              paidAnotherWayNoteAsked: false,
            });
            expect(keptByHand(bookingReport)).toBeUndefined();
            expect(closeByHand(bookingReport)).toMatchObject({ details: expect.objectContaining({ noRefundNote: "none" }) });
            expect(closeByHand(bookingReport)?.summary).toMatch(/has no Xero refund credit note, and none is queued/);
            expect(closeByHand(bookingReport)?.summary).not.toMatch(/resolved by hand in Xero, so/);
          });

          it.each(["after-receipt", "none"] as const)(
            "MUTATION: record by hand - resolved before the app sent it (close planned %s): the close's finding, sized from the capture's refunds less its notes",
            async (plan) => {
              const bookingReport = await runClosed(plan, [{ ...resolvedKept, xeroObjectId: null }], refunded(), {
                paidAnotherWayReceipt: { kind: "resolved-by-hand" },
                paidAnotherWayRecordByHandCents: 7000,
              });
              expect(keptByHand(bookingReport)).toBeUndefined();
              expect(closeByHand(bookingReport)?.summary).toMatch(/record the \$70\.00 refunded on it by hand in Xero\. This finding is report-only and keeps appearing/);
              expect(closeByHand(bookingReport)?.details).toMatchObject({ recordByHandCents: 7000, paymentIntentId: "pi_kept" });
              expect(bookingReport.actions).toEqual([]);
            },
          );

          // #3924 round 12 (F1): the close's note follows the app's invoice,
          // but the capture's card refunds read it resolved by hand.
          const cardByHand = (report: { findings: { code: string }[] }) =>
            report.findings.find((finding) => finding.code === "LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND") as
              | { summary: string; details: Record<string, unknown> }
              | undefined;

          it("MUTATION: round 12: split - the close's note follows, and the card share is reported to record by hand", async () => {
            const bookingReport = await runClosed("after-receipt", [resolvedKept], refunded(), {
              paidAnotherWayReceipt: { kind: "recorded", invoiceId: "inv_kept" },
              lateCaptureCardRefundsByHand: { pi_kept: 4000 },
            });
            expect(noteFinding(bookingReport)).toBeDefined();
            expect(closeByHand(bookingReport)).toBeUndefined();
            expect(cardByHand(bookingReport)?.details).toMatchObject({ paymentIntentId: "pi_kept", recordByHandCents: 4000 });
            expect(cardByHand(bookingReport)?.summary).toMatch(/record the \$40\.00 refunded to the card by hand in Xero/);
          });

          it("round 12: close only - the note follows and nothing is reported to record by hand", async () => {
            const bookingReport = await runClosed("after-receipt", [resolvedKept], refunded(), {
              paidAnotherWayReceipt: { kind: "recorded", invoiceId: "inv_kept" },
            });
            expect(noteFinding(bookingReport)).toBeDefined();
            expect(closeByHand(bookingReport)).toBeUndefined();
            expect(cardByHand(bookingReport)).toBeUndefined();
          });

          it("MUTATION: round 12: the close's record-by-hand finding already names the card refunds, so no card finding repeats it", async () => {
            const bookingReport = await runClosed("after-receipt", [{ ...resolvedKept, xeroObjectId: null }], refunded(), {
              paidAnotherWayReceipt: { kind: "resolved-by-hand" },
              paidAnotherWayRecordByHandCents: 10000,
              lateCaptureCardRefundsByHand: { pi_kept: 4000 },
            });
            expect(closeByHand(bookingReport)?.summary).toMatch(/keeps appearing after the refund is recorded by hand, which is expected/);
            expect(cardByHand(bookingReport)).toBeUndefined();
          });

          it("record by hand - skipped once a note row exists", async () => {
            const bookingReport = await runClosed("after-receipt", [{ ...resolvedKept, xeroObjectId: null }], refunded(), {
              paidAnotherWayReceipt: { kind: "resolved-by-hand" },
              paidAnotherWayNoteAsked: true,
            });
            expect(keptByHand(bookingReport)).toBeUndefined();
            expect(closeByHand(bookingReport)).toBeUndefined();
          });

          // #3924 round 13 (F2a): the close's finding stands down once a note
          // row of the close exists, but the capture's card refunds still get
          // no card note - the card finding names them, once.
          it("MUTATION: round 13: a close whose note row exists, with card refunds - the card finding names them, once", async () => {
            const bookingReport = await runClosed("after-receipt", [{ ...resolvedKept, xeroObjectId: null }], refunded(), {
              paidAnotherWayReceipt: { kind: "resolved-by-hand" },
              paidAnotherWayNoteAsked: true,
              lateCaptureCardRefundsByHand: { pi_kept: 4000 },
            });
            expect(keptByHand(bookingReport)).toBeUndefined();
            expect(closeByHand(bookingReport)).toBeUndefined();
            expect(
              bookingReport.findings.filter((finding) => finding.code === "LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND"),
            ).toEqual([
              expect.objectContaining({ details: { paymentId: "payment_1", paymentIntentId: "pi_kept", recordByHandCents: 4000 } }),
            ]);
          });
        });

        it("round 10: a capture whose refunds notes already cover raises no record-by-hand finding", async () => {
          const bookingReport = await runClosed("after-receipt", [], keptBooking(), {
            paidAnotherWayReceipt: { kind: "resolved-by-hand" },
            paidAnotherWayRecordByHandCents: 0,
          });
          expect(
            bookingReport.findings.find((candidate) => candidate.code === "PAID_ANOTHER_WAY_REFUND_NOTE_RECORD_BY_HAND"),
          ).toBeUndefined();
        });

        it.each([
          ["its Stripe payment is linked", keptOperation("FAILED"), ["payment"] as Array<"payment">],
          [
            "it attempted createInvoices",
            { ...keptOperation("FAILED"), requestPayload: { ...keptOperation("FAILED").requestPayload, invoices: [{}] } },
            [] as Array<"payment">,
          ],
        ])("MUTATION: a FAILED receipt that may have reached Xero (%s) is never retried automatically, and says to check Xero", async (_when, operation, links) => {
          const bookingReport = await runClosed("after-receipt", [operation], keptBooking(), {
            paidAnotherWayReceiptLinks: links,
          });
          const finding = receiptFinding(bookingReport) as { summary: string; safeToAutoApply: boolean } | undefined;
          expect(finding).toMatchObject({ safeToAutoApply: false });
          expect(finding?.summary).toMatch(/may have reached Xero\. Check Xero for the receipt before retrying it/);
          expect(bookingReport.actions.find((a) => a.type === "REQUEUE_XERO_OPERATION")).toMatchObject({ safeToAutoApply: false });
        });
      });
    });

    it("applies it on a transaction of its own, where the enqueue re-reads the task under its lock", async () => {
      const booking = keptBooking();
      const deps = createDependencies({
        bookings: [booking],
        lateCaptureApprovalTasks: [
          {
            id: "task_kept",
            bookingId: booking.id,
            lateCaptureApprovalIntentId: "pi_kept",
            status: "DISMISSED",
            createdAt: RAISED_AT,
          },
        ],
      });
      await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        dependencies: deps,
        scope: { all: true },
        apply: true,
      });
      expect(deps.prisma.$transaction).toHaveBeenCalled();
      expect(deps.enqueueXeroKeptLateCaptureInvoiceOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          manualRefundTaskId: "task_kept",
          capturedCents: 10000,
          capturedOn: "2026-05-01",
          store: expect.anything(),
        }),
      );
    });
  });

  it("raises no late-capture finding when the cancel recorded a credit-path refund decision (#1491)", async () => {
    // Tiered credit-method cancel: 50% of the captured value went back as a
    // cancellation credit; the remainder is the deliberate policy penalty.
    const base = makeBooking({
      status: "CANCELLED",
      payment: {
        ...makeBooking().payment,
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
        transactions: [
          {
            id: "txn_primary",
            paymentId: "payment_1",
            kind: "PRIMARY",
            source: "STRIPE",
            stripePaymentIntentId: "pi_primary_captured",
            amountCents: 10000,
            refundedAmountCents: 0,
            status: "SUCCEEDED",
            paymentMethodId: "pm_123",
            reason: null,
            createdAt: new Date("2026-05-01T00:00:00Z"),
            updatedAt: new Date("2026-05-01T00:00:00Z"),
          },
        ],
      },
    });
    const booking = {
      ...base,
      creditsFromCancellation: [
        {
          id: "credit_cancel",
          amountCents: 5000,
          type: "CANCELLATION_REFUND",
          description: `Cancellation refund for booking ${base.id.slice(0, 8)}`,
          xeroCreditNoteId: null,
          createdAt: new Date("2026-05-03T00:00:00Z"),
        },
      ],
    };
    const deps = createDependencies({ bookings: [booking] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.map((finding) => finding.code)).not.toContain(
      "LATE_CAPTURE_AFTER_CANCELLATION"
    );
    expect(
      bookingReport.actions.some(
        (action) => action.type === "AUTO_REFUND_LATE_CAPTURED_PAYMENT"
      )
    ).toBe(false);
  });

  it("raises no late-capture finding when the cancel recorded a card-path refund recovery operation (#1491)", async () => {
    const booking = makeBooking({
      status: "CANCELLED",
      payment: {
        ...makeBooking().payment,
        amountCents: 10000,
        refundedAmountCents: 5000,
        status: "PARTIALLY_REFUNDED",
        transactions: [
          {
            id: "txn_primary",
            paymentId: "payment_1",
            kind: "PRIMARY",
            source: "STRIPE",
            stripePaymentIntentId: "pi_primary_captured",
            amountCents: 10000,
            refundedAmountCents: 5000,
            status: "PARTIALLY_REFUNDED",
            paymentMethodId: "pm_123",
            reason: null,
            createdAt: new Date("2026-05-01T00:00:00Z"),
            updatedAt: new Date("2026-05-03T00:00:00Z"),
          },
        ],
      },
    });
    const deps = createDependencies({
      bookings: [booking],
      cancellationRefundRecoveryOperations: [
        {
          id: "recovery_cancel",
          bookingId: booking.id,
          status: "SUCCEEDED",
          amountCents: 5000,
          createdAt: new Date("2026-05-03T00:00:00Z"),
        },
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.map((finding) => finding.code)).not.toContain(
      "LATE_CAPTURE_AFTER_CANCELLATION"
    );
    // The loader queries by the EXACT booking-cancel idempotency key, so
    // modification/refund-request recovery ops can never alias in as evidence.
    expect(deps.prisma.paymentRecoveryOperation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          idempotencyKey: {
            in: [`booking_cancel_refund_recovery_${booking.id}`],
          },
        },
      })
    );
  });

  it("keeps the late-capture finding when the only recovery operation is terminally FAILED (#1491)", async () => {
    // A FAILED (retry-exhausted) recovery op is a decision whose money never
    // moved — it must NOT suppress the finding.
    const booking = makeBooking({
      status: "CANCELLED",
      payment: {
        ...makeBooking().payment,
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
        transactions: [
          {
            id: "txn_primary",
            paymentId: "payment_1",
            kind: "PRIMARY",
            source: "STRIPE",
            stripePaymentIntentId: "pi_primary_captured",
            amountCents: 10000,
            refundedAmountCents: 0,
            status: "SUCCEEDED",
            paymentMethodId: "pm_123",
            reason: null,
            createdAt: new Date("2026-05-01T00:00:00Z"),
            updatedAt: new Date("2026-05-01T00:00:00Z"),
          },
        ],
      },
    });
    const deps = createDependencies({
      bookings: [booking],
      cancellationRefundRecoveryOperations: [
        {
          id: "recovery_failed",
          bookingId: booking.id,
          status: "FAILED",
          amountCents: 10000,
          createdAt: new Date("2026-05-03T00:00:00Z"),
        },
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    const finding = bookingReport.findings.find(
      (item) => item.code === "LATE_CAPTURE_AFTER_CANCELLATION"
    );
    expect(finding).toBeDefined();
    expect(finding?.safeToAutoApply).toBe(false);
  });

  it("raises no late-capture finding when the CANCELLED event carries a policy snapshot (#1491)", async () => {
    // The one artifact every paid-path cancel writes — including 0%-tier
    // retentions, which mint no credit and enqueue no recovery op.
    const booking = {
      ...makeBooking({
        status: "CANCELLED",
        payment: {
          ...makeBooking().payment,
          amountCents: 10000,
          refundedAmountCents: 0,
          status: "SUCCEEDED",
          transactions: [
            {
              id: "txn_primary",
              paymentId: "payment_1",
              kind: "PRIMARY",
              source: "STRIPE",
              stripePaymentIntentId: "pi_primary_captured",
              amountCents: 10000,
              refundedAmountCents: 0,
              status: "SUCCEEDED",
              paymentMethodId: "pm_123",
              reason: null,
              createdAt: new Date("2026-05-01T00:00:00Z"),
              updatedAt: new Date("2026-05-01T00:00:00Z"),
            },
          ],
        },
      }),
      events: [
        {
          id: "evt_cancelled",
          type: "CANCELLED",
          snapshot: {
            policySummary: "Cancelled 2 day(s) before check-in: no refund was due.",
            refundMethod: "card",
            refundPercentage: 0,
            settledAmountCents: 0,
            retainedAmountCents: 10000,
          },
          occurredAt: new Date("2026-05-03T00:00:00Z"),
        },
      ],
    };
    const deps = createDependencies({ bookings: [booking] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.map((finding) => finding.code)).not.toContain(
      "LATE_CAPTURE_AFTER_CANCELLATION"
    );
  });

  it("still raises the late-capture finding when the only snapshot is a settlement marker (#3638)", async () => {
    // A settlement-conflict marker is a CANCELLED event WITH a snapshot, but it
    // records no refund decision, so it must not pass for one.
    const booking = {
      ...makeBooking({
        status: "CANCELLED",
        payment: {
          ...makeBooking().payment,
          amountCents: 10000,
          refundedAmountCents: 0,
          status: "SUCCEEDED",
          transactions: [
            {
              id: "txn_primary",
              paymentId: "payment_1",
              kind: "PRIMARY",
              source: "STRIPE",
              stripePaymentIntentId: "pi_primary_captured",
              amountCents: 10000,
              refundedAmountCents: 0,
              status: "SUCCEEDED",
              paymentMethodId: "pm_123",
              reason: null,
              createdAt: new Date("2026-05-01T00:00:00Z"),
              updatedAt: new Date("2026-05-01T00:00:00Z"),
            },
          ],
        },
      }),
      events: [
        {
          id: "evt_marker",
          type: "CANCELLED",
          snapshot: {
            kind: SECOND_INSTRUMENT_SETTLEMENT_CONFLICT_EVENT_KIND,
            invoiceId: "inv_1",
            invoiceNumber: "INV-1",
            bookingStatus: "PAID",
            settledBySource: "STRIPE",
            settledByPaymentIntentId: "pi_primary_captured",
          },
          occurredAt: new Date("2026-05-02T00:00:00Z"),
        },
      ],
    };
    const deps = createDependencies({ bookings: [booking] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.map((finding) => finding.code)).toContain(
      "LATE_CAPTURE_AFTER_CANCELLATION"
    );
  });

  describe("a capacity race's decision covers only the capture it took (ALP-1053, INV-PAY-178)", () => {
    const capture = (id: string, intent: string, amountCents: number, day: string) => ({
      id, paymentId: "payment_1", kind: id === "txn_race" ? "PRIMARY" : "ADDITIONAL", source: "STRIPE",
      stripePaymentIntentId: intent, amountCents, refundedAmountCents: 0, status: "SUCCEEDED",
      paymentMethodId: "pm_123", reason: null, createdAt: new Date(day), updatedAt: new Date(day),
    });
    const raceCancelled = (raceIntent: Record<string, string>) => ({
      ...makeBooking({
        status: "CANCELLED",
        payment: {
          ...makeBooking().payment, amountCents: 10000, refundedAmountCents: 0, status: "SUCCEEDED",
          transactions: [capture("txn_race", "pi_race", 10000, "2026-05-01T00:00:00Z"), capture("txn_saved_card", "pi_saved_card", 4000, "2026-05-02T00:00:00Z")],
        },
      }),
      events: [{
        id: "evt_race", type: "CANCELLED", occurredAt: new Date("2026-05-03T00:00:00Z"),
        snapshot: { policySummary: "x", refundMethod: "card", cancelledBecause: "capacity_race", refundPercentage: 100, paidAmountCents: 10000, settledAmountCents: 10000, retainedAmountCents: 0, ...raceIntent },
      }],
    });
    const lateCapture = async (booking: ReturnType<typeof raceCancelled>) => {
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: createDependencies({ bookings: [booking] }), scope: { all: true } });
      const bookingReport = report.passes[0].bookings[0];
      return {
        finding: bookingReport.findings.find((finding) => finding.code === "LATE_CAPTURE_AFTER_CANCELLATION"),
        action: bookingReport.actions.find((action) => action.type === "AUTO_REFUND_LATE_CAPTURED_PAYMENT"),
      };
    };

    it("MUTATION: reports the newer saved-card capture the race neither refunded nor kept, and only it", async () => {
      const { finding, action } = await lateCapture(raceCancelled({ paymentIntentId: "pi_race" }));
      expect(finding?.details).toMatchObject({ paymentIntentIds: ["pi_saved_card"], refundAmountCents: 4000 });
      expect(action?.payload).toMatchObject({ refundAmountCents: 4000, allocation: [{ paymentTransactionId: "txn_saved_card", amountCents: 4000 }] });
      // #1491: still never auto-applied.
      expect(finding?.safeToAutoApply).toBe(false);
      expect(action?.safeToAutoApply).toBe(false);
    });

    it("reads a race snapshot written before ALP-1051, which names no intent, for the whole booking", async () => {
      const { finding, action } = await lateCapture(raceCancelled({}));
      expect(finding).toBeUndefined();
      expect(action).toBeUndefined();
    });
  });

  it("reports --apply-action keys that matched no planned action (#1491)", async () => {
    const booking = makeBooking();
    const deps = createDependencies({ bookings: [booking] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      applyActionKeys: ["late-capture-refund:booking_1:payment_1:99999"],
      dependencies: deps,
      scope: { all: true },
    });

    expect(report.summary.unmatchedForcedActionKeys).toEqual([
      "late-capture-refund:booking_1:payment_1:99999",
    ]);
  });

  it("marks only the outstanding cancelled transaction failed during apply mode", async () => {
    const booking = makeBooking({
      status: "CANCELLED",
      payment: {
        ...makeBooking().payment,
        amountCents: 10000,
        refundedAmountCents: 10000,
        status: "REFUNDED",
        xeroInvoiceId: null,
        xeroInvoiceNumber: null,
        additionalPaymentIntentId: "pi_additional_pending",
        additionalAmountCents: 3000,
        additionalPaymentStatus: "PENDING",
        transactions: [
          {
            id: "txn_primary",
            paymentId: "payment_1",
            kind: "PRIMARY",
            source: "STRIPE",
            stripePaymentIntentId: "pi_primary_refunded",
            amountCents: 10000,
            refundedAmountCents: 10000,
            status: "REFUNDED",
            paymentMethodId: "pm_123",
            reason: null,
            createdAt: new Date("2026-05-01T00:00:00Z"),
            updatedAt: new Date("2026-05-01T00:00:00Z"),
          },
          {
            id: "txn_additional",
            paymentId: "payment_1",
            kind: "ADDITIONAL",
            source: "STRIPE",
            stripePaymentIntentId: "pi_additional_pending",
            amountCents: 3000,
            refundedAmountCents: 0,
            status: "PENDING",
            paymentMethodId: null,
            reason: "guest_add",
            createdAt: new Date("2026-05-02T00:00:00Z"),
            updatedAt: new Date("2026-05-02T00:00:00Z"),
          },
        ],
      },
    });
    const deps = createDependencies({ bookings: [booking] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    expect(deps.markPaymentIntentTransactionFailed).toHaveBeenCalledWith({
      paymentIntentId: "pi_additional_pending",
    });
    expect(booking.payment.status).toBe("REFUNDED");
    expect(booking.payment.additionalPaymentStatus).toBe("FAILED");
    expect(report.summary.bookingsWithFindings).toBe(0);
  });

  // The cancelled booking with two late captures the repair refunds.
  const lateCaptureRefundBooking = () =>
    makeBooking({
        status: "CANCELLED",
        payment: {
          ...makeBooking().payment,
          amountCents: 13000,
          refundedAmountCents: 0,
          status: "SUCCEEDED",
          xeroInvoiceId: null,
          xeroInvoiceNumber: null,
          additionalPaymentIntentId: "pi_additional_captured",
          additionalAmountCents: 3000,
          additionalPaymentStatus: "SUCCEEDED",
          transactions: [
            {
              id: "txn_primary",
              paymentId: "payment_1",
              kind: "PRIMARY",
              source: "STRIPE",
              stripePaymentIntentId: "pi_primary_captured",
              amountCents: 10000,
              refundedAmountCents: 0,
              status: "SUCCEEDED",
              paymentMethodId: "pm_123",
              reason: null,
              createdAt: new Date("2026-05-01T00:00:00Z"),
              insertionSeq: 1,
              updatedAt: new Date("2026-05-01T00:00:00Z"),
            },
            {
              id: "txn_additional",
              paymentId: "payment_1",
              kind: "ADDITIONAL",
              source: "STRIPE",
              stripePaymentIntentId: "pi_additional_captured",
              amountCents: 3000,
              refundedAmountCents: 0,
              status: "SUCCEEDED",
              paymentMethodId: null,
              reason: "date_change",
              createdAt: new Date("2026-05-02T00:00:00Z"),
              insertionSeq: 2,
              updatedAt: new Date("2026-05-02T00:00:00Z"),
            },
          ],
        },
    });

  it("refunds cancelled late captures through the shared multi-intent refund helper", async () => {
    const booking = lateCaptureRefundBooking();
    const deps = createDependencies({ bookings: [booking] });

    // #1491: the late-capture refund is never auto-applied — a plain --apply
    // run must leave the money untouched...
    const untouchedReport = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });
    expect(deps.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(untouchedReport.summary.bookingsWithFindings).toBe(1);

    // ...and executes only when the operator confirms the EXACT action key
    // from the dry-run report (--apply-action).
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      applyActionKeys: ["late-capture-refund:booking_1:payment_1:13000"],
      dependencies: deps,
      scope: { all: true },
    });

    expect(deps.refundPaymentTransactions).toHaveBeenCalledWith({
      format: CLUB_FORMAT_TEST,
      paymentId: "payment_1",
      amountCents: 13000,
      // #3639 delta D1: pinned, newest first, to the captures it names.
      allocation: [
        { paymentTransactionId: "txn_additional", amountCents: 3000 },
        { paymentTransactionId: "txn_primary", amountCents: 10000 },
      ],
      reason: "requested_by_customer",
      metadata: {
        bookingId: "booking_1",
        reason: "cancelled_booking_late_capture_repair",
      },
      idempotencyKeyPrefix: "late_cancel_refund_repair_booking_1",
      // #4516 (M4c): each slice returns its own capture; its R05 posts as it is reserved.
      obligation: expect.any(Function),
    });
    const { obligation } = deps.refundPaymentTransactions.mock.calls[0]![0] as { obligation: (slice: { paymentTransactionId: string; paymentIntentId: string; amountCents: number }) => unknown };
    expect(obligation({ paymentTransactionId: "txn_additional", paymentIntentId: "pi_additional", amountCents: 3000 }))
      .toEqual({ scope: "capture-return", id: "pi_additional", ensureFaceCents: 3000 });
    expect(booking.payment.status).toBe("REFUNDED");
    expect(report.summary.bookingsWithFindings).toBe(0);
  });

  // ALP-1052 (`INV-PAY-178`): each slice is asked first, on the very Stripe key its send would use; one that does not
  // fit past what another open card refund owes on its charge stops the whole refund before anything is sent.
  it("sends nothing and fails the action when a slice does not fit past what another open card refund owes (ALP-1052)", async () => {
    const booking = lateCaptureRefundBooking();
    const deps = createDependencies({ bookings: [booking] });
    deps.lateCaptureSliceFitsFreeCash.mockImplementation(async (_paymentId: string, slice: { paymentTransactionId: string }) => slice.paymentTransactionId !== "txn_primary");

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      applyActionKeys: ["late-capture-refund:booking_1:payment_1:13000"],
      dependencies: deps,
      scope: { all: true },
    });

    expect(deps.lateCaptureSliceFitsFreeCash.mock.calls).toEqual([
      ["payment_1", { paymentTransactionId: "txn_additional", amountCents: 3000 }, "late_cancel_refund_repair_booking_1"],
      ["payment_1", { paymentTransactionId: "txn_primary", amountCents: 10000 }, "late_cancel_refund_repair_booking_1"],
    ]);
    expect(deps.refundPaymentTransactions).not.toHaveBeenCalled();
    const action = report.passes[0]!.bookings[0]!.actions.find((each) => each.type === "AUTO_REFUND_LATE_CAPTURED_PAYMENT");
    expect(action).toMatchObject({ status: "failed", resultMessage: LATE_CAPTURE_REPAIR_OWED_TO_ANOTHER_REFUND_MESSAGE });
  });

  // ALP-1052 review (`INV-PAY-178`): a legacy payment (no ledger rows) carries no plan, so there is no slice to ask; while
  // any card refund row still owes on the payment the whole refund is refused before anything is sent.
  it("MUTATION: sends nothing for a legacy payment's plan-less late-capture refund while another card refund owes on it (ALP-1052)", async () => {
    const booking = makeBooking({ status: "CANCELLED", payment: { ...makeBooking().payment, xeroInvoiceId: null, xeroInvoiceNumber: null } });
    const deps = createDependencies({ bookings: [booking] });
    const run = () => runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, applyActionKeys: ["late-capture-refund:booking_1:payment_1:10000"], dependencies: deps, scope: { all: true } });
    deps.readOpenCardRefundDebt.mockResolvedValueOnce({ payment: null, cardRefundOwedCents: 2500 });

    const action = (await run()).passes[0]!.bookings[0]!.actions.find((each) => each.type === "AUTO_REFUND_LATE_CAPTURED_PAYMENT");
    expect(action).toMatchObject({ payload: { allocation: null }, status: "failed", resultMessage: LATE_CAPTURE_REPAIR_OWED_TO_ANOTHER_REFUND_MESSAGE });
    expect(deps.readOpenCardRefundDebt).toHaveBeenCalledWith(deps.prisma, "payment_1");
    expect(deps.lateCaptureSliceFitsFreeCash).not.toHaveBeenCalled();
    expect(deps.refundPaymentTransactions).not.toHaveBeenCalled();

    // Nothing owed: the same refund goes, derived as before (the harness refunds ledger rows only, so its double throws after).
    await run();
    expect(deps.refundPaymentTransactions).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "payment_1", amountCents: 10000, allocation: undefined }));
  });

  // #4132 (`INV-PAY-133`): two captures written in one transaction share a
  // `createdAt`. The pinned allocation is newest first by insertion order, so
  // the row inserted LAST is refunded first - here the ADDITIONAL, though the
  // read returns it second (a `createdAt`-only sort keeps the read's order).
  it("pins a tied pair of late captures newest first by insertion order (#4132)", async () => {
    const booking = lateCaptureRefundBooking();
    const tiedAt = new Date("2026-05-01T00:00:00Z");
    const [primary, additional] = booking.payment.transactions;
    Object.assign(primary!, { createdAt: tiedAt, insertionSeq: 1 });
    Object.assign(additional!, { createdAt: tiedAt, insertionSeq: 2 });
    const deps = createDependencies({ bookings: [booking] });

    await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      applyActionKeys: ["late-capture-refund:booking_1:payment_1:13000"],
      dependencies: deps,
      scope: { all: true },
    });

    expect(deps.refundPaymentTransactions).toHaveBeenCalledWith(
      expect.objectContaining({
        allocation: [
          { paymentTransactionId: "txn_additional", amountCents: 3000 },
          { paymentTransactionId: "txn_primary", amountCents: 10000 },
        ],
      }),
    );
  });

  // #4103 (`INV-PAY-130`): Stripe answers a slice `failed` or `canceled`
  // without throwing. That slice sent nothing back, so it is never recorded or
  // noted as refunded, and the action fails saying the money is still with the club.
  describe("a late-capture refund Stripe refuses (#4103)", () => {
    const KEY = "late-capture-refund:booking_1:payment_1:13000";
    const answer = (paymentIntentId: string, transactionId: string, amountCents: number, status: string) => ({
      paymentIntentId,
      refundId: `re_${paymentIntentId}`,
      amountCents,
      status,
      slice: { paymentTransactionId: transactionId, amountCents },
    });
    async function applyWith(refund: ReturnType<typeof vi.fn>) {
      const deps = createDependencies({ bookings: [lateCaptureRefundBooking()] });
      deps.refundPaymentTransactions = refund as unknown as typeof deps.refundPaymentTransactions;
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, applyActionKeys: [KEY], dependencies: deps, scope: { all: true } });
      const action = report.passes
        .flatMap((pass) => pass.bookings.flatMap((bookingReport) => bookingReport.actions))
        .find((item) => item.key === KEY);
      const recorded = (deps.recordAndNoteRepairedLateCaptureRefunds as ReturnType<typeof vi.fn>).mock.calls.flatMap(([args]) =>
        (args as { refunds: { paymentIntentId: string }[] }).refunds.map((each) => each.paymentIntentId),
      );
      return { action, recorded };
    }

    it.each([["failed"], ["canceled"]])("every slice answered %s: nothing recorded or noted, and the action fails naming the refusal", async (status) => {
      const { action, recorded } = await applyWith(
        vi.fn().mockResolvedValue({
          refunds: [answer("pi_additional_captured", "txn_additional", 3000, status), answer("pi_primary_captured", "txn_primary", 10000, status)],
          totalRefundedAmountCents: 13000,
        }),
      );

      expect(recorded).toEqual([]);
      expect(action?.status).toBe("failed");
      expect(action?.resultMessage).toMatch(/Stripe refused \$130\.00 .*still owed\. That money is still with the club/);
      expect(action?.resultMessage).not.toMatch(/^Refunded/);
    });

    it("one slice made beside one refused: only the made one is recorded, and the action fails naming the refused amount", async () => {
      const { action, recorded } = await applyWith(
        vi.fn().mockResolvedValue({
          refunds: [answer("pi_additional_captured", "txn_additional", 3000, "succeeded"), answer("pi_primary_captured", "txn_primary", 10000, "failed")],
          totalRefundedAmountCents: 13000,
        }),
      );

      expect(recorded).toEqual(["pi_additional_captured"]);
      expect(action?.status).toBe("failed");
      expect(action?.resultMessage).toContain("Recorded the refund of pi_additional_captured as the webhook does.");
      expect(action?.resultMessage).toMatch(/Stripe refused \$100\.00/);
    });

    it("refused then thrown: the refused slice is not recorded, and the action fails", async () => {
      const { action, recorded } = await applyWith(
        vi.fn().mockRejectedValue(
          new PartialRefundError({
            format: CLUB_FORMAT_TEST,
            completedRefundCents: 0,
            refunds: [answer("pi_additional_captured", "txn_additional", 3000, "failed")],
            refusedSlices: [{ paymentTransactionId: "txn_additional", amountCents: 3000 }],
            cause: new Error("network"),
          }),
        ),
      );

      expect(recorded).toEqual([]);
      expect(action?.status).toBe("failed");
    });

    it("one made, one refused, then a throw: only the made slice is recorded", async () => {
      const { action, recorded } = await applyWith(
        vi.fn().mockRejectedValue(
          new PartialRefundError({
            format: CLUB_FORMAT_TEST,
            completedRefundCents: 3000,
            refunds: [answer("pi_additional_captured", "txn_additional", 3000, "succeeded"), answer("pi_primary_captured", "txn_primary", 10000, "canceled")],
            refusedSlices: [{ paymentTransactionId: "txn_primary", amountCents: 10000 }],
            cause: new Error("network"),
          }),
        ),
      );

      expect(recorded).toEqual(["pi_additional_captured"]);
      expect(action?.status).toBe("failed");
    });

    // #4103 (option c): the repair has no row to carry a slice's key generation,
    // so it reads it from the refusals recorded for that slice. A retry after a
    // refusal is a fresh request; a lost answer records nothing, so its replay
    // keeps the key Stripe answers with the original.
    describe("the retry's key generation follows the refusals recorded for each slice", () => {
      async function sentAllocation(paymentRefunds: NonNullable<Parameters<typeof createDependencies>[0]["paymentRefunds"]>) {
        const deps = createDependencies({ bookings: [lateCaptureRefundBooking()], paymentRefunds });
        await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, applyActionKeys: [KEY], dependencies: deps, scope: { all: true } });
        return (deps.refundPaymentTransactions as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]?.allocation;
      }
      const refusal = (transactionId: string, amountCents: number, status = "failed") => ({ paymentId: "payment_1", paymentTransactionId: transactionId, amountCents, status });

      it("no refusal recorded: every slice keeps its first key", async () => {
        expect(await sentAllocation([])).toEqual([
          { paymentTransactionId: "txn_additional", amountCents: 3000 },
          { paymentTransactionId: "txn_primary", amountCents: 10000 },
        ]);
      });

      it("a refusal recorded for one slice moves only that slice to its next key", async () => {
        expect(await sentAllocation([refusal("txn_primary", 10000)])).toEqual([
          { paymentTransactionId: "txn_additional", amountCents: 3000 },
          { paymentTransactionId: "txn_primary", amountCents: 10000, stripeKeySuffix: "refused1" },
        ]);
      });

      it("a second refusal moves it on again, never back to a key already refused", async () => {
        expect(await sentAllocation([refusal("txn_primary", 10000), refusal("txn_primary", 10000, "canceled")])).toEqual([
          { paymentTransactionId: "txn_additional", amountCents: 3000 },
          { paymentTransactionId: "txn_primary", amountCents: 10000, stripeKeySuffix: "refused2" },
        ]);
      });

      it("a made refund, another payment's refusal, or a refusal of another amount moves nothing", async () => {
        expect(
          await sentAllocation([
            refusal("txn_primary", 10000, "succeeded"),
            refusal("txn_primary", 10000, "pending"),
            refusal("txn_primary", 9999),
            { ...refusal("txn_primary", 10000), paymentId: "payment_other" },
          ]),
        ).toEqual([
          { paymentTransactionId: "txn_additional", amountCents: 3000 },
          { paymentTransactionId: "txn_primary", amountCents: 10000 },
        ]);
      });
    });

    it("a re-run that Stripe answers with the same refusal records nothing, again", async () => {
      const refusal = () =>
        vi.fn().mockResolvedValue({
          refunds: [answer("pi_additional_captured", "txn_additional", 3000, "failed"), answer("pi_primary_captured", "txn_primary", 10000, "failed")],
          totalRefundedAmountCents: 13000,
        });
      await applyWith(refusal());
      const { action, recorded } = await applyWith(refusal());

      expect(recorded).toEqual([]);
      expect(action?.status).toBe("failed");
    });
  });

  it("says it recorded the refund only for the intents whose record was written, and queued only a note that was queued (#3635 N4)", async () => {
    const booking = lateCaptureRefundBooking();
    const deps = createDependencies({ bookings: [booking] });
    (deps.recordAndNoteRepairedLateCaptureRefunds as ReturnType<typeof vi.fn>).mockResolvedValue({
      recordFailed: ["pi_primary_captured"],
      awaitingOfficer: [],
      noneNeeded: [],
      doubleRefundSuspected: [],
      noted: [],
      alreadyNoted: ["pi_additional_captured"],
      noteFailed: [],
      byHand: [],
      notInXero: [],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      applyActionKeys: ["late-capture-refund:booking_1:payment_1:13000"],
      dependencies: deps,
      scope: { all: true },
    });
    const action = report.passes
      .flatMap((pass) => pass.bookings.flatMap((bookingReport) => bookingReport.actions))
      .find((item) => item.key === "late-capture-refund:booking_1:payment_1:13000");

    // No note was queued, so the action is not "queued".
    expect(action?.status).toBe("applied");
    expect(action?.resultMessage).toContain(
      "Recorded the refund of pi_additional_captured as the webhook does."
    );
    expect(action?.resultMessage).not.toContain("pi_primary_captured as the webhook does");
    expect(action?.resultMessage).toContain("Could not record the refund of pi_primary_captured");
    expect(action?.resultMessage).toContain(
      "The Xero refund credit note for pi_additional_captured was already raised, so none was queued."
    );
    expect(action?.resultMessage).not.toContain("Queued the Xero refund credit note");
  });

  it("names a suspected double payment the record found, and reports queued only for a queued note (#3635 N4)", async () => {
    const booking = lateCaptureRefundBooking();
    const deps = createDependencies({ bookings: [booking] });
    (deps.recordAndNoteRepairedLateCaptureRefunds as ReturnType<typeof vi.fn>).mockResolvedValue({
      recordFailed: [],
      awaitingOfficer: [],
      noneNeeded: [],
      doubleRefundSuspected: ["pi_primary_captured"],
      noted: ["pi_additional_captured"],
      alreadyNoted: [],
      noteFailed: ["pi_primary_captured"],
      byHand: [],
      notInXero: [],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      applyActionKeys: ["late-capture-refund:booking_1:payment_1:13000"],
      dependencies: deps,
      scope: { all: true },
    });
    const action = report.passes
      .flatMap((pass) => pass.bookings.flatMap((bookingReport) => bookingReport.actions))
      .find((item) => item.key === "late-capture-refund:booking_1:payment_1:13000");

    expect(action?.status).toBe("queued");
    expect(action?.resultMessage).toContain(
      "hand-completed the refund task for pi_primary_captured while this refund ran, so the member may have been paid twice"
    );
    expect(action?.resultMessage).toContain(
      "Queued the Xero refund credit note against the payment's own Xero receipt for pi_additional_captured."
    );
    expect(action?.resultMessage).toContain(
      "Could not queue the Xero refund credit note for pi_primary_captured: raise it by hand in Xero."
    );
  });

  it("never refunds a HELD capture's money through the partial path: the refund is pinned to the unheld one (#3639 delta D1)", async () => {
    // X: an older outstanding capture, 40.00, no task. Y: a newer late capture,
    // 60.00, held by a treasurer-approval task. Newest-first would send the
    // 40.00 against Y.
    const capture = (id: string, pi: string, amountCents: number, day: string) => ({
      id,
      paymentId: "payment_1",
      kind: "PRIMARY",
      source: "STRIPE",
      stripePaymentIntentId: pi,
      amountCents,
      refundedAmountCents: 0,
      status: "SUCCEEDED",
      paymentMethodId: "pm_123",
      reason: null,
      createdAt: new Date(`2026-05-0${day}T00:00:00Z`),
      updatedAt: new Date(`2026-05-0${day}T00:00:00Z`),
    });
    const booking = makeBooking({
      status: "CANCELLED",
      payment: {
        ...makeBooking().payment,
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
        xeroInvoiceId: null,
        xeroInvoiceNumber: null,
        transactions: [
          capture("txn_x", "pi_x", 4000, "1"),
          capture("txn_y", "pi_y_held", 6000, "2"),
        ],
      },
    });
    const deps = createDependencies({
      bookings: [booking],
      lateCaptureApprovalTasks: [
        { bookingId: booking.id, lateCaptureApprovalIntentId: "pi_y_held" },
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      applyActionKeys: ["late-capture-refund:booking_1:payment_1:4000"],
      dependencies: deps,
      scope: { all: true },
    });

    expect(deps.refundPaymentTransactions).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 4000,
        allocation: [{ paymentTransactionId: "txn_x", amountCents: 4000 }],
      })
    );
    const [x, y] = booking.payment.transactions as any[];
    expect(x.refundedAmountCents).toBe(4000);
    // The held capture is untouched, so the treasurer's decision still stands.
    expect(y.refundedAmountCents).toBe(0);
    expect(report.passes[0].bookings[0].actions).toContainEqual(
      expect.objectContaining({ type: "AUTO_REFUND_LATE_CAPTURED_PAYMENT", status: "applied" })
    );
    // And the next scan offers nothing more: the rest is the held capture's.
    const rescan = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });
    expect(
      rescan.passes[0].bookings[0].actions.some(
        (a: any) => a.type === "AUTO_REFUND_LATE_CAPTURED_PAYMENT"
      )
    ).toBe(false);
  });

  it("keeps Xero consistent when a multi-slice late-capture refund fails partway, then notes only the remainder on re-run (#1495)", async () => {
    // Two captured Stripe slices on a cancelled booking with a linked invoice:
    // the newer 6000c slice refunds and records first; the older 7000c slice
    // fails at Stripe on the first attempt. The refund credit note MUST cover
    // the 6000 that actually moved even though the overall action fails, and a
    // later re-run for the 7000 remainder must add a note for exactly 7000 —
    // never re-noting the 6000 and never noting the full 13000.
    // Loosely typed like the rest of this harness: makeBooking's base literal
    // widens transactions to never[] and xeroRefundCreditNoteId to null, which
    // this fixture deliberately populates/mutates.
    const booking: any = makeBooking({
      status: "CANCELLED",
      payment: {
        ...makeBooking().payment,
        amountCents: 13000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
        additionalPaymentIntentId: "pi_newer_slice",
        additionalAmountCents: 6000,
        additionalPaymentStatus: "SUCCEEDED",
        transactions: [
          {
            id: "txn_older",
            paymentId: "payment_1",
            kind: "PRIMARY",
            source: "STRIPE",
            stripePaymentIntentId: "pi_older_slice",
            amountCents: 7000,
            refundedAmountCents: 0,
            status: "SUCCEEDED",
            paymentMethodId: "pm_123",
            reason: null,
            createdAt: new Date("2026-05-01T00:00:00Z"),
            updatedAt: new Date("2026-05-01T00:00:00Z"),
          },
          {
            id: "txn_newer",
            paymentId: "payment_1",
            kind: "ADDITIONAL",
            source: "STRIPE",
            stripePaymentIntentId: "pi_newer_slice",
            amountCents: 6000,
            refundedAmountCents: 0,
            status: "SUCCEEDED",
            paymentMethodId: null,
            reason: "date_change",
            createdAt: new Date("2026-05-02T00:00:00Z"),
            updatedAt: new Date("2026-05-02T00:00:00Z"),
          },
        ],
      },
    });
    // Provide the PRIMARY_INVOICE link so no field/link backfill action fires;
    // the only forced action this run is the late-capture refund.
    const primaryInvoiceLink = {
      id: "link_primary_invoice",
      localModel: "Payment",
      localId: "payment_1",
      xeroObjectType: "INVOICE",
      xeroObjectId: "inv_primary",
      xeroObjectNumber: "INV-001",
      xeroObjectUrl: null,
      role: "PRIMARY_INVOICE",
      active: true,
      metadata: null,
      createdAt: new Date("2026-05-01T00:00:00Z"),
      updatedAt: new Date("2026-05-01T00:00:00Z"),
    };
    const deps = createDependencies({
      bookings: [booking],
      links: [primaryInvoiceLink],
    });

    // Mirror the real system: once a refund credit note is queued for a
    // payment it becomes a resolvable REFUND_CREDIT_NOTE, so the classifier's
    // separate "missing refund credit note" arm stops re-detecting it. Without
    // this the spy would leave the payment note-less forever and that safe arm
    // would re-fire every pass, obscuring the late-capture behavior under test.
    deps.enqueueXeroRefundCreditNoteOperation = vi
      .fn()
      .mockImplementation(async () => {
        booking.payment.xeroRefundCreditNoteId = "cn_refund";
        return { queueOperationId: "queue_refund_credit", message: "queued" };
      });

    // Fail the older slice at Stripe on the first attempt (after the newer
    // slice has refunded and recorded); succeed on the re-run.
    let failOlderSlice = true;
    deps.refundPaymentTransactions = vi
      .fn()
      .mockImplementation(async ({ amountCents }: { amountCents: number }) => {
        const refundable = [...(booking.payment.transactions ?? [])]
          .filter((transaction: any) =>
            isCapturedTransactionStatus(transaction.status)
          )
          .filter(
            (transaction: any) =>
              transaction.amountCents - transaction.refundedAmountCents > 0
          )
          .sort(
            (left: any, right: any) =>
              new Date(right.createdAt).getTime() -
              new Date(left.createdAt).getTime()
          );

        const refunds: Array<{
          paymentIntentId: string;
          refundId: string;
          amountCents: number;
        }> = [];
        let completedRefundCents = 0;
        let remainingAmountCents = amountCents;

        for (const transaction of refundable) {
          if (remainingAmountCents <= 0) {
            break;
          }
          if (transaction.id === "txn_older" && failOlderSlice) {
            // The already-refunded newer slice is carried on the error so the
            // repair can note exactly what moved (#1097 PartialRefundError).
            throw new PartialRefundError({
              format: CLUB_FORMAT_TEST,
              completedRefundCents,
              refunds,
              cause: new Error("card_declined"),
            });
          }
          const sliceAmountCents = Math.min(
            remainingAmountCents,
            transaction.amountCents - transaction.refundedAmountCents
          );
          transaction.refundedAmountCents += sliceAmountCents;
          transaction.status =
            transaction.refundedAmountCents >= transaction.amountCents
              ? "REFUNDED"
              : "PARTIALLY_REFUNDED";
          refunds.push({
            paymentIntentId: transaction.stripePaymentIntentId,
            refundId: `re_${transaction.stripePaymentIntentId}`,
            amountCents: sliceAmountCents,
          });
          completedRefundCents += sliceAmountCents;
          remainingAmountCents -= sliceAmountCents;
        }

        if (remainingAmountCents > 0) {
          throw new Error("Refund amount exceeds captured Stripe payments");
        }
        recomputePaymentSummary(booking.payment);
        return { refunds, totalRefundedAmountCents: amountCents };
      });

    // First run: force the full 13000 late-capture refund. The older slice
    // fails, so the action fails — but the 6000 that refunded must still be
    // recorded and noted (#3635 C2: per capture, never payment-wide).
    const firstReport = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      applyActionKeys: ["late-capture-refund:booking_1:payment_1:13000"],
      dependencies: deps,
      scope: { all: true },
    });

    expect(deps.refundPaymentTransactions).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "payment_1", amountCents: 13000 })
    );
    expect(deps.recordAndNoteRepairedLateCaptureRefunds).toHaveBeenCalledWith({
      bookingId: "booking_1",
      paymentId: "payment_1",
      refunds: [
        { paymentIntentId: "pi_newer_slice", refundId: "re_pi_newer_slice", amountCents: 6000 },
      ],
      format: CLUB_FORMAT_TEST,
    });

    const firstRunActions = firstReport.passes.flatMap((pass) =>
      pass.bookings.flatMap((bookingReport) => bookingReport.actions)
    );
    const failedLateCapture = firstRunActions.find(
      (action) => action.key === "late-capture-refund:booking_1:payment_1:13000"
    );
    expect(failedLateCapture?.status).toBe("failed");

    // Re-run after the older slice recovers: the outstanding amount is now only
    // 7000, so the operator forces the remainder key.
    failOlderSlice = false;
    const secondReport = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      applyActionKeys: ["late-capture-refund:booking_1:payment_1:7000"],
      dependencies: deps,
      scope: { all: true },
    });

    expect(deps.refundPaymentTransactions).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "payment_1", amountCents: 7000 })
    );
    // Each capture is recorded and noted once: the completed 6000 slice, then
    // the 7000 remainder, and never the full 13000 (#3635 C2).
    const recorded = (
      deps.recordAndNoteRepairedLateCaptureRefunds as ReturnType<typeof vi.fn>
    ).mock.calls.map(([args]) =>
      (args as { refunds: { paymentIntentId: string; amountCents: number }[] }).refunds.map(
        (refund) => [refund.paymentIntentId, refund.amountCents]
      )
    );
    expect(recorded).toEqual([[["pi_newer_slice", 6000]], [["pi_older_slice", 7000]]]);
    // The late-capture arm's payment-wide note, which named the cleared
    // invoice, is never raised for either slice. (The classifier's separate
    // missing-refund-note arm may still ask for the payment's whole refunded
    // total; the real enqueue caps that at the note-eligible cash, which
    // leaves a recorded late capture out.)
    expect(
      (deps.enqueueXeroRefundCreditNoteOperation as ReturnType<typeof vi.fn>).mock.calls.filter(
        (call) => call[0] === "payment_1" && (call[1] === 6000 || call[1] === 7000)
      )
    ).toEqual([]);

    // The remainder refund succeeded and the payment is fully refunded.
    expect(booking.payment.status).toBe("REFUNDED");
    expect(secondReport.summary.bookingsWithFindings).toBe(0);
  });

  // #2868. The report header is how an operator checks they swept what they
  // meant to, so it has to echo their answer, not a re-derivation of it. It
  // used to run the scope's local-midnight `Date` back through
  // `formatDateOnly` — the canonical DATE-ONLY encoder, which its own docblock
  // says is not for an instant — so under the `TZ=Pacific/Auckland` server pin
  // a sweep asked for 1-31 July printed `from=2026-06-30, to=2026-07-30`,
  // agreeing with the equally wrong window it was actually running.
  it("echoes the operator's own --from/--to days in the report scope", async () => {
    const deps = createDependencies({ bookings: [] });

    const report = await withTimeZoneAsync("Pacific/Auckland", () =>
      runBookingXeroRepair(CLUB_FORMAT_TEST, {
        dependencies: deps,
        scope: { from: "2026-07-01", to: "2026-07-31" },
      })
    );

    expect(report.scope.from).toBe("2026-07-01");
    expect(report.scope.to).toBe("2026-07-31");
    expect(report.scope.all).toBe(false);
    expect(formatBookingXeroRepairHumanSummary(report)).toContain(
      "Scope: booking=all, from=2026-07-01, to=2026-07-31"
    );
  });
});

/**
 * #3187 (epic #2797): THE REPAIR TOOL AND A BOOKING EDIT PRICED BY A FINANCIAL
 * REVIEW.
 *
 * A parked edit commits its structural change and leaves the money unresolved,
 * so the `BookingModification` row it writes carries `priceDiffCents: 0` and
 * `changeFeeCents: 0` BY CONSTRUCTION. The settled amount lives on the review
 * tasks. The supplementary-invoice arm gated on the modification row's net, so
 * for exactly the bookings this epic creates the arm never ran.
 *
 * Widening the gate alone would have been worse than the silence, and the
 * harness above is what proves it: the queued action is built from the same
 * numbers the gate reads, so an action carrying a net of 0 is refused by the
 * enqueue's net guard. That is a CRITICAL finding, marked safe to auto-apply,
 * whose action does nothing.
 */
describe("runBookingXeroRepair - booking edits priced by a financial review (#3187)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** The `BookingModification` a parked edit writes: zero on both components. */
  function parkedModification(overrides: Record<string, unknown> = {}) {
    return {
      id: "mod_parked",
      bookingId: "booking_1",
      modificationType: "GUEST_REMOVE",
      priceDiffCents: 0,
      changeFeeCents: 0,
      createdAt: new Date("2026-05-02T00:00:00Z"),
      ...overrides,
    };
  }

  /** A stored `reviewContext`, as `parseEditFinancialReviewContext` requires it. */
  function reviewContext(overrides: Record<string, unknown> = {}) {
    return {
      version: 1,
      occurrence: {
        bookingId: "booking_1",
        bookingGuestId: "guest_1",
        cause: "NO_STORED_NIGHT_PRICES",
        surrenderedNightDates: ["2026-06-10"],
        addedNightDates: [],
        storedEvidence: { guestTotalCents: null, nightPrices: [] },
      },
      guestMemberId: "member_1",
      bookingCheckIn: "2026-06-10",
      bookingCheckOut: "2026-06-12",
      bookingModificationId: "mod_parked",
      ...overrides,
    };
  }

  /** One COMPLETED review task settled as money owed to the club. */
  function settledShare(overrides: Record<string, unknown> = {}) {
    return {
      id: "task_1",
      bookingId: "booking_1",
      amountCents: 4000,
      reviewContext: reviewContext(),
      ...overrides,
    };
  }

  /**
   * The combined `ADDITIONAL` charge request an edit's settled review shares
   * mint - one row per EDIT, never one per share (#3170), which is why the
   * repair tool can read this edit's payment state off a single row.
   */
  function reviewChargeTransaction(overrides: Record<string, unknown> = {}) {
    return {
      id: "txn_review",
      paymentId: "payment_1",
      kind: "ADDITIONAL",
      source: "STRIPE",
      stripePaymentIntentId: "pi_review",
      amountCents: 4000,
      refundedAmountCents: 0,
      status: "PENDING",
      paymentMethodId: "pm_123",
      reason: "edit_financial_review_charge_mod_parked",
      createdAt: new Date("2026-05-02T01:00:00Z"),
      updatedAt: new Date("2026-05-02T01:00:00Z"),
      ...overrides,
    };
  }

  /** A parked edit whose payment carries exactly that one charge request. */
  function bookingWithReviewCharge(overrides: Record<string, unknown> = {}) {
    const basePayment = makeBooking().payment;
    return makeBooking({
      modifications: [parkedModification()],
      payment: {
        ...basePayment,
        transactions: [reviewChargeTransaction(overrides)],
      },
    });
  }

  /** The recovery row a FAILED intent mint leaves behind (#3170). */
  function intentMintRecovery(overrides: Record<string, unknown> = {}) {
    return {
      bookingId: "booking_1",
      idempotencyKey:
        "edit_financial_review_additional_intent_recovery_mod_parked",
      status: "PENDING",
      ...overrides,
    };
  }

  function supplementaryLink(amountCents: number | null) {
    return {
      id: "link_supp",
      localModel: "BookingModification",
      localId: "mod_parked",
      xeroObjectType: "INVOICE",
      xeroObjectId: "inv_supp",
      xeroObjectNumber: "INV-SUPP",
      xeroObjectUrl: null,
      role: "SUPPLEMENTARY_INVOICE",
      active: true,
      metadata: amountCents === null ? null : { amountCents },
      createdAt: new Date("2026-05-03T00:00:00Z"),
      updatedAt: new Date("2026-05-03T00:00:00Z"),
    };
  }

  /**
   * Every code this arm can raise about an edit's supplementary invoice.
   *
   * The controls assert on THIS set rather than on "no findings at all": the
   * shared `makeBooking` fixture leaves the payment's PRIMARY_INVOICE link
   * unbacked, so an unrelated `XERO_LINK_MISMATCH` is always present and
   * asserting emptiness would make a control pass or fail for the wrong reason.
   */
  const SUPPLEMENTARY_INVOICE_FINDING_CODES = [
    "MISSING_SUPPLEMENTARY_INVOICE",
    "XERO_AMOUNT_MISMATCH",
    "BLOCKED_BY_XERO_OPERATION",
  ];

  function supplementaryFindingCodes(report: {
    passes: { bookings: { findings: { code: string }[] }[] }[];
  }) {
    return report.passes[0].bookings[0].findings
      .map((finding) => finding.code)
      .filter((code) => SUPPLEMENTARY_INVOICE_FINDING_CODES.includes(code));
  }

  it("finds a review-priced edit whose supplementary invoice is missing, and QUEUES it for the settled total", async () => {
    const booking = makeBooking({ modifications: [parkedModification()] });
    const deps = createDependencies({
      bookings: [booking],
      // Two shares on ONE edit, which is the shape #3170's owner decision
      // created: they contribute to a single request for the combined total.
      editReviewChargeShares: [
        settledShare({ id: "task_1", amountCents: 4000 }),
        settledShare({ id: "task_2", amountCents: 2000 }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    const finding = report.passes[0].bookings[0].findings.find(
      (candidate) => candidate.code === "MISSING_SUPPLEMENTARY_INVOICE"
    );
    expect(finding).toBeDefined();
    expect(finding?.severity).toBe("critical");
    expect(finding?.details).toMatchObject({
      modificationId: "mod_parked",
      netAmountCents: 6000,
      editReviewChargeCents: 6000,
    });

    // THE POINT OF THE ISSUE: the action must actually run. The harness
    // reproduces the enqueue's net guard, so a payload built from the
    // modification row's own zeros would come back `skipped` with "No
    // supplementary invoice is required".
    const action = report.passes[0].bookings[0].actions.find(
      (candidate) => candidate.type === "QUEUE_SUPPLEMENTARY_INVOICE"
    );
    expect(action?.status).toBe("queued");
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingModificationId: "mod_parked",
        priceDiffCents: 6000,
        changeFeeCents: 0,
      }),
      expect.anything()
    );
  });

  it("raises the repaired invoice UNPAID when the review is collected by internet banking", async () => {
    const booking = makeBooking({ modifications: [parkedModification()] });
    const deps = createDependencies({
      bookings: [booking],
      editReviewChargeShares: [settledShare()],
    });

    await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    // No `ADDITIONAL` charge request exists, so the invoice IS the ask and
    // nothing has been paid. Recording a Stripe payment against it would assert
    // money the club does not hold.
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        recordPayment: false,
        waitForConfirmedAdditionalPayment: false,
      })
    );
  });

  it("records payment on the repaired invoice once the review's card charge has been captured", async () => {
    const booking = bookingWithReviewCharge({ status: "SUCCEEDED" });
    const deps = createDependencies({
      bookings: [booking],
      editReviewChargeShares: [settledShare()],
    });

    await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        recordPayment: true,
        // Already captured, so there is nothing left to wait for. A
        // WAITING_PAYMENT operation queued after its own release has run would
        // never be released.
        waitForConfirmedAdditionalPayment: false,
        paymentIntentId: "pi_review",
      })
    );
  });

  it("parks the repaired invoice on an outstanding review card request instead of pre-recording it", async () => {
    const booking = bookingWithReviewCharge({ status: "PENDING" });
    const deps = createDependencies({
      bookings: [booking],
      editReviewChargeShares: [settledShare()],
    });

    await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        waitForConfirmedAdditionalPayment: true,
        paymentIntentId: "pi_review",
      })
    );
  });

  it("follows the review charge, not a newer Stripe request merely stamped with the edit", async () => {
    const base = bookingWithReviewCharge({ status: "PENDING", insertionSeq: 1 });
    base.payment.transactions.push({
      id: "txn_ordinary",
      paymentId: "payment_1",
      kind: "ADDITIONAL",
      source: "STRIPE",
      stripePaymentIntentId: "pi_ordinary",
      amountCents: 4000,
      refundedAmountCents: 0,
      status: "PENDING",
      paymentMethodId: "pm_123",
      reason: "guest_add",
      withdrawnAt: null,
      bookingModificationId: "mod_parked",
      createdAt: new Date("2026-05-03T00:00:00Z"),
      insertionSeq: 9,
      updatedAt: new Date("2026-05-03T00:00:00Z"),
    } as never);
    const deps = createDependencies({
      bookings: [base],
      editReviewChargeShares: [settledShare()],
    });

    await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, dependencies: deps, scope: { all: true } });

    expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ paymentIntentId: "pi_review", waitForConfirmedAdditionalPayment: true }),
    );
  });

  it("reports a sent supplementary invoice that is SHORT of the settled total, and does not auto-apply it", async () => {
    const booking = makeBooking({ modifications: [parkedModification()] });
    const deps = createDependencies({
      bookings: [booking],
      // The invoice went out billing the FIRST share only - #3170's documented
      // residual, where a share settles after the ask has left the building.
      links: [supplementaryLink(4000)],
      editReviewChargeShares: [
        settledShare({ id: "task_1", amountCents: 4000 }),
        settledShare({ id: "task_2", amountCents: 2000 }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const finding = report.passes[0].bookings[0].findings.find(
      (candidate) => candidate.code === "XERO_AMOUNT_MISMATCH"
    );
    expect(finding).toBeDefined();
    expect(finding?.safeToAutoApply).toBe(false);
    expect(finding?.details).toMatchObject({
      expectedAmountCents: 6000,
      editReviewChargeCents: 6000,
    });
    expect(finding?.details.mismatches).toEqual([
      expect.objectContaining({ amountCents: 4000 }),
    ]);
  });

  it("does NOT record payment when the card took LESS than the settled total - it routes the shortfall to a person", async () => {
    /**
     * The failure this closes, end to end. Two shares, $40 and $20. The first
     * settles and mints a $40 request; the member pays it in the window before
     * the second share syncs, so that sync returns `already-paid` and records
     * the uncollected $20 as an audit row. Both tasks are COMPLETED, so the ask
     * derives to $60 while the ledger row is SUCCEEDED at $40.
     *
     * Deciding `recordPayment` from the row's STATUS alone queued a $60 invoice
     * AND booked a $60 Stripe receipt for it. The club holds $40: the clearing
     * account overstates by $20, the invoice reads paid in full, and the member
     * still owes $20 that nothing chases.
     */
    const booking = bookingWithReviewCharge({
      status: "SUCCEEDED",
      amountCents: 4000,
    });
    const deps = createDependencies({
      bookings: [booking],
      editReviewChargeShares: [
        settledShare({ id: "task_1", amountCents: 4000 }),
        settledShare({ id: "task_2", amountCents: 2000 }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    const finding = report.passes[0].bookings[0].findings.find(
      (candidate) => candidate.code === "MISSING_SUPPLEMENTARY_INVOICE"
    );
    expect(finding?.severity).toBe("manual_review");
    expect(finding?.safeToAutoApply).toBe(false);
    expect(finding?.details).toMatchObject({
      netAmountCents: 6000,
      editReviewChargeCents: 6000,
      capturedAmountCents: 4000,
      editReviewPaymentReason: "capture-short-of-ask",
    });
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).not.toHaveBeenCalled();
  });

  it("raises NOTHING for a review charge an officer WITHDREW (#3528, INV-ADDPAY-040)", async () => {
    /**
     * The withdrawal cancelled the intent, failed the row and stamped it. Read
     * as an ordinary FAILED request with an intent, the plan would queue a
     * fresh supplementary invoice parked WAITING_PAYMENT on a cancelled intent
     * - a held document for a debt that was withdrawn, until the reaper
     * retired it. The withdrawal is the record; the repair pass says nothing.
     */
    const booking = bookingWithReviewCharge({
      status: "FAILED",
      withdrawnAt: new Date("2026-05-04T00:00:00Z"),
    });
    const deps = createDependencies({
      bookings: [booking],
      editReviewChargeShares: [settledShare()],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    expect(supplementaryFindingCodes(report)).toEqual([]);
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).not.toHaveBeenCalled();
  });

  it("CONTROL: the same FAILED request NOT withdrawn still parks an invoice on its intent", async () => {
    const booking = bookingWithReviewCharge({ status: "FAILED", withdrawnAt: null });
    const deps = createDependencies({
      bookings: [booking],
      editReviewChargeShares: [settledShare()],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    expect(supplementaryFindingCodes(report)).toEqual(["MISSING_SUPPLEMENTARY_INVOICE"]);
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
      expect.objectContaining({ bookingModificationId: "mod_parked" }),
      expect.objectContaining({
        waitForConfirmedAdditionalPayment: true,
        paymentIntentId: "pi_review",
      }),
    );
  });

  it("defers when the review's card request was never minted and its recovery is still owed", async () => {
    /**
     * "No charge request row" has TWO causes that look identical in the ledger
     * and need opposite handling: the internet-banking route (raise it unpaid,
     * covered above) and a PaymentIntent mint that failed at the provider. The
     * live settlement queues NOTHING in the second case and leaves it to the
     * recovery replay; a repair run that raised an unpaid invoice there would
     * claim the anchor the replay needs, and nothing would ever mark that
     * invoice paid once the card cleared - the release only touches
     * WAITING_PAYMENT operations, and this one would be COMPLETED.
     */
    const booking = makeBooking({ modifications: [parkedModification()] });
    const deps = createDependencies({
      bookings: [booking],
      editReviewChargeShares: [settledShare()],
      editReviewChargeIntentRecoveries: [intentMintRecovery()],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    const finding = report.passes[0].bookings[0].findings.find(
      (candidate) => candidate.code === "MISSING_SUPPLEMENTARY_INVOICE"
    );
    expect(finding?.severity).toBe("manual_review");
    expect(finding?.safeToAutoApply).toBe(false);
    expect(finding?.details).toMatchObject({
      editReviewPaymentReason: "intent-mint-awaiting-recovery",
    });
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).not.toHaveBeenCalled();
  });

  it("CONTROL: a TERMINALLY FAILED intent recovery does not defer the repair forever", async () => {
    // Nothing will replay a FAILED row, so holding the invoice off it would be
    // permanent silence. The #1491 cancellation arm treats FAILED the same way.
    const booking = makeBooking({ modifications: [parkedModification()] });
    const deps = createDependencies({
      bookings: [booking],
      editReviewChargeShares: [settledShare()],
      editReviewChargeIntentRecoveries: [intentMintRecovery({ status: "FAILED" })],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    const finding = report.passes[0].bookings[0].findings.find(
      (candidate) => candidate.code === "MISSING_SUPPLEMENTARY_INVOICE"
    );
    expect(finding?.severity).toBe("critical");
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ recordPayment: false })
    );
  });

  it("CONTROL: a share raised on one booking cannot price ANOTHER booking's edit", async () => {
    /**
     * The anchor is read out of a stored JSON context, and a context naming a
     * modification on a different booking must contribute to nothing. Summing
     * the sweep's shares globally instead of per booking would let this one row
     * conjure a $50 invoice against booking two, which nobody settled.
     */
    const basePayment = makeBooking().payment;
    const bookingOne = makeBooking({
      modifications: [parkedModification({ id: "mod_parked_1" })],
    });
    const bookingTwo = makeBooking({
      id: "booking_2",
      payment: {
        ...basePayment,
        id: "payment_2",
        xeroInvoiceId: "inv_primary_2",
        xeroInvoiceNumber: "INV-002",
      },
      modifications: [
        parkedModification({ id: "mod_parked_2", bookingId: "booking_2" }),
      ],
    });
    const deps = createDependencies({
      bookings: [bookingOne, bookingTwo],
      editReviewChargeShares: [
        settledShare({
          id: "task_cross",
          bookingId: "booking_1",
          amountCents: 5000,
          reviewContext: reviewContext({
            bookingModificationId: "mod_parked_2",
          }),
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    for (const bookingReport of report.passes[0].bookings) {
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain(
        "MISSING_SUPPLEMENTARY_INVOICE"
      );
    }
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).not.toHaveBeenCalled();
  });

  it("CONTROL: a review that is fully invoiced raises no finding", async () => {
    const booking = makeBooking({ modifications: [parkedModification()] });
    const deps = createDependencies({
      bookings: [booking],
      links: [supplementaryLink(6000)],
      editReviewChargeShares: [
        settledShare({ id: "task_1", amountCents: 4000 }),
        settledShare({ id: "task_2", amountCents: 2000 }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    expect(supplementaryFindingCodes(report)).toEqual([]);
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).not.toHaveBeenCalled();
  });

  it("CONTROL: a parked edit with no settled review share raises no finding", async () => {
    const booking = makeBooking({ modifications: [parkedModification()] });
    const deps = createDependencies({ bookings: [booking] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    expect(supplementaryFindingCodes(report)).toEqual([]);
  });

  it("CONTROL: a share whose stored context names no edit contributes to nothing", async () => {
    const booking = makeBooking({ modifications: [parkedModification()] });
    const deps = createDependencies({
      bookings: [booking],
      editReviewChargeShares: [
        // A raise that had no modification row to point at, and a context
        // written by a shape this parser refuses. Neither may be attributed to
        // some edit anyway - guessing which one is the failure this epic exists
        // to refuse.
        settledShare({
          id: "task_anchorless",
          reviewContext: reviewContext({ bookingModificationId: null }),
        }),
        settledShare({ id: "task_unreadable", reviewContext: { version: 2 } }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    expect(supplementaryFindingCodes(report)).toEqual([]);
  });

  it("releases a repaired invoice it parked on a card the member paid WHILE the sweep was running", async () => {
    /**
     * The window this closes. The plan is decided from the snapshot the loader
     * took when the pass started; the enqueue happens minutes later. A member
     * paying in between fires the webhook's release, which finds no
     * WAITING_PAYMENT operation because none exists yet and does nothing - and
     * then the sweep parks one on a confirmation that has already been and
     * gone. Nothing else ever looks at it: the release runs only from the
     * webhook and the confirm route, and the stale reaper matches only a failed
     * transaction or a 14-day-old row, neither of which a succeeded intent is.
     *
     * The cost of leaving it: the club holds the money with no Xero invoice,
     * and the NEXT run reads the anchor as BLOCKED_BY_XERO_OPERATION at warning
     * severity, "waiting for its additional Stripe payment" - the tool
     * concealing the finding it exists to raise, for a fortnight.
     */
    const booking = bookingWithReviewCharge({ status: "PENDING" });
    // `makeBooking`'s literal leaves `transactions` an empty array, so the
    // element type widens to `never`; the row itself is the fixture above.
    const request: any = booking.payment.transactions[0];
    const deps = createDependencies({
      bookings: [booking],
      editReviewChargeShares: [settledShare()],
      onSupplementaryInvoiceEnqueue: () => {
        request.status = "SUCCEEDED";
      },
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    // Parked, correctly, on what the snapshot said...
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        waitForConfirmedAdditionalPayment: true,
        paymentIntentId: "pi_review",
      })
    );
    // ...and then freed, because by the time it was queued the card had paid.
    expect(
      deps.releaseXeroSupplementaryInvoiceOperationsForPaymentIntent
    ).toHaveBeenCalledWith("pi_review");

    const action = report.passes[0].bookings[0].actions.find(
      (candidate) => candidate.type === "QUEUE_SUPPLEMENTARY_INVOICE"
    );
    expect(action?.status).toBe("queued");
    expect(action?.resultMessage).toContain("released for sending");
  });

  it("CONTROL: an outstanding card request that is STILL outstanding is left parked, not released", async () => {
    // The ordinary arrangement, and the one the release must never touch: the
    // member has not paid, so the invoice waits for the webhook exactly as the
    // live edit path's own does.
    const booking = bookingWithReviewCharge({ status: "PENDING" });
    const deps = createDependencies({
      bookings: [booking],
      editReviewChargeShares: [settledShare()],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ waitForConfirmedAdditionalPayment: true })
    );
    expect(
      deps.releaseXeroSupplementaryInvoiceOperationsForPaymentIntent
    ).not.toHaveBeenCalled();
    const action = report.passes[0].bookings[0].actions.find(
      (candidate) => candidate.type === "QUEUE_SUPPLEMENTARY_INVOICE"
    );
    expect(action?.status).toBe("queued");
  });

  it("does NOT release a mid-sweep capture that came up SHORT of the settled total", async () => {
    /**
     * The same race, with the shortfall behind it: the card took $40 against an
     * ask of $60. Releasing would send the $60 invoice AND book a $60 Stripe
     * receipt for it - the overstatement the classify-time arm already refuses,
     * arriving by a different door. It stays parked and goes to a person.
     */
    const booking = bookingWithReviewCharge({
      status: "PENDING",
      amountCents: 4000,
    });
    // `makeBooking`'s literal leaves `transactions` an empty array, so the
    // element type widens to `never`; the row itself is the fixture above.
    const request: any = booking.payment.transactions[0];
    const deps = createDependencies({
      bookings: [booking],
      editReviewChargeShares: [
        settledShare({ id: "task_1", amountCents: 4000 }),
        settledShare({ id: "task_2", amountCents: 2000 }),
      ],
      onSupplementaryInvoiceEnqueue: () => {
        request.status = "SUCCEEDED";
      },
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    expect(
      deps.releaseXeroSupplementaryInvoiceOperationsForPaymentIntent
    ).not.toHaveBeenCalled();
    const action = report.passes[0].bookings[0].actions.find(
      (candidate) => candidate.type === "QUEUE_SUPPLEMENTARY_INVOICE"
    );
    expect(action?.status).toBe("manual_review");
    // #3533: the sweep's sentence states amounts, not the storage form.
    expect(action?.resultMessage).toContain("$40.00 against an ask of $60.00");
  });

  it("is idempotent: a second run over a repaired review-priced edit finds nothing", async () => {
    const booking = makeBooking({ modifications: [parkedModification()] });
    const state = {
      bookings: [booking],
      links: [] as any[],
      operations: [] as any[],
      editReviewChargeShares: [settledShare({ amountCents: 6000 })],
    };
    const deps = createDependencies(state);

    const firstRun = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });
    expect(firstRun.summary.bookingsWithFindings).toBe(0);
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledTimes(1);

    const secondRun = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });
    expect(secondRun.summary.bookingsWithFindings).toBe(0);
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledTimes(1);
  });
});

/**
 * #3199 (epic #2797): WHICH CAME FIRST, THE PRIMARY INVOICE OR THE EDIT?
 *
 * The supplementary-invoice arm used to ask only "is there a primary invoice
 * now, and is this edit's net positive". A booking whose card cleared but whose
 * primary invoice had not been minted yet - a Xero outage, or the ordinary
 * window between confirmation and the outbox running - gets its edit folded
 * into the primary invoice when that invoice is finally minted, because the
 * mint reads the booking as it then stands. The tool would still offer a
 * one-click supplementary invoice on top: $600 of income and a $50 receivable
 * nobody owes, on a $550 booking.
 *
 * The answer comes from the operation history, and only from there. Both
 * directions are pinned below, along with the two shapes that cannot be
 * answered at all - no successful create row, and a create row with no
 * completion instant - which report for manual review rather than billing.
 */
describe("runBookingXeroRepair - primary invoice vs edit timing (#3199)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** A price increase of +3000 cents, committed on 2 May. */
  function priceIncreaseModification(overrides: Record<string, unknown> = {}) {
    return {
      id: "mod_timing",
      bookingId: "booking_1",
      modificationType: "GUEST_ADD",
      priceDiffCents: 2500,
      changeFeeCents: 500,
      createdAt: new Date("2026-05-02T00:00:00Z"),
      ...overrides,
    };
  }

  function supplementaryInvoiceFinding(report: {
    passes: {
      bookings: {
        findings: {
          code: string;
          severity: string;
          summary: string;
          safeToAutoApply: boolean;
          details: Record<string, unknown>;
        }[];
      }[];
    }[];
  }) {
    return report.passes[0].bookings[0].findings.find(
      (finding) => finding.code === "MISSING_SUPPLEMENTARY_INVOICE"
    );
  }

  it("offers the one-click fix when the primary invoice was raised BEFORE the edit", async () => {
    const booking = makeBooking({ modifications: [priceIncreaseModification()] });
    const deps = createDependencies({
      bookings: [booking],
      operations: [makePrimaryInvoiceCreateOperation()],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const finding = supplementaryInvoiceFinding(report);
    expect(finding?.severity).toBe("critical");
    expect(finding?.safeToAutoApply).toBe(true);
    expect(
      report.passes[0].bookings[0].actions.map((action) => action.type)
    ).toContain("QUEUE_SUPPLEMENTARY_INVOICE");
  });

  it("reports instead of billing when the primary invoice was raised AFTER the edit", async () => {
    const booking = makeBooking({ modifications: [priceIncreaseModification()] });
    const deps = createDependencies({
      bookings: [booking],
      operations: [
        // Minted on 3 May, a day AFTER the edit - so it billed the new total.
        makePrimaryInvoiceCreateOperation({
          startedAt: new Date("2026-05-03T00:00:00Z"),
          completedAt: new Date("2026-05-03T00:00:00Z"),
          createdAt: new Date("2026-05-03T00:00:00Z"),
          updatedAt: new Date("2026-05-03T00:00:00Z"),
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    const finding = supplementaryInvoiceFinding(report);
    expect(finding?.severity).toBe("manual_review");
    expect(finding?.safeToAutoApply).toBe(false);
    expect(finding?.summary).toContain("bill the same money twice");
    expect(finding?.details).toMatchObject({
      modificationId: "mod_timing",
      netAmountCents: 3000,
      primaryInvoiceTiming: "invoice-followed-edit",
      primaryInvoiceRaisedAt: "2026-05-03T00:00:00.000Z",
      primaryInvoiceOperationId: "operation_primary_invoice",
    });

    const actionTypes = report.passes[0].bookings[0].actions.map(
      (action) => action.type
    );
    expect(actionTypes).not.toContain("QUEUE_SUPPLEMENTARY_INVOICE");
    expect(actionTypes).toContain("MARK_MANUAL_REVIEW");
    // `--apply` was on. Reported is not the same as skipped, and neither is the
    // same as billed: nothing was queued at Xero.
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).not.toHaveBeenCalled();
  });

  /**
   * #3980 review R1: an edit that settled against the primary invoice (it read
   * no invoice link, so it is marked) expects no document of its own - what the
   * primary invoice missed of it is the create's gap check's. Neither a
   * supplementary invoice nor "that invoice already bills it" advice.
   */
  const MARKED = {
    newData: {
      primaryInvoiceSettlement: {
        settledAgainstPrimaryInvoice: true,
        refundAmountCents: 0,
        accountCreditAmountCents: 0,
        appliedCreditGivenBackCents: 0,
        unpaidAskOffsetCents: 0,
      },
    },
  };

  it.each([
    ["before", new Date("2026-05-01T00:00:00Z")],
    ["after", new Date("2026-05-03T00:00:00Z")],
  ])("MUTATION #3980: a marked increase expects no supplementary invoice of its own, invoice raised %s it", async (_when, raisedAt) => {
    const booking = makeBooking({ modifications: [priceIncreaseModification(MARKED)] });
    const deps = createDependencies({
      bookings: [booking],
      operations: [
        makePrimaryInvoiceCreateOperation({ startedAt: raisedAt, completedAt: raisedAt, createdAt: raisedAt, updatedAt: raisedAt }),
      ],
    });
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, dependencies: deps, scope: { all: true } });
    expect(supplementaryInvoiceFinding(report)).toBeUndefined();
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).not.toHaveBeenCalled();
  });

  it("MUTATION #3980: a marked reduction expects no modification credit note of its own", async () => {
    const booking = makeBooking({
      modifications: [
        {
          id: "mod_marked_reduction",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -3000,
          changeFeeCents: 0,
          createdAt: new Date("2026-05-02T00:00:00Z"),
          ...MARKED,
        },
      ],
    });
    const deps = createDependencies({ bookings: [booking], operations: [makePrimaryInvoiceCreateOperation()] });
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, dependencies: deps, scope: { all: true } });
    expect(
      report.passes[0].bookings[0].findings.find((finding) => finding.code === "MISSING_MODIFICATION_CREDIT_NOTE"),
    ).toBeUndefined();
  });

  it("reports when NO operation row says the primary invoice was ever raised", async () => {
    const booking = makeBooking({ modifications: [priceIncreaseModification()] });
    const deps = createDependencies({ bookings: [booking] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    const finding = supplementaryInvoiceFinding(report);
    expect(finding?.severity).toBe("manual_review");
    expect(finding?.details).toMatchObject({
      primaryInvoiceTiming: "unknown",
      primaryInvoiceTimingReason: "no-successful-create-operation",
    });
    expect(
      report.passes[0].bookings[0].actions.map((action) => action.type)
    ).not.toContain("QUEUE_SUPPLEMENTARY_INVOICE");
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).not.toHaveBeenCalled();
  });

  it("reports when the create row carries no completion instant", async () => {
    const booking = makeBooking({ modifications: [priceIncreaseModification()] });
    const deps = createDependencies({
      bookings: [booking],
      operations: [makePrimaryInvoiceCreateOperation({ completedAt: null })],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    expect(supplementaryInvoiceFinding(report)?.details).toMatchObject({
      primaryInvoiceTiming: "unknown",
      primaryInvoiceTimingReason: "no-completion-timestamp",
    });
  });

  it("does not read ANOTHER invoice's create row as this one's", async () => {
    const booking = makeBooking({ modifications: [priceIncreaseModification()] });
    const deps = createDependencies({
      bookings: [booking],
      operations: [
        // A different Xero invoice on the same payment - an entrance fee, say.
        // It says nothing about when THIS booking's invoice was raised.
        makePrimaryInvoiceCreateOperation({
          id: "operation_other_invoice",
          xeroObjectId: "inv_other",
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    expect(supplementaryInvoiceFinding(report)?.details).toMatchObject({
      primaryInvoiceTiming: "unknown",
      primaryInvoiceTimingReason: "no-successful-create-operation",
    });
  });

  it("treats a same-instant raise as unproven rather than as invoice-first", async () => {
    const booking = makeBooking({ modifications: [priceIncreaseModification()] });
    const deps = createDependencies({
      bookings: [booking],
      operations: [
        makePrimaryInvoiceCreateOperation({
          completedAt: new Date("2026-05-02T00:00:00Z"),
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    expect(supplementaryInvoiceFinding(report)?.details).toMatchObject({
      primaryInvoiceTiming: "invoice-followed-edit",
    });
  });

  it("takes the EARLIEST completion, so a later re-assert cannot flip the answer", async () => {
    const booking = makeBooking({ modifications: [priceIncreaseModification()] });
    const deps = createDependencies({
      bookings: [booking],
      operations: [
        // `createXeroInvoiceForBooking` closes a re-driven operation SUCCEEDED
        // against the invoice that already exists, so a booking can carry a
        // SECOND successful create row for one invoice whenever the re-drive
        // was enqueued as a fresh operation. The mint is the earlier one.
        // (When the re-drive instead claims the ORIGINAL row - an operator
        // retry - there is no second row and no earlier instant left; that
        // case is pinned separately below.)
        makePrimaryInvoiceCreateOperation({
          id: "operation_primary_invoice_reassert",
          responsePayload: {
            skipped: true,
            reason: "Invoice already exists for this payment; link re-asserted.",
          },
          startedAt: new Date("2026-06-01T00:00:00Z"),
          completedAt: new Date("2026-06-01T00:00:00Z"),
          createdAt: new Date("2026-06-01T00:00:00Z"),
          updatedAt: new Date("2026-06-01T00:00:00Z"),
        }),
        makePrimaryInvoiceCreateOperation(),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    expect(supplementaryInvoiceFinding(report)?.severity).toBe("critical");
    expect(
      report.passes[0].bookings[0].actions.map((action) => action.type)
    ).toContain("QUEUE_SUPPLEMENTARY_INVOICE");
  });

  /**
   * THE BOUNDARY THIS GATE TURNS ON, guarded from the other side.
   *
   * A parked edit THAT ADDED NO GUEST leaves nothing on the booking for a later
   * primary invoice to bill: its money is on the review tasks, its stored
   * totals do not move, and the primary invoice bills guest-night lines and a
   * promo adjustment - nothing else. Note the qualifier, which the first
   * version of this test did not have: an added guest IS written onto the
   * booking at a real price even on a parked edit, so that shape is at risk and
   * is pinned by the two tests below. This one is the other side of the same
   * boundary.
   *
   * If the gate is ever widened to read the expected ask instead, this test
   * fails: every review-priced finding on a booking with no operation history
   * would become manual review, and #3187's whole point - that these bookings
   * get a one-click repair - would be undone silently.
   */
  it("CONTROL: a review-priced ask that added no guest is unaffected, even with no operation history at all", async () => {
    const booking = makeBooking({
      modifications: [
        priceIncreaseModification({
          id: "mod_parked_timing",
          priceDiffCents: 0,
          changeFeeCents: 0,
        }),
      ],
    });
    const deps = createDependencies({
      bookings: [booking],
      editReviewChargeShares: [
        {
          id: "task_timing",
          bookingId: "booking_1",
          amountCents: 6000,
          reviewContext: {
            version: 1,
            occurrence: {
              bookingId: "booking_1",
              bookingGuestId: "guest_1",
              cause: "NO_STORED_NIGHT_PRICES",
              surrenderedNightDates: ["2026-06-10"],
              addedNightDates: [],
              storedEvidence: { guestTotalCents: null, nightPrices: [] },
            },
            guestMemberId: "member_1",
            bookingCheckIn: "2026-06-10",
            bookingCheckOut: "2026-06-12",
            bookingModificationId: "mod_parked_timing",
          },
        },
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const finding = supplementaryInvoiceFinding(report);
    expect(finding?.severity).toBe("critical");
    expect(finding?.details).not.toHaveProperty("primaryInvoiceTiming");
    expect(
      report.passes[0].bookings[0].actions.map((action) => action.type)
    ).toContain("QUEUE_SUPPLEMENTARY_INVOICE");
  });

  /**
   * A PARKED EDIT THAT ADDED A GUEST - the live double-bill this gate missed
   * on its first pass (#3199 fix round).
   *
   * The edit's own row nets ZERO, because parking puts the money on the review
   * tasks. But an added guest is still written onto the booking with a real
   * `priceCents` and real priced nights - a guest who did not exist before can
   * always be priced at the current rate - and the primary invoice bills
   * `booking.guests[]`, not `booking.finalPriceCents`. So a primary invoice
   * minted AFTER this edit bills the added guest; the officer pricing the
   * review is told that amount "has not been charged" and includes it; and the
   * supplementary invoice then bills it a second time.
   *
   * Gating on the modification row's net alone read this as "nothing at risk"
   * and handed it a critical, auto-appliable one-click fix.
   */
  function parkedGuestAddModification(overrides: Record<string, unknown> = {}) {
    return priceIncreaseModification({
      id: "mod_parked_guest_add",
      modificationType: "BATCH_MODIFY",
      priceDiffCents: 0,
      changeFeeCents: 0,
      newData: {
        checkIn: "2026-06-10",
        checkOut: "2026-06-12",
        guestCount: 2,
        addedGuests: [{ firstName: "Bob", lastName: "Newcomer" }],
      },
      ...overrides,
    });
  }

  function parkedGuestAddShare() {
    return {
      id: "task_parked_guest_add",
      bookingId: "booking_1",
      amountCents: 15000,
      reviewContext: {
        version: 1,
        occurrence: {
          bookingId: "booking_1",
          bookingGuestId: "guest_1",
          cause: "NO_STORED_NIGHT_PRICES",
          surrenderedNightDates: ["2026-06-10"],
          addedNightDates: [],
          storedEvidence: { guestTotalCents: null, nightPrices: [] },
        },
        guestMemberId: "member_1",
        bookingCheckIn: "2026-06-10",
        bookingCheckOut: "2026-06-12",
        bookingModificationId: "mod_parked_guest_add",
      },
    };
  }

  it("reports instead of billing when a PARKED edit added a guest and the primary invoice was raised after it", async () => {
    const booking = makeBooking({
      modifications: [parkedGuestAddModification()],
    });
    const deps = createDependencies({
      bookings: [booking],
      editReviewChargeShares: [parkedGuestAddShare()],
      operations: [
        // Minted on 3 May, a day AFTER the edit - so it already billed the
        // added guest at their real price.
        makePrimaryInvoiceCreateOperation({
          startedAt: new Date("2026-05-03T00:00:00Z"),
          completedAt: new Date("2026-05-03T00:00:00Z"),
          createdAt: new Date("2026-05-03T00:00:00Z"),
          updatedAt: new Date("2026-05-03T00:00:00Z"),
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    const finding = supplementaryInvoiceFinding(report);
    expect(finding?.severity).toBe("manual_review");
    expect(finding?.safeToAutoApply).toBe(false);
    expect(finding?.details).toMatchObject({
      modificationId: "mod_parked_guest_add",
      primaryInvoiceTiming: "invoice-followed-edit",
      addedGuestCount: 1,
    });

    const actionTypes = report.passes[0].bookings[0].actions.map(
      (action) => action.type
    );
    expect(actionTypes).not.toContain("QUEUE_SUPPLEMENTARY_INVOICE");
    expect(actionTypes).toContain("MARK_MANUAL_REVIEW");
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).not.toHaveBeenCalled();
  });

  it("still offers the one-click fix when a PARKED edit added a guest AFTER the primary invoice went out", async () => {
    const booking = makeBooking({
      modifications: [parkedGuestAddModification()],
    });
    const deps = createDependencies({
      bookings: [booking],
      editReviewChargeShares: [parkedGuestAddShare()],
      // Invoice on 1 May, edit on 2 May: the added guest is genuinely unbilled.
      operations: [makePrimaryInvoiceCreateOperation()],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    const finding = supplementaryInvoiceFinding(report);
    expect(finding?.severity).toBe("critical");
    expect(finding?.details).not.toHaveProperty("primaryInvoiceTiming");
    expect(
      report.passes[0].bookings[0].actions.map((action) => action.type)
    ).toContain("QUEUE_SUPPLEMENTARY_INVOICE");
  });

  it("reports a parked guest-adding edit with no operation history rather than billing it", async () => {
    const booking = makeBooking({
      modifications: [parkedGuestAddModification()],
    });
    const deps = createDependencies({
      bookings: [booking],
      editReviewChargeShares: [parkedGuestAddShare()],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    expect(supplementaryInvoiceFinding(report)?.details).toMatchObject({
      primaryInvoiceTiming: "unknown",
      primaryInvoiceTimingReason: "no-successful-create-operation",
      addedGuestCount: 1,
    });
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).not.toHaveBeenCalled();
  });

  /**
   * A RE-ASSERT IS NOT A MINT (#3199 fix round).
   *
   * An operator retry claims the operation row ITSELF (`FAILED|PARTIAL ->
   * RUNNING`) - a retry this very tool offers as `RETRY_XERO_OPERATION` - and
   * when `createXeroInvoiceForBooking` finds the invoice already there it
   * closes that SAME row SUCCEEDED with `{ skipped: true }`, rewriting
   * `completedAt`. There is no earlier row left for "earliest wins" to find.
   *
   * The tool must not then state POSITIVELY that a supplementary invoice would
   * double-bill: the invoice really was raised first and the money really is
   * owed. "Cannot be established" is the honest answer, and it is the one that
   * sends an officer to look.
   */
  function reAssertedCompletion(overrides: Record<string, unknown> = {}) {
    return makePrimaryInvoiceCreateOperation({
      status: "SUCCEEDED",
      responsePayload: {
        skipped: true,
        reason: "Invoice already exists for this payment; link re-asserted.",
      },
      ...overrides,
    });
  }

  it("will not claim the invoice followed the edit when the only completion is a later re-assert", async () => {
    const booking = makeBooking({ modifications: [priceIncreaseModification()] });
    const deps = createDependencies({
      bookings: [booking],
      operations: [
        // Minted 1 May, retried 10 May: the retry rewrote completedAt on the
        // one and only row this invoice has.
        reAssertedCompletion({
          startedAt: new Date("2026-05-10T00:00:00Z"),
          completedAt: new Date("2026-05-10T00:00:00Z"),
          updatedAt: new Date("2026-05-10T00:00:00Z"),
        }),
      ],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      apply: true,
      dependencies: deps,
      scope: { all: true },
    });

    const finding = supplementaryInvoiceFinding(report);
    expect(finding?.severity).toBe("manual_review");
    expect(finding?.details).toMatchObject({
      primaryInvoiceTiming: "unknown",
      primaryInvoiceTimingReason: "only-re-asserted-completion",
    });
    // The false statement this replaces.
    expect(finding?.summary).not.toContain("bill the same money twice");
    expect(deps.enqueueXeroSupplementaryInvoiceOperation).not.toHaveBeenCalled();
  });

  it("still reads a re-assert that lands BEFORE the edit as proof the invoice came first", async () => {
    const booking = makeBooking({ modifications: [priceIncreaseModification()] });
    const deps = createDependencies({
      bookings: [booking],
      // An upper bound before the edit still bounds the mint before the edit.
      operations: [reAssertedCompletion()],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });

    expect(supplementaryInvoiceFinding(report)?.severity).toBe("critical");
    expect(
      report.passes[0].bookings[0].actions.map((action) => action.type)
    ).toContain("QUEUE_SUPPLEMENTARY_INVOICE");
  });
});

/**
 * #3635 (owner decision 28 Sep 2026, `INV-INT-025`): "Every repair path treats
 * a manually resolved operation as done and never offers to re-run it."
 *
 * Every arm that offers `REQUEUE_XERO_OPERATION` (auto-applied) is driven here
 * twice from ONE fixture: unresolved, the control, which must offer the retry;
 * and resolved in Xero, which must offer no retry, queue no rival document,
 * and report the officer's operation only as the info-level, action-free
 * RESOLVED_IN_XERO_BY_OFFICER finding (orchestrator decision 2) - the PARTIAL
 * clearing note too, whose note exists but whose allocation the officer made
 * by hand (#4763; before, it was not reported).
 */
describe("the missing-refund-note arm asks only for what a note may answer (#3635)", () => {
  const cancelledRefunded = () =>
    makeBooking({
      status: "CANCELLED",
      payment: {
        ...makeBooking().payment,
        source: "STRIPE",
        refundedAmountCents: 10000,
        status: "REFUNDED",
        transactions: [
          {
            id: "txn_late",
            paymentId: "payment_1",
            kind: "PRIMARY",
            source: "STRIPE",
            stripePaymentIntentId: "pi_late",
            amountCents: 10000,
            refundedAmountCents: 10000,
            status: "REFUNDED",
            paymentMethodId: "pm_123",
            reason: null,
            createdAt: new Date("2026-05-01T00:00:00Z"),
            updatedAt: new Date("2026-05-01T00:00:00Z"),
          },
        ],
      },
    });
  const classify = async (uncoveredCents: number) => {
    const deps = createDependencies({ bookings: [cancelledRefunded()] });
    deps.readRefundCreditNoteGap = vi.fn().mockResolvedValue(refundCreditNoteGap({
      cashRefundCents: uncoveredCents,
      coveredCents: 0,
      resolvedInXeroCents: 0,
      uncoveredCents,
      paidAnotherWayUncoveredCents: 0,
      unreadableResolvedOperationIds: [],
    }));
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: deps,
      scope: { all: true },
    });
    return { deps, booking: report.passes[0].bookings[0] };
  };

  it("raises no recurring critical finding for a refund of a late capture Xero never received", async () => {
    // The gap reader leaves that refund out of the note-eligible cash.
    const { deps, booking } = await classify(0);
    expect(deps.readRefundCreditNoteGap).toHaveBeenCalledWith({
      id: "payment_1",
      bookingId: "booking_1",
      refundedAmountCents: 10000,
    });
    expect(booking.findings.map((finding) => finding.code)).not.toContain(
      "CANCELLED_BOOKING_OPEN_INVOICE"
    );
    expect(booking.actions.map((action) => action.type)).not.toContain(
      "QUEUE_REFUND_CREDIT_NOTE"
    );
  });

  it("asks for exactly the uncovered note-eligible cash, never the raw refunded total", async () => {
    const { booking } = await classify(4000);
    expect(booking.actions).toContainEqual(
      expect.objectContaining({
        type: "QUEUE_REFUND_CREDIT_NOTE",
        key: "queue:refund-credit-note:payment_1:4000",
        payload: { paymentId: "payment_1", refundAmountCents: 4000 },
      })
    );
  });
});

describe("resolved in Xero is done on every repair retry arm (#3635)", () => {
  const RESOLVED_AT = new Date("2026-05-06T00:00:00Z");
  const cancelledCaptured = (paymentOverrides: Record<string, unknown>) =>
    makeBooking({
      status: "CANCELLED",
      payment: {
        ...makeBooking().payment,
        ...paymentOverrides,
        transactions: [
          {
            id: "txn_primary",
            paymentId: "payment_1",
            kind: "PRIMARY",
            source: "STRIPE",
            stripePaymentIntentId: "pi_123",
            amountCents: 10000,
            refundedAmountCents: (paymentOverrides.refundedAmountCents as number) ?? 0,
            status: (paymentOverrides.status as string) ?? "SUCCEEDED",
            paymentMethodId: "pm_123",
            reason: null,
            createdAt: new Date("2026-05-01T00:00:00Z"),
            updatedAt: new Date("2026-05-01T00:00:00Z"),
          },
        ],
      },
    });
  const clearingNoteLink = {
    id: "link_clearing_note",
    localModel: "Booking",
    localId: "booking_1",
    xeroObjectType: "CREDIT_NOTE",
    xeroObjectId: "cn_clear",
    xeroObjectNumber: "CN-9",
    xeroObjectUrl: null,
    role: "MODIFICATION_CREDIT_NOTE",
    active: true,
    metadata: null,
    createdAt: new Date("2026-05-03T00:00:00Z"),
    updatedAt: new Date("2026-05-03T00:00:00Z"),
  };
  const modificationCreditNoteLink = {
    ...clearingNoteLink,
    id: "link_mod_note",
    localModel: "BookingModification",
    localId: "mod_down",
    xeroObjectId: "cn_mod",
    metadata: { amountCents: 3000 },
  };
  const priceDown = {
    id: "mod_down",
    bookingId: "booking_1",
    modificationType: "GUEST_REMOVE",
    priceDiffCents: -3000,
    changeFeeCents: 0,
    createdAt: new Date("2026-05-02T00:00:00Z"),
  };
  const cancelledUnpaid = () =>
    makeBooking({ status: "CANCELLED", payment: { ...makeBooking().payment, status: "FAILED" } });

  const scenarios: Array<{
    arm: string;
    booking: () => any;
    links?: any[];
    extraOperations?: any[];
    failed: Record<string, unknown>;
    rivalActionTypes: string[];
  }> = [
    {
      arm: "primary invoice",
      booking: () =>
        makeBooking({
          status: "PAID",
          payment: { ...makeBooking().payment, xeroInvoiceId: null, xeroInvoiceNumber: null },
        }),
      failed: { localModel: "Payment", localId: "payment_1", entityType: "INVOICE", operationType: "CREATE" },
      rivalActionTypes: ["QUEUE_PRIMARY_INVOICE"],
    },
    {
      arm: "primary invoice date update",
      booking: () =>
        makeBooking({
          checkIn: new Date("2026-05-30T00:00:00Z"),
          checkOut: new Date("2026-05-31T00:00:00Z"),
          modifications: [
            {
              id: "mod_date",
              bookingId: "booking_1",
              modificationType: "DATE_CHANGE",
              previousData: { checkIn: "2026-05-29", checkOut: "2026-05-30" },
              newData: { checkIn: "2026-05-30", checkOut: "2026-05-31" },
              priceDiffCents: 0,
              changeFeeCents: 0,
              createdAt: new Date("2026-05-02T00:00:00Z"),
            },
          ],
        }),
      failed: {
        localModel: "Payment",
        localId: "payment_1",
        entityType: "INVOICE",
        operationType: "UPDATE",
        createdAt: new Date("2026-05-03T00:00:00Z"),
      },
      rivalActionTypes: ["QUEUE_PRIMARY_INVOICE_UPDATE"],
    },
    {
      arm: "supplementary invoice",
      booking: () =>
        makeBooking({
          modifications: [
            {
              id: "mod_up",
              bookingId: "booking_1",
              modificationType: "DATE_CHANGE",
              priceDiffCents: 2500,
              changeFeeCents: 0,
              createdAt: new Date("2026-05-02T00:00:00Z"),
            },
          ],
        }),
      extraOperations: [makePrimaryInvoiceCreateOperation()],
      failed: {
        localModel: "BookingModification",
        localId: "mod_up",
        entityType: "INVOICE",
        operationType: "CREATE",
        requestPayload: {
          queueType: "SUPPLEMENTARY_INVOICE",
          bookingId: "booking_1",
          bookingModificationId: "mod_up",
          priceDiffCents: 2500,
          changeFeeCents: 0,
        },
      },
      rivalActionTypes: ["QUEUE_SUPPLEMENTARY_INVOICE"],
    },
    {
      arm: "modification credit note",
      booking: () => makeBooking({ modifications: [priceDown] }),
      failed: {
        localModel: "BookingModification",
        localId: "mod_down",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        requestPayload: {
          queueType: "MODIFICATION_CREDIT_NOTE",
          bookingId: "booking_1",
          bookingModificationId: "mod_down",
          refundAmountCents: 3000,
        },
      },
      rivalActionTypes: ["QUEUE_MODIFICATION_CREDIT_NOTE"],
    },
    {
      arm: "modification credit note allocation",
      booking: () => makeBooking({ modifications: [priceDown] }),
      links: [modificationCreditNoteLink],
      failed: {
        localModel: "BookingModification",
        localId: "mod_down",
        entityType: "ALLOCATION",
        operationType: "ALLOCATE",
        requestPayload: {
          queueType: "CREDIT_NOTE_ALLOCATION",
          creditNoteId: "cn_mod",
          invoiceId: "inv_primary",
          amountCents: 3000,
          role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
        },
      },
      rivalActionTypes: ["QUEUE_CREDIT_NOTE_ALLOCATION"],
    },
    {
      arm: "cancelled open-invoice clearing note",
      booking: cancelledUnpaid,
      failed: {
        localModel: "Booking",
        localId: "booking_1",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        queueType: "MODIFICATION_CREDIT_NOTE",
        requestPayload: {
          queueType: "MODIFICATION_CREDIT_NOTE",
          bookingId: "booking_1",
          refundAmountCents: 10000,
          clearsUnpaidInvoice: true,
        },
      },
      rivalActionTypes: ["QUEUE_MODIFICATION_CREDIT_NOTE"],
    },
    {
      arm: "cancelled open-invoice PARTIAL clearing note",
      booking: cancelledUnpaid,
      links: [clearingNoteLink],
      failed: {
        localModel: "Booking",
        localId: "booking_1",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        status: "PARTIAL",
        xeroObjectType: "CREDIT_NOTE",
        xeroObjectId: "cn_clear",
        requestPayload: {
          invoiceId: "inv_primary",
          refundAmountCents: 10000,
          clearsUnpaidInvoice: true,
          allocations: [{ invoiceId: "inv_primary", amountCents: 10000 }],
        },
      },
      rivalActionTypes: ["QUEUE_CREDIT_NOTE_ALLOCATION"],
    },
    {
      arm: "cancelled open-invoice clearing allocation",
      booking: cancelledUnpaid,
      links: [clearingNoteLink],
      failed: {
        localModel: "Booking",
        localId: "booking_1",
        entityType: "ALLOCATION",
        operationType: "ALLOCATE",
        requestPayload: {
          queueType: "CREDIT_NOTE_ALLOCATION",
          creditNoteId: "cn_clear",
          invoiceId: "inv_primary",
          amountCents: 10000,
          role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
        },
      },
      rivalActionTypes: ["QUEUE_CREDIT_NOTE_ALLOCATION"],
    },
    {
      arm: "cancelled booking account-credit note",
      booking: () => ({
        ...cancelledCaptured({}),
        creditsFromCancellation: [
          {
            id: "credit_cancel",
            amountCents: 5000,
            type: "CANCELLATION_REFUND",
            description: "Cancellation refund for booking booking_",
            xeroCreditNoteId: null,
            createdAt: new Date("2026-05-03T00:00:00Z"),
          },
        ],
      }),
      failed: {
        localModel: "Payment",
        localId: "payment_1",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        requestPayload: {
          queueType: "ACCOUNT_CREDIT_NOTE",
          paymentId: "payment_1",
          refundAmountCents: 5000,
        },
      },
      rivalActionTypes: ["QUEUE_ACCOUNT_CREDIT_NOTE"],
    },
    {
      arm: "cancelled booking cash-refund credit note",
      booking: () => cancelledCaptured({ refundedAmountCents: 10000, status: "REFUNDED" }),
      failed: {
        localModel: "Payment",
        localId: "payment_1",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        requestPayload: {
          queueType: "REFUND_CREDIT_NOTE",
          paymentId: "payment_1",
          refundAmountCents: 10000,
        },
      },
      rivalActionTypes: ["QUEUE_REFUND_CREDIT_NOTE"],
    },
  ];

  it.each(scenarios)("$arm", async (scenario) => {
    const failedOperation = (manuallyResolvedAt: Date | null) =>
      makeOperation({
        id: "operation_officer",
        status: "FAILED",
        xeroObjectType: null,
        xeroObjectId: null,
        lastErrorMessage: "Xero said no",
        ...scenario.failed,
        manuallyResolvedAt,
      });
    const classify = async (manuallyResolvedAt: Date | null) =>
      (
        await runBookingXeroRepair(CLUB_FORMAT_TEST, {
          dependencies: createDependencies({
            bookings: [scenario.booking()],
            links: [...(scenario.links ?? [])],
            operations: [...(scenario.extraOperations ?? []), failedOperation(manuallyResolvedAt)],
          }),
          scope: { all: true },
        })
      ).passes[0].bookings[0];

    // CONTROL: unresolved, the arm offers the auto-applied retry.
    const control = await classify(null);
    expect(control.actions).toContainEqual(
      expect.objectContaining({
        type: "REQUEUE_XERO_OPERATION",
        key: "retry:operation_officer",
        safeToAutoApply: true,
      })
    );

    const resolved = await classify(RESOLVED_AT);
    const types = resolved.actions.map((action) => action.type);
    expect(types).not.toContain("REQUEUE_XERO_OPERATION");
    for (const rival of scenario.rivalActionTypes) {
      expect(types).not.toContain(rival);
    }
    const aboutTheOfficersOperation = resolved.findings.filter(
      (finding) =>
        (finding.details as Record<string, unknown>)?.operationId === "operation_officer"
    );
    expect(aboutTheOfficersOperation).toEqual([
      expect.objectContaining({
        code: "RESOLVED_IN_XERO_BY_OFFICER",
        severity: "info",
        safeToAutoApply: false,
        actions: [],
        details: expect.objectContaining({ manuallyResolvedAt: RESOLVED_AT }),
      }),
    ]);
  });

  it.each(["PENDING", "RUNNING"])(
    "a %s clearing allocation is reported as blocked, never queued beside",
    async (status) => {
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        dependencies: createDependencies({
          bookings: [cancelledUnpaid()],
          links: [clearingNoteLink],
          operations: [
            makeOperation({
              id: "operation_live_allocation",
              localModel: "Booking",
              localId: "booking_1",
              entityType: "ALLOCATION",
              operationType: "ALLOCATE",
              status,
              xeroObjectType: null,
              xeroObjectId: null,
              requestPayload: {
                queueType: "CREDIT_NOTE_ALLOCATION",
                creditNoteId: "cn_clear",
                invoiceId: "inv_primary",
                amountCents: 10000,
                role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
              },
            }),
          ],
        }),
        scope: { all: true },
      });
      const bookingReport = report.passes[0].bookings[0];
      expect(bookingReport.actions.map((action) => action.type)).not.toContain(
        "QUEUE_CREDIT_NOTE_ALLOCATION"
      );
      expect(bookingReport.findings).toContainEqual(
        expect.objectContaining({
          code: "BLOCKED_BY_XERO_OPERATION",
          safeToAutoApply: false,
          actions: [],
          details: expect.objectContaining({ operationId: "operation_live_allocation" }),
        })
      );
    }
  );

  it("a resolved account-credit note does not answer for a missing refund note (#3635, claims F8)", async () => {
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [cancelledCaptured({ refundedAmountCents: 10000, status: "REFUNDED" })],
        operations: [
          makeOperation({
            id: "operation_account_credit_note",
            localModel: "Payment",
            localId: "payment_1",
            entityType: "CREDIT_NOTE",
            operationType: "CREATE",
            status: "FAILED",
            queueType: "ACCOUNT_CREDIT_NOTE",
            xeroObjectType: null,
            xeroObjectId: null,
            requestPayload: { queueType: "ACCOUNT_CREDIT_NOTE", paymentId: "payment_1" },
            manuallyResolvedAt: RESOLVED_AT,
          }),
        ],
      }),
      scope: { all: true },
    });
    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.actions.map((action) => action.type)).toContain(
      "QUEUE_REFUND_CREDIT_NOTE"
    );
    expect(bookingReport.findings.map((finding) => finding.code)).not.toContain(
      "RESOLVED_IN_XERO_BY_OFFICER"
    );
  });

  it.each([
    { allocationNoteId: "cn_clear", reportsAllocation: true },
    { allocationNoteId: "cn_other", reportsAllocation: false },
    { allocationNoteId: undefined, reportsAllocation: false },
  ])("a resolved clearing note reports an allocation naming $allocationNoteId only when it names this note (#4774)", async ({ allocationNoteId, reportsAllocation }) => {
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [cancelledUnpaid()],
        links: [clearingNoteLink],
        operations: [
          makeOperation({
            id: "operation_resolved_partial_note",
            localModel: "Booking",
            localId: "booking_1",
            entityType: "CREDIT_NOTE",
            operationType: "CREATE",
            status: "PARTIAL",
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: "cn_clear",
            requestPayload: {
              invoiceId: "inv_primary",
              refundAmountCents: 10000,
              clearsUnpaidInvoice: true,
              allocations: [{ invoiceId: "inv_primary", amountCents: 10000 }],
            },
            manuallyResolvedAt: RESOLVED_AT,
          }),
          makeOperation({
            id: "operation_live_allocation",
            localModel: "Booking",
            localId: "booking_1",
            entityType: "ALLOCATION",
            operationType: "ALLOCATE",
            status: "FAILED",
            xeroObjectType: null,
            xeroObjectId: null,
            requestPayload: {
              queueType: "CREDIT_NOTE_ALLOCATION",
              creditNoteId: allocationNoteId,
              invoiceId: "inv_primary",
              amountCents: 10000,
              role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
            },
          }),
        ],
      }),
      scope: { all: true },
    });
    const bookingReport = report.passes[0].bookings[0];
    // #4763: the resolved note row itself is reported, naming the note.
    expect(bookingReport.findings).toContainEqual(
      expect.objectContaining({
        code: "RESOLVED_IN_XERO_BY_OFFICER",
        severity: "info",
        summary:
          "An officer marked this invoice-clearing credit note's operation resolved in Xero: they finished its allocations by hand there, so it is treated as done and is never re-run. Any allocation of this note not linked here was made in Xero; if the resolve was a mistake, allocate the invoices left by hand in Xero so the cancelled unpaid booking's invoice closes.",
        safeToAutoApply: false,
        actions: [],
        details: expect.objectContaining({ creditNoteId: "cn_clear", operationId: "operation_resolved_partial_note" }),
      })
    );
    // Only this note's allocation is report-only beside its resolved row.
    // Other notes' rows (or rows naming no note) belong to their own arms.
    const allocationFindings = bookingReport.findings.filter(
      (finding) => finding.details?.operationId === "operation_live_allocation"
    );
    expect(allocationFindings).toEqual(reportsAllocation ? [
      expect.objectContaining({
        code: "BLOCKED_BY_XERO_OPERATION",
        safeToAutoApply: false,
        actions: [],
      }),
    ] : []);
    const types = bookingReport.actions.map((action) => action.type);
    expect(types).not.toContain("REQUEUE_XERO_OPERATION");
    expect(types).not.toContain("QUEUE_CREDIT_NOTE_ALLOCATION");
  });

  it("a newer live failure is not hidden behind an older resolved one", async () => {
    const booking = makeBooking({
      status: "PAID",
      payment: { ...makeBooking().payment, xeroInvoiceId: null, xeroInvoiceNumber: null },
    });
    const invoiceCreate = (id: string, createdAt: string, manuallyResolvedAt: Date | null) =>
      makeOperation({
        id,
        localModel: "Payment",
        localId: "payment_1",
        entityType: "INVOICE",
        operationType: "CREATE",
        status: "FAILED",
        xeroObjectType: null,
        xeroObjectId: null,
        createdAt: new Date(createdAt),
        manuallyResolvedAt,
      });
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [booking],
        // The resolved row first: the pick used to take the first FAILED row
        // it met, so the live failure behind it was never offered.
        operations: [
          invoiceCreate("operation_old_resolved", "2026-05-02T00:00:00Z", RESOLVED_AT),
          invoiceCreate("operation_new_live", "2026-05-07T00:00:00Z", null),
        ],
      }),
      scope: { all: true },
    });
    const keys = report.passes[0].bookings[0].actions.map((action) => action.key);
    expect(keys).toContain("retry:operation_new_live");
    expect(keys).not.toContain("retry:operation_old_resolved");
  });
});

/**
 * #3827 review F1 (`INV-PAY-118`): a refund request's OWN note is never "the"
 * payment's refund note. Before the fix its succeeded create was a candidate,
 * so the tool proposed (auto-apply) pointing `xeroRefundCreditNoteId` at it -
 * after which the cancellation's note was absorbed as "already linked" - read
 * it as a conflict beside the real note, and hid a missing cancellation note.
 */
describe("a refund request's own note never answers for the payment's refund note (#3827)", () => {
  const cancelledInternetBanking = () =>
    makeBooking({
      status: "CANCELLED",
      payment: {
        ...makeBooking().payment,
        source: "INTERNET_BANKING",
        stripePaymentIntentId: null,
        stripePaymentMethodId: null,
        stripeCustomerId: null,
        refundedAmountCents: 10000,
        status: "REFUNDED",
      },
    });
  const requestNote = (overrides: Record<string, unknown> = {}) =>
    makeOperation({
      id: "operation_request_note",
      localModel: "Payment",
      localId: "payment_1",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      status: "SUCCEEDED",
      queueType: "REFUND_CREDIT_NOTE",
      correlationKey: "payment:payment_1:refund-request-credit-note:rr_1:v1",
      idempotencyKey: "payment:payment_1:refund-request-credit-note:rr_1:v1",
      xeroObjectType: "CREDIT_NOTE",
      xeroObjectId: "cn_request",
      requestPayload: {
        queueType: "REFUND_CREDIT_NOTE",
        refundAmountCents: 3000,
        refundMethod: "internet-banking",
        refundRequestId: "rr_1",
      },
      ...overrides,
    });
  const requestLink = paymentLink({
    id: "link_request_note",
    xeroObjectType: "CREDIT_NOTE",
    xeroObjectId: "cn_request",
    role: "REFUND_REQUEST_CREDIT_NOTE",
    metadata: { amountCents: 3000, refundRequestId: "rr_1" },
  });
  // The request's note may still be read back and settled as itself
  // (`unsettledRefundNoteRows`); no OTHER action may name it.
  const actionsNamingRequestNote = (actions: Array<{ type: string }>) =>
    actions.filter(
      (action) => action.type !== "SETTLE_REFUND_CREDIT_NOTE" && JSON.stringify(action).includes("cn_request")
    );
  // #4215: the request's $30, paid back - read from its completed hand-back, as the inbound recount reads it.
  const paidBack: Array<{ paymentId: string; amountCents: number; refundRequestId?: string }> = [{ paymentId: "payment_1", amountCents: 3000 }];
  const run = async (state: { operations: any[]; links?: any[]; payment?: Record<string, unknown>; requests?: typeof paidBack }) => {
    const booking = cancelledInternetBanking();
    Object.assign(booking.payment, state.payment ?? {});
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [booking],
        links: state.links ?? [requestLink],
        operations: [makePrimaryInvoiceCreateOperation(), ...state.operations],
        paidBackRefundRequests: state.requests ?? paidBack,
      }),
      scope: { all: true },
    });
    return report.passes[0].bookings[0];
  };

  it("proposes nothing for the request's note, and reports the cancellation's note missing for review", async () => {
    const booking = await run({ operations: [requestNote()] });
    expect(booking.actions.map((action) => action.type)).not.toContain(
      "SYNC_PAYMENT_REFUND_CREDIT_NOTE_FIELD"
    );
    expect(actionsNamingRequestNote(booking.actions)).toEqual([]);
    expect(booking.findings.map((finding) => finding.summary)).not.toContain(
      "Refund credit note references conflict across local fields, links, or past operations."
    );
    // Not hidden, and not auto-sized: the refunded total holds the request's
    // refund too, so the cancellation note's amount goes to a person.
    expect(booking.findings).toContainEqual(
      expect.objectContaining({
        code: "MANUAL_REVIEW_REQUIRED",
        summary: expect.stringContaining("missing Xero refund note amount cannot be derived"),
      })
    );
    expect(booking.actions.map((action) => action.type)).not.toContain("QUEUE_REFUND_CREDIT_NOTE");
  });

  it("is no conflict beside the payment's real refund note", async () => {
    const booking = await run({
      operations: [requestNote()],
      payment: { xeroRefundCreditNoteId: "cn_cancel" },
      links: [
        requestLink,
        paymentLink({
          id: "link_cancel_note",
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_cancel",
          role: "REFUND_CREDIT_NOTE",
        }),
      ],
    });
    expect(booking.findings.map((finding) => finding.summary)).not.toContain(
      "Refund credit note references conflict across local fields, links, or past operations."
    );
    expect(booking.actions.map((action) => action.type)).not.toContain(
      "SYNC_PAYMENT_REFUND_CREDIT_NOTE_FIELD"
    );
  });

  it("names a request's row from its key alone when the payload is gone", async () => {
    const booking = await run({ operations: [requestNote({ requestPayload: null })] });
    expect(actionsNamingRequestNote(booking.actions)).toEqual([]);
  });

  // Review F1 at a19beb492: the refunded total net of each request's paid-back
  // cash is what the cancellation's note answers, so an appeal-only refund is
  // no gap. #4215: that cash is the request's completed hand-back, never its note.
  const ambiguousNote = expect.objectContaining({
    code: "MANUAL_REVIEW_REQUIRED",
    summary: expect.stringContaining("missing Xero refund note amount cannot be derived"),
  });

  it("raises nothing when the request's paid-back cash is the whole refunded total", async () => {
    const booking = await run({ operations: [requestNote()], payment: { refundedAmountCents: 3000 } });
    expect(booking.findings).not.toContainEqual(ambiguousNote);
    expect(booking.actions.map((action) => action.type)).not.toContain("QUEUE_REFUND_CREDIT_NOTE");
  });

  // #4231 money lens F1: a request completed before the booking had an
  // invoice queued no note of its own. Netting only the requests' notes, the
  // tool sized the cancellation's note to hold the request's cash too
  // (`INV-PAY-118`), and the inbound recount then counted it twice.
  it("MUTATION (#4215): a request with no note at all - completed before the invoice - still keeps its cash out of the cancellation's note", async () => {
    const appealOnly = await run({ operations: [], links: [], payment: { refundedAmountCents: 3000 } });
    expect(appealOnly.findings).not.toContainEqual(ambiguousNote);
    expect(appealOnly.actions.map((action) => action.type)).not.toContain("QUEUE_REFUND_CREDIT_NOTE");
    // Beside the cancellation's own $70: sized by a person, never a $100 note.
    const beside = await run({ operations: [], links: [] });
    expect(beside.findings).toContainEqual(ambiguousNote);
    expect(beside.actions.map((action) => action.type)).not.toContain("QUEUE_REFUND_CREDIT_NOTE");
  });

  // #4231 lens F2 (`INV-PAY-118`, D-3813-8): the completion queues a request's
  // own note only against an invoice, so a request paid back before the
  // booking had one is credited by nothing else once the invoice exists.
  describe("#4231: a request paid back before the invoice gets its own note queued", () => {
    const requestNoteActions = (actions: Array<{ type: string; payload?: unknown }>) =>
      actions.filter((action) => action.type === "QUEUE_REFUND_REQUEST_CREDIT_NOTE");

    it("MUTATION: offers the request's own note for the cash its completion recorded, keyed by the request - for an officer to confirm", async () => {
      const booking = await run({ operations: [], links: [], payment: { refundedAmountCents: 3000 } });
      expect(requestNoteActions(booking.actions)).toEqual([
        expect.objectContaining({
          key: "queue:refund-request-credit-note:payment_1:rr_1",
          // Lens F1/F2: never auto-applied - a credit raised by hand in Xero is invisible here.
          safeToAutoApply: false,
          payload: { paymentId: "payment_1", refundRequestId: "rr_1", refundAmountCents: 3000 },
        }),
      ]);
      expect(booking.findings).toContainEqual(
        expect.objectContaining({
          code: "REFUND_REQUEST_NOTE_NOT_QUEUED",
          severity: "critical",
          safeToAutoApply: false,
          summary: expect.stringMatching(
            /^First check this booking's invoice in Xero \(INV-001\) for a credit already raised for this request \(\$30\.00\)\. If there is one, nothing more is needed: do not raise another\..*Refund request rr_1 was paid back.*If no credit for the request exists yet, apply this action by its key/,
          ),
          actions: [expect.objectContaining({ key: "queue:refund-request-credit-note:payment_1:rr_1" })],
        }),
      );
      // Never as the cancellation's note.
      expect(booking.actions.map((action) => action.type)).not.toContain("QUEUE_REFUND_CREDIT_NOTE");
    });

    it("MUTATION (lens F1): --apply alone queues nothing; the officer's --apply-action goes through the request's own enqueue, never the payment's refund note", async () => {
      const deps = () => {
        const cancelled = cancelledInternetBanking();
        Object.assign(cancelled.payment, { refundedAmountCents: 3000 });
        return createDependencies({
          bookings: [cancelled],
          links: [],
          operations: [makePrimaryInvoiceCreateOperation()],
          paidBackRefundRequests: paidBack,
        });
      };

      const unconfirmed = deps();
      await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, dependencies: unconfirmed, scope: { all: true } });
      expect(unconfirmed.enqueueXeroRefundRequestCreditNoteOperation).not.toHaveBeenCalled();

      const confirmed = deps();
      await runBookingXeroRepair(CLUB_FORMAT_TEST, {
        apply: true,
        applyActionKeys: ["queue:refund-request-credit-note:payment_1:rr_1"],
        dependencies: confirmed,
        scope: { all: true },
      });
      expect(confirmed.enqueueXeroRefundRequestCreditNoteOperation).toHaveBeenCalledWith({ paymentId: "payment_1", refundRequestId: "rr_1", amountCents: 3000 });
      expect(confirmed.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
    });

    // Lens rounds 2-3: before #4231 the tool, or an officer, could size the
    // cancellation's note to the whole refunded total with the request's cash
    // folded in (a $100 note for $70 of cancellation and the request's $30), and
    // an amount recorded here goes stale once the note is edited in Xero. So any
    // cancellation refund note at all sends the request to a person, with no
    // amount read and no action offered.
    const cancellationNoteOp = (overrides: Record<string, unknown> = {}) =>
      makeOperation({
        id: "operation_cancel_note",
        localModel: "Payment",
        localId: "payment_1",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        status: "SUCCEEDED",
        queueType: "REFUND_CREDIT_NOTE",
        correlationKey: "payment:payment_1:refund-credit-note:v1",
        idempotencyKey: "payment:payment_1:refund-credit-note:v1",
        xeroObjectType: "CREDIT_NOTE",
        xeroObjectId: "cn_cancel",
        requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 7000, refundMethod: "internet-banking" },
        ...overrides,
      });
    const cancellationNoteLink = (overrides: Record<string, unknown> = {}) =>
      paymentLink({ id: "link_cancel_note", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_cancel", role: "REFUND_CREDIT_NOTE", metadata: { amountCents: 7000 }, ...overrides });
    const personChecksXero = expect.objectContaining({
      code: "REFUND_REQUEST_NOTE_NOT_QUEUED",
      severity: "manual_review",
      safeToAutoApply: false,
      summary: expect.stringMatching(
        /^Refund request rr_1 was paid back by bank transfer \(\$30\.00\).*may have a cancellation refund credit note.*may already include the request's \$30\.00\. Two steps, in this order\. First, always compare the cancellation note's lines on this booking's invoice in Xero \(INV-001\) with the cancellation's own refund.*edit the note in place.*never void it\. A note Xero voided, or a create row withdrawn \(CANCELLED\) in Xero Operations, holds nothing; for one still queued or failed there, wait for it or check its amount in Xero Operations before raising anything by hand\. Second, check this booking's invoice in Xero \(INV-001\) for a credit already raised for this request, and raise the request's own credit note by hand in Xero only if none exists yet\./,
      ),
    });
    const expectPerson = (booking: Awaited<ReturnType<typeof run>>) => {
      expect(requestNoteActions(booking.actions)).toEqual([]);
      expect(booking.findings).toContainEqual(personChecksXero);
      // Round 5 (F1): never "nothing more is needed" where a folded note may stand.
      expect(booking.findings.find((finding) => finding.code === "REFUND_REQUEST_NOTE_NOT_QUEUED")?.summary).not.toContain("nothing more is needed");
      expect(booking.findings.find((finding) => finding.code === "REFUND_REQUEST_NOTE_NOT_QUEUED")?.details).toEqual({
        paymentId: "payment_1",
        refundRequestId: "rr_1",
        refundAmountCents: 3000,
      });
    };

    it("MUTATION (lens F1, probe): a cancellation note with the request's cash folded in gets a person, never a second credit", async () => {
      expectPerson(
        await run({
          operations: [cancellationNoteOp({ requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 10000 } })],
          links: [cancellationNoteLink({ metadata: { amountCents: 10000, status: "AUTHORISED" } })],
          payment: { refundedAmountCents: 10000, xeroRefundCreditNoteId: "cn_cancel" },
        }),
      );
    });

    it("MUTATION (gate: pointer): a payment that names a cancellation note nothing local records gets a person", async () => {
      expectPerson(await run({ operations: [], links: [], payment: { refundedAmountCents: 10000, xeroRefundCreditNoteId: "cn_by_hand" } }));
    });

    it("MUTATION (gate: link, active or not): a stale link whose amountCents says the cancellation's own cash gets a person, with no sum read", async () => {
      expectPerson(await run({ operations: [], links: [cancellationNoteLink()], payment: { refundedAmountCents: 10000 } }));
      // A link the normaliser or the void deactivated is still a note Xero may hold.
      expectPerson(await run({ operations: [], links: [cancellationNoteLink({ active: false, metadata: { amountCents: 7000, status: "VOIDED" } })], payment: { refundedAmountCents: 10000 } }));
    });

    it("MUTATION (gate: create row): a cancellation note's create row alone - FAILED, queued, CANCELLED or a legacy row naming no queue type - gets a person", async () => {
      for (const overrides of [
        { status: "FAILED", xeroObjectId: null, xeroObjectType: null },
        { status: "PENDING", xeroObjectId: null, xeroObjectType: null },
        { queueType: null, requestPayload: { refundAmountCents: 7000 } },
        // Lens round 4 (F4): a withdrawn row too - the gate reads no status.
        { status: "CANCELLED", xeroObjectId: null, xeroObjectType: null },
      ]) {
        expectPerson(await run({ operations: [cancellationNoteOp(overrides)], links: [], payment: { refundedAmountCents: 10000 } }));
      }
    });

    it("MUTATION (gate: link role): an account-credit note's link is no cancellation note - the request's note is still offered", async () => {
      const booking = await run({
        operations: [],
        links: [paymentLink({ id: "link_account_credit", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_account", role: "ACCOUNT_CREDIT_NOTE", metadata: { amountCents: 2000 } })],
        payment: { refundedAmountCents: 3000 },
      });
      expect(requestNoteActions(booking.actions)).toEqual([expect.objectContaining({ safeToAutoApply: false })]);
    });

    it("an account-credit note's row, or another request's own note, is no cancellation note: the request's note is still offered", async () => {
      const accountCredit = await run({
        operations: [cancellationNoteOp({ queueType: "ACCOUNT_CREDIT_NOTE", requestPayload: { queueType: "ACCOUNT_CREDIT_NOTE", refundAmountCents: 7000 } })],
        links: [],
        payment: { refundedAmountCents: 3000 },
      });
      expect(requestNoteActions(accountCredit.actions)).toEqual([expect.objectContaining({ safeToAutoApply: false })]);
      const otherRequest = await run({
        operations: [requestNote({ id: "operation_other_request", requestPayload: { refundRequestId: "rr_2", refundAmountCents: 2000 }, correlationKey: "payment:payment_1:refund-request-credit-note:rr_2:v1", idempotencyKey: "payment:payment_1:refund-request-credit-note:rr_2:v1" })],
        links: [],
        payment: { refundedAmountCents: 5000 },
      });
      expect(requestNoteActions(otherRequest.actions).map((action) => action.payload)).toEqual([
        { paymentId: "payment_1", refundRequestId: "rr_1", refundAmountCents: 3000 },
      ]);
    });

    it("MUTATION (#4195, #4391): never for a request with a note row of any status - a voided note is a person's to re-raise", async () => {
      for (const status of ["SUCCEEDED", "FAILED", "PARTIAL", "PENDING"]) {
        const booking = await run({ operations: [requestNote({ status })], links: [], payment: { refundedAmountCents: 3000 } });
        expect(requestNoteActions(booking.actions)).toEqual([]);
      }
      // A row whose payload was lost is still the request's, by its key.
      const keyOnly = await run({ operations: [requestNote({ requestPayload: null })], links: [], payment: { refundedAmountCents: 3000 } });
      expect(requestNoteActions(keyOnly.actions)).toEqual([]);
    });

    it("never for a request whose note is linked with no row", async () => {
      const booking = await run({ operations: [], links: [requestLink], payment: { refundedAmountCents: 3000 } });
      expect(requestNoteActions(booking.actions)).toEqual([]);
    });

    it("never while the booking still has no invoice", async () => {
      const booking = await run({ operations: [], links: [], payment: { refundedAmountCents: 3000, xeroInvoiceId: null, xeroInvoiceNumber: null } });
      expect(requestNoteActions(booking.actions)).toEqual([]);
    });

    it("only the request whose note was never asked for", async () => {
      const booking = await run({
        operations: [requestNote()],
        links: [],
        payment: { refundedAmountCents: 5000 },
        requests: [
          { paymentId: "payment_1", amountCents: 3000, refundRequestId: "rr_1" },
          { paymentId: "payment_1", amountCents: 2000, refundRequestId: "rr_2" },
        ],
      });
      expect(requestNoteActions(booking.actions).map((action) => action.payload)).toEqual([
        { paymentId: "payment_1", refundRequestId: "rr_2", refundAmountCents: 2000 },
      ]);
    });
  });

  it("reads no request's note for its amount: a note with no paid-back hand-back moves nothing", async () => {
    // The cancellation's own $100, and a request's note whose task is not (or no longer) completed.
    const booking = await run({ operations: [requestNote()], requests: [] });
    expect(booking.findings).not.toContainEqual(ambiguousNote);
    expect(booking.actions).toContainEqual(
      expect.objectContaining({ type: "QUEUE_REFUND_CREDIT_NOTE", payload: expect.objectContaining({ refundAmountCents: 10000 }) }),
    );
  });

  it("sums every request paid back on a payment, and never one on another booking's payment in the same sweep", async () => {
    const withRequests = cancelledInternetBanking();
    const withoutRequests = cancelledInternetBanking();
    Object.assign(withoutRequests, { id: "booking_2" });
    Object.assign(withoutRequests.payment, { id: "payment_2", xeroInvoiceId: "inv_primary_2" });
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, {
      dependencies: createDependencies({
        bookings: [withRequests, withoutRequests],
        links: [],
        operations: [makePrimaryInvoiceCreateOperation()],
        paidBackRefundRequests: [
          { paymentId: "payment_1", amountCents: 6000, refundRequestId: "rr_1" },
          { paymentId: "payment_1", amountCents: 4000, refundRequestId: "rr_2" },
        ],
      }),
      scope: { all: true },
    });
    const [first, second] = report.passes[0].bookings;
    // Two requests answer the first payment's whole $100: no cancellation note.
    expect(first.findings).not.toContainEqual(ambiguousNote);
    expect(first.actions.map((action) => action.type)).not.toContain("QUEUE_REFUND_CREDIT_NOTE");
    // The second payment's $100 is its cancellation's alone, whatever the first's requests.
    expect(second.actions).toContainEqual(
      expect.objectContaining({ type: "QUEUE_REFUND_CREDIT_NOTE", payload: expect.objectContaining({ paymentId: "payment_2", refundAmountCents: 10000 }) }),
    );
  });

  // #4195: a request's note Xero voided still answers for that request's cash.
  // The void moves no refunded total (the inbound recount reads the request's
  // completed hand-back, #4215), and the request, never the cancellation's
  // note, raises the replacement (`INV-PAY-118`).
  it("MUTATION (#4195): a request whose note Xero voided keeps its cash out of the cancellation's note", async () => {
    // Its mirror is inactive now, so the loader (active links only) never reads it: the row's amount counts.
    const inactive = await run({ operations: [requestNote()], links: [], payment: { refundedAmountCents: 3000 } });
    // A mirror left active before #4195 still records VOIDED: with the row's payload gone, its amount counts.
    const voidedStillActive = { ...requestLink, metadata: { amountCents: 3000, refundRequestId: "rr_1", status: "VOIDED" } };
    const legacy = await run({ operations: [requestNote({ requestPayload: null })], links: [voidedStillActive], payment: { refundedAmountCents: 3000 } });
    for (const booking of [inactive, legacy]) {
      expect(booking.findings).not.toContainEqual(ambiguousNote);
      expect(booking.actions.map((action) => action.type)).not.toContain("QUEUE_REFUND_CREDIT_NOTE");
    }
    // #4215: neither the row nor an active mirror says the amount - the completed hand-back does.
    const noNoteAmount = await run({ operations: [requestNote({ requestPayload: null })], links: [], payment: { refundedAmountCents: 3000 } });
    expect(noNoteAmount.findings).not.toContainEqual(ambiguousNote);
    expect(noNoteAmount.actions.map((action) => action.type)).not.toContain("QUEUE_REFUND_CREDIT_NOTE");
  });

  // #4195 money lens F1, #4391 (owner decision: a person re-raises): once
  // Xero voided the request's own note and nothing live replaces it, a stale
  // FAILED row gets no Retry, so `--apply` never raises a second live credit
  // beside the one the treasurer may have raised by hand.
  describe("#4391: a request whose own note Xero voided is a person's to re-raise, from the refund list", () => {
    const failedRow = requestNote({ status: "FAILED", xeroObjectId: null, xeroObjectType: null });
    // An earlier inline retry raised cn_request on a row of its own.
    const raisedRow = requestNote({ id: "operation_request_note_retry" });
    /** The fresh note a person asked for after cn_request was voided, failed. */
    const freshNote = (overrides: Parameters<typeof requestNote>[0]) =>
      requestNote({ id: "operation_fresh_note", status: "FAILED", xeroObjectId: null, xeroObjectType: null,
        requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 3000, refundMethod: "internet-banking", refundRequestId: "rr_1", documentDate: "2026-03-14", afterVoidCreditNoteIds: ["cn_request"] }, ...overrides });
    const officerDecides = expect.objectContaining({
      code: "BLOCKED_BY_XERO_OPERATION",
      safeToAutoApply: false,
      actions: [],
      summary: expect.stringMatching(/Money to settle, where the treasurer says whether to raise a fresh note, or lists it on Stuck States.*; this tool never raises one\.$/),
    });

    it("MUTATION: --apply raises nothing for a stale FAILED row once the request's note is voided", async () => {
      const cancelled = cancelledInternetBanking();
      Object.assign(cancelled.payment, { refundedAmountCents: 3000 });
      const deps = createDependencies({
        bookings: [cancelled],
        // The voided mirror is inactive, so the active-only loader never reads it.
        links: [],
        operations: [makePrimaryInvoiceCreateOperation(), failedRow, raisedRow],
        paidBackRefundRequests: paidBack,
      });

      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, dependencies: deps, scope: { all: true } });

      const booking = report.passes[0].bookings[0];
      expect(booking.findings).toContainEqual(officerDecides);
      expect(booking.actions.map((action) => action.key)).not.toContain("retry:operation_request_note");
      expect(deps.enqueueXeroSyncOperationRetry).not.toHaveBeenCalled();
    });

    it("the same for a mirror left active before #4195 that records VOIDED, and for a PARTIAL row naming the voided note", async () => {
      const voidedStillActive = { ...requestLink, metadata: { amountCents: 3000, refundRequestId: "rr_1", status: "VOIDED" } };
      const legacy = await run({ operations: [failedRow, raisedRow], links: [voidedStillActive], payment: { refundedAmountCents: 3000 } });
      expect(legacy.findings).toContainEqual(officerDecides);
      const partial = await run({ operations: [requestNote({ status: "PARTIAL" })], links: [], payment: { refundedAmountCents: 3000 } });
      expect(partial.findings).toContainEqual(officerDecides);
    });

    it("MUTATION (#4391): the fresh note a person asked for, which then failed, keeps its Retry; one from before a later void does not", async () => {
      const fresh = freshNote({});
      const retried = await run({ operations: [raisedRow, fresh], links: [], payment: { refundedAmountCents: 3000 } });
      expect(retried.actions.map((action) => action.key)).toContain("retry:operation_fresh_note");
      const overtaken = await run({ operations: [raisedRow, requestNote({ id: "operation_second", xeroObjectId: "cn_second" }), fresh], links: [], payment: { refundedAmountCents: 3000 } });
      expect(overtaken.actions.map((action) => action.key)).not.toContain("retry:operation_fresh_note");
      expect(overtaken.findings).toContainEqual(officerDecides);
    });

    it("MUTATION (#4391): a fresh note whose day is locked is never retried by --apply, as a person was told to raise it by hand", async () => {
      const locked = freshNote({ lastErrorCode: "REFUND_NOTE_DATE_LOCKED" });
      const booking = await run({ operations: [raisedRow, locked], links: [], payment: { refundedAmountCents: 3000 } });
      expect(booking.actions).toContainEqual(expect.objectContaining({ key: "retry:operation_fresh_note", safeToAutoApply: false }));
      expect(booking.findings).toContainEqual(expect.objectContaining({ code: "BLOCKED_BY_XERO_OPERATION", safeToAutoApply: false, summary: expect.stringContaining("Look in Xero first: if the note is not there, raise it by hand, then mark the job resolved") }));
      // Nor the earlier send its Retry left failed, which is the same document.
      const beside = await run({ operations: [raisedRow, freshNote({}), freshNote({ id: "operation_locked", lastErrorCode: "REFUND_NOTE_DATE_LOCKED" })], links: [], payment: { refundedAmountCents: 3000 } });
      expect(beside.actions).toContainEqual(expect.objectContaining({ key: "retry:operation_fresh_note", safeToAutoApply: false }));
    });

    it("MUTATION (#4391): once a Retry made the note, nobody is told to raise it by hand: the locked row is to be resolved, and one left part-way keeps its Retry", async () => {
      const locked = freshNote({ lastErrorCode: "REFUND_NOTE_DATE_LOCKED" });
      const made = (status: string) => freshNote({ id: "operation_made", status, xeroObjectId: "cn_fresh", xeroObjectType: "CREDIT_NOTE",
        requestPayload: { creditNotes: [], allocation: { invoiceId: "inv_primary", amount: 30 }, refundMethod: "internet-banking", refundRequestId: "rr_1", documentDate: "2026-03-14", afterVoidCreditNoteIds: ["cn_request"] } });
      const freshLink = { ...requestLink, id: "link_fresh_note", xeroObjectId: "cn_fresh" };
      for (const status of ["PARTIAL", "SUCCEEDED"]) {
        const booking = await run({ operations: [raisedRow, locked, made(status)], links: [freshLink], payment: { refundedAmountCents: 3000 } });
        const summaries = booking.findings.filter((finding) => finding.code === "BLOCKED_BY_XERO_OPERATION").map((finding) => finding.summary);
        expect(summaries.join(" ")).not.toMatch(/by hand/);
        expect(summaries).toContainEqual(expect.stringContaining("Mark this job resolved; do not raise another"));
        expect(booking.actions.map((action) => action.key)).not.toContain("retry:operation_fresh_note");
        if (status === "PARTIAL") expect(booking.actions).toContainEqual(expect.objectContaining({ key: "retry:operation_made", safeToAutoApply: true }));
      }
    });

    it("a live own note leaves the Retry as it was", async () => {
      const booking = await run({ operations: [failedRow, raisedRow], links: [requestLink], payment: { refundedAmountCents: 3000 } });
      expect(booking.findings).toContainEqual(
        expect.objectContaining({
          code: "BLOCKED_BY_XERO_OPERATION",
          safeToAutoApply: true,
          actions: [expect.objectContaining({ key: "retry:operation_request_note" })],
        }),
      );
    });
  });

  // Review F2 at a19beb492: no other arm reads a request's note, so its own
  // failed create is reported here, with its Retry and its own wording.
  it("reports a request's failed note with its Retry", async () => {
    const booking = await run({
      operations: [requestNote({ status: "FAILED", xeroObjectId: null, xeroObjectType: null })],
      links: [],
      payment: { refundedAmountCents: 3000 },
    });
    expect(booking.findings).toContainEqual(
      expect.objectContaining({
        code: "BLOCKED_BY_XERO_OPERATION",
        summary: expect.stringContaining("A refund request's Xero refund credit note failed"),
        actions: [expect.objectContaining({ key: "retry:operation_request_note" })],
      })
    );
    expect(booking.actions.map((action) => action.key)).toContain("retry:operation_request_note");
    expect(booking.findings.map((finding) => finding.summary)).not.toContainEqual(
      expect.stringContaining("cancelled booking cash refund")
    );
  });
});

/**
 * #3954: a price reduction first cancels or shrinks an earlier increase's
 * unpaid card ask. The ask never reached Xero (its supplementary invoice waits
 * on the card payment), so the reduction's own note covers only what it
 * returned of money paid, and the increase's retired invoice must not be
 * offered back as a one-click bill for money nobody owes.
 */
describe("#3954: a reduction set against an unpaid ask", () => {
  function reducedAfterUnpaidAsk(
    priceDiffCents: number,
    unpaidAskOffsetCents: number,
    reductionHistory: Record<string, unknown> = {},
  ) {
    return makeBooking({
      modifications: [
        {
          id: "mod_increase",
          bookingId: "booking_1",
          modificationType: "GUEST_ADD",
          priceDiffCents: 5000,
          changeFeeCents: 0,
          newData: {},
          createdAt: new Date("2026-05-02T00:00:00Z"),
        },
        {
          id: "mod_reduction",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents,
          changeFeeCents: 0,
          newData: { unpaidAskOffsetCents, ...reductionHistory },
          createdAt: new Date("2026-05-03T00:00:00Z"),
        },
      ],
    });
  }
  const retiredSupplementary = () =>
    makeOperation({
      id: "operation_retired_supplementary",
      localModel: "BookingModification",
      localId: "mod_increase",
      status: "CANCELLED",
      queueType: "SUPPLEMENTARY_INVOICE",
      lastErrorCode: "ADDITIONAL_ASK_RETIRED_BY_REDUCTION",
      xeroObjectType: null,
      xeroObjectId: null,
      requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", paymentIntentId: "pi_ask" },
    });

  it("MUTATION: expects no note for a reduction the unpaid ask absorbed whole", async () => {
    const deps = createDependencies({
      bookings: [reducedAfterUnpaidAsk(-5000, 5000)],
      operations: [makePrimaryInvoiceCreateOperation(), retiredSupplementary()],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_MODIFICATION_CREDIT_NOTE");
    expect(bookingReport.actions.map((action) => action.type)).not.toContain("QUEUE_MODIFICATION_CREDIT_NOTE");
  });

  it("sizes a partly absorbed reduction's note on what the ask left", async () => {
    const deps = createDependencies({
      bookings: [reducedAfterUnpaidAsk(-8000, 5000)],
      operations: [makePrimaryInvoiceCreateOperation(), retiredSupplementary()],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const finding = report.passes[0].bookings[0].findings.find(
      (candidate) => candidate.code === "MISSING_MODIFICATION_CREDIT_NOTE",
    );
    expect(finding?.details).toMatchObject({ modificationId: "mod_reduction", refundDueCents: 3000 });
  });

  it("MUTATION: reports a retired invoice NO reduction names for a person, never as a one-click bill", async () => {
    const deps = createDependencies({
      bookings: [reducedAfterUnpaidAsk(-5000, 5000)],
      operations: [makePrimaryInvoiceCreateOperation(), retiredSupplementary()],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    const finding = bookingReport.findings.find((candidate) => candidate.code === "MISSING_SUPPLEMENTARY_INVOICE");
    expect(finding).toMatchObject({
      severity: "manual_review",
      safeToAutoApply: false,
      details: { modificationId: "mod_increase", retiredBy: "ADDITIONAL_ASK_RETIRED_BY_REDUCTION" },
    });
    expect(finding?.summary).toMatch(/supplementary Xero invoice was retired/);
    expect(bookingReport.actions.map((action) => action.type)).not.toContain("QUEUE_SUPPLEMENTARY_INVOICE");
  });

  it.each([
    ["its parked invoice retired", true],
    ["netted off before its failed mint's retry, with no invoice ever parked", false],
  ])(
    "MUTATION (round 4): an increase a reduction names (%s) and cancelled whole raises nothing - it does not sit in manual review for ever",
    async (_label, parked) => {
      const deps = createDependencies({
        bookings: [reducedAfterUnpaidAsk(-5000, 5000, { unpaidAskRetiredModificationIds: ["mod_increase"] })],
        operations: [makePrimaryInvoiceCreateOperation(), ...(parked ? [retiredSupplementary()] : [])],
      });

      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

      const bookingReport = report.passes[0].bookings[0];
      expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_SUPPLEMENTARY_INVOICE");
      expect(bookingReport.actions.map((action) => action.type)).not.toContain("QUEUE_SUPPLEMENTARY_INVOICE");
    },
  );

  describe("decision A: the smaller re-issued ask's own invoice", () => {
    const shrunk = () =>
      reducedAfterUnpaidAsk(-2000, 2000, { unpaidAskRetiredModificationIds: ["mod_increase"], reissuedAskInvoiceCents: 3000 });
    const reissueInvoice = (status: string) =>
      makeOperation({
        id: "operation_reissue_supplementary",
        localModel: "BookingModification",
        localId: "mod_reduction",
        status,
        queueType: "SUPPLEMENTARY_INVOICE",
        xeroObjectType: null,
        xeroObjectId: null,
        requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", paymentIntentId: "pi_reissued", priceDiffCents: 3000, changeFeeCents: 0 },
      });

    it("MUTATION: reports the reduction - not the increase - when the smaller ask has no invoice, with the figure it records", async () => {
      const deps = createDependencies({
        bookings: [shrunk()],
        operations: [makePrimaryInvoiceCreateOperation(), retiredSupplementary()],
      });

      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

      const findings = report.passes[0].bookings[0].findings.filter((candidate) => candidate.code === "MISSING_SUPPLEMENTARY_INVOICE");
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        severity: "manual_review",
        safeToAutoApply: false,
        details: { modificationId: "mod_reduction", reissuedAskInvoiceCents: 3000 },
      });
    });

    // ALP-1125: why the re-issue's own record is needed (`recordReissuedAskInvoiceNotQueued`).
    it("does not see that another invoice for the change bills less than the re-issued ask", async () => {
      const smaller = makeOperation({
        id: "operation_smaller_supplementary",
        localModel: "BookingModification",
        localId: "mod_reduction",
        status: "FAILED",
        queueType: "SUPPLEMENTARY_INVOICE",
        lastErrorCode: "ORPHANED_STALE_RUNNING",
        xeroObjectType: null,
        xeroObjectId: null,
        requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", priceDiffCents: 2000, changeFeeCents: 0 },
      });
      const deps = createDependencies({
        bookings: [shrunk()],
        operations: [makePrimaryInvoiceCreateOperation(), retiredSupplementary(), smaller],
      });

      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

      expect(report.passes[0].bookings[0].findings.map((finding) => finding.code)).not.toContain("MISSING_SUPPLEMENTARY_INVOICE");
      expect(JSON.stringify(report.passes[0].bookings[0].findings)).not.toContain("3000");
    });

    it("is satisfied by the invoice queued waiting on the re-issued ask", async () => {
      const deps = createDependencies({
        bookings: [shrunk()],
        operations: [makePrimaryInvoiceCreateOperation(), retiredSupplementary(), reissueInvoice("WAITING_PAYMENT")],
      });

      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

      expect(report.passes[0].bookings[0].findings.map((finding) => finding.code)).not.toContain("MISSING_SUPPLEMENTARY_INVOICE");
    });

    it("MUTATION: is deferred while the re-issue's mint is still owed by its recovery", async () => {
      const { buildAdditionalIntentRecoveryIdempotencyKey } = await import("@/lib/payment-recovery-keys");
      const deps = createDependencies({
        bookings: [shrunk()],
        operations: [makePrimaryInvoiceCreateOperation(), retiredSupplementary()],
        editReviewChargeIntentRecoveries: [
          { bookingId: "booking_1", idempotencyKey: buildAdditionalIntentRecoveryIdempotencyKey("mod_reduction"), status: "PENDING" },
        ],
      });

      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

      expect(report.passes[0].bookings[0].findings.map((finding) => finding.code)).not.toContain("MISSING_SUPPLEMENTARY_INVOICE");
    });

    // Round 6: a later increase folded the waiting re-issue into its own ask;
    // the re-issue's invoice is queued on that increase's intent once it mints.
    const foldedIntoLaterIncrease = () => {
      const booking = shrunk();
      const modifications = booking.modifications as unknown as Array<Record<string, unknown>>;
      modifications.push({
        ...modifications[0]!,
        id: "mod_increase_later",
        priceDiffCents: 1000,
        newData: { foldedReissuedAskCents: 3000, foldedReissuedAskModificationIds: ["mod_reduction"] },
        createdAt: new Date("2026-05-04T00:00:00Z"),
      });
      return booking;
    };

    it.each([
      ["MUTATION (round 6): is accounted for while the increase that folded it in still waits on its mint", "open"],
      ["MUTATION (round 6): is accounted for once a later reduction retired that increase's ask in turn", "retired"],
    ] as const)("%s", async (_label, state) => {
      const { buildAdditionalIntentRecoveryIdempotencyKey } = await import("@/lib/payment-recovery-keys");
      const booking = foldedIntoLaterIncrease();
      if (state === "retired") {
        const modifications = booking.modifications as unknown as Array<Record<string, unknown>>;
        modifications.push({
          ...modifications[1]!,
          id: "mod_reduction_later",
          newData: { unpaidAskOffsetCents: 4000, unpaidAskRetiredModificationIds: ["mod_increase_later"] },
          createdAt: new Date("2026-05-05T00:00:00Z"),
        });
      }
      const deps = createDependencies({
        bookings: [booking],
        operations: [makePrimaryInvoiceCreateOperation(), retiredSupplementary()],
        editReviewChargeIntentRecoveries:
          state === "open"
            ? [{ bookingId: "booking_1", idempotencyKey: buildAdditionalIntentRecoveryIdempotencyKey("mod_increase_later"), status: "PENDING" }]
            : [],
      });

      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

      const missing = report.passes[0].bookings[0].findings.filter(
        (finding) => finding.code === "MISSING_SUPPLEMENTARY_INVOICE" && (finding.details as { modificationId?: string }).modificationId === "mod_reduction",
      );
      expect(missing).toEqual([]);
    });

    it("round 6: is reported once the increase that folded it in has minted and still no invoice waits on it", async () => {
      const deps = createDependencies({
        bookings: [foldedIntoLaterIncrease()],
        operations: [makePrimaryInvoiceCreateOperation(), retiredSupplementary()],
      });

      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

      const missing = report.passes[0].bookings[0].findings.filter(
        (finding) => finding.code === "MISSING_SUPPLEMENTARY_INVOICE" && (finding.details as { modificationId?: string }).modificationId === "mod_reduction",
      );
      expect(missing).toHaveLength(1);
    });
  });

  // #3954 round 5 (owner decision 10 Oct 2026, "Auto credit note"): the
  // offset a primary invoice raised after the increase had billed takes a
  // scoped invoice-correction note the edit queued; the pass verifies or queues it.
  const billedOffsetScoped = { reviewTaskId: "unpaid-ask-billed-offset" };
  const billedOffsetNote = (overrides: Record<string, unknown>) =>
    makeOperation({
      id: "op_billed_offset",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localId: "mod_reduction",
      queueType: "MODIFICATION_CREDIT_NOTE",
      xeroObjectType: "CREDIT_NOTE",
      xeroObjectId: "cn_billed_offset",
      requestPayload: {
        queueType: "MODIFICATION_CREDIT_NOTE",
        bookingModificationId: "mod_reduction",
        refundAmountCents: 2000,
        noteWording: "invoice-correction",
        ...billedOffsetScoped,
      },
      ...overrides,
    });
  const billedReduction = (priceDiffCents = -2000) =>
    reducedAfterUnpaidAsk(priceDiffCents, 2000, { unpaidAskRetiredModificationIds: ["mod_increase"], unpaidAskBilledOffsetCents: 2000 });

  it("MUTATION (round 6, F6): an offset whose billing the edit could not establish is reported for a person, never queued as a note", async () => {
    const deps = createDependencies({
      bookings: [reducedAfterUnpaidAsk(-2000, 2000, { unpaidAskRetiredModificationIds: ["mod_increase"], unpaidAskBilledOffsetUnsureCents: 2000 })],
      operations: [makePrimaryInvoiceCreateOperation()],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.find((candidate) => (candidate.details as { billedOffsetUnsureCents?: number }).billedOffsetUnsureCents)).toMatchObject({
      code: "MISSING_MODIFICATION_CREDIT_NOTE",
      severity: "manual_review",
      safeToAutoApply: false,
      details: { modificationId: "mod_reduction", billedOffsetUnsureCents: 2000 },
    });
    expect(bookingReport.actions.map((action) => action.key)).not.toContain("queue:billed-offset-note:mod_reduction");
  });

  it("MUTATION (round 7, F3): a re-issue invoice the edit could not size is reported for a person beside it, never raised", async () => {
    const deps = createDependencies({
      bookings: [reducedAfterUnpaidAsk(-2000, 2000, { unpaidAskRetiredModificationIds: ["mod_increase"], reissuedAskInvoiceUnsureCents: 3000 })],
      operations: [makePrimaryInvoiceCreateOperation()],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.find((candidate) => (candidate.details as { reissuedAskInvoiceUnsureCents?: number }).reissuedAskInvoiceUnsureCents)).toMatchObject({
      code: "MISSING_SUPPLEMENTARY_INVOICE",
      severity: "manual_review",
      safeToAutoApply: false,
      details: { modificationId: "mod_reduction", reissuedAskInvoiceUnsureCents: 3000 },
    });
  });

  it("MUTATION (round 8, F2): a re-issue a later reduction retired in turn is not reported unsure twice - the later reduction carried it", async () => {
    const booking = makeBooking({
      modifications: [
        ...reducedAfterUnpaidAsk(-2000, 2000, { unpaidAskRetiredModificationIds: ["mod_increase"], reissuedAskInvoiceUnsureCents: 3000 }).modifications,
        {
          id: "mod_reduction_later",
          bookingId: "booking_1",
          modificationType: "GUEST_REMOVE",
          priceDiffCents: -1000,
          changeFeeCents: 0,
          newData: { unpaidAskOffsetCents: 1000, unpaidAskRetiredModificationIds: ["mod_reduction"] },
          createdAt: new Date("2026-05-04T00:00:00Z"),
        },
      ],
    });
    const deps = createDependencies({ bookings: [booking], operations: [makePrimaryInvoiceCreateOperation()] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(
      bookingReport.findings.some((candidate) => (candidate.details as { reissuedAskInvoiceUnsureCents?: number }).reissuedAskInvoiceUnsureCents),
    ).toBe(false);
  });

  it("MUTATION (round 5): queues a lost billed-offset note, scoped and worded as an invoice correction, safe to auto-apply", async () => {
    const deps = createDependencies({ bookings: [billedReduction()], operations: [makePrimaryInvoiceCreateOperation()] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.find((candidate) => candidate.code === "MISSING_MODIFICATION_CREDIT_NOTE")).toMatchObject({
      severity: "critical",
      safeToAutoApply: true,
      details: { modificationId: "mod_reduction", refundAmountCents: 2000, refundAmountSource: "recorded-billed-offset" },
    });
    expect(bookingReport.actions.find((candidate) => candidate.key === "queue:billed-offset-note:mod_reduction")).toMatchObject({
      type: "QUEUE_MODIFICATION_CREDIT_NOTE",
      safeToAutoApply: true,
      payload: { bookingModificationId: "mod_reduction", refundAmountCents: 2000, noteWording: "invoice-correction", ...billedOffsetScoped },
    });
    expect(deps.enqueueXeroModificationCreditNoteOperation).toHaveBeenCalledWith(
      expect.objectContaining({ bookingModificationId: "mod_reduction", refundAmountCents: 2000, noteWording: "invoice-correction", ...billedOffsetScoped }),
    );
  });

  it("MUTATION (round 8, F6): a lost billed-offset note of an edit that owes its own note too is queued to wait for that note", async () => {
    // $30 reduction, $20 of it set against the ask: $10 is the edit's own note.
    // A history row written before #4049 records no answer: the round-8 reading stands.
    const deps = createDependencies({ bookings: [billedReduction(-3000)], operations: [makePrimaryInvoiceCreateOperation()] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.actions.find((candidate) => candidate.key === "queue:billed-offset-note:mod_reduction")).toMatchObject({
      payload: { refundAmountCents: 2000, ...billedOffsetScoped, ownNoteExpected: true },
    });
    expect(deps.enqueueXeroModificationCreditNoteOperation).toHaveBeenCalledWith(
      expect.objectContaining({ refundAmountCents: 2000, ...billedOffsetScoped, ownNoteExpected: true }),
    );
  });

  it("MUTATION (round 8, F6): the edit's own answer, recorded on an earlier billed-offset operation, is carried over the repair's reading", async () => {
    const deps = createDependencies({
      bookings: [billedReduction(-3000)],
      operations: [makePrimaryInvoiceCreateOperation(), billedOffsetNote({ status: "CANCELLED", xeroObjectType: null, xeroObjectId: null })],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const action = report.passes[0].bookings[0].actions.find((candidate) => candidate.key === "queue:billed-offset-note:mod_reduction");
    expect(action?.payload).toMatchObject({ refundAmountCents: 2000, ...billedOffsetScoped });
    expect(action?.payload).not.toHaveProperty("ownNoteExpected");
  });

  // #4049: the repair reads the edit's own answer from its history row, not
  // the broader "a reduction note is due". The $30 reduction below leaves $10
  // after the ask, so the round-8 reading would wait for an own note.
  const recordedBilledReduction = (ownNoteExpected: boolean, extra: Record<string, unknown> = {}) =>
    reducedAfterUnpaidAsk(-3000, 2000, {
      unpaidAskRetiredModificationIds: ["mod_increase"],
      unpaidAskBilledOffsetCents: 2000,
      unpaidAskBilledOffsetOwnNoteExpected: ownNoteExpected,
      ...extra,
    });

  it.each([
    ["settled by giving back applied credit, nothing captured", { appliedCreditGiveBack: { basisCents: 1000, givenBackCents: 1000 } }],
    ["the edit recorded false for another reason, e.g. an organiser's card refund the repair cannot see", {}],
  ])("MUTATION (#4049): a lost billed-offset note whose edit recorded no own note expected (%s) is queued not to wait", async (_label, extra) => {
    const deps = createDependencies({ bookings: [recordedBilledReduction(false, extra)], operations: [makePrimaryInvoiceCreateOperation()] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, dependencies: deps, scope: { all: true } });

    const action = report.passes[0].bookings[0].actions.find((candidate) => candidate.key === "queue:billed-offset-note:mod_reduction");
    expect(action?.payload).toMatchObject({ refundAmountCents: 2000, ...billedOffsetScoped });
    expect(action?.payload).not.toHaveProperty("ownNoteExpected");
    const billedOffsetEnqueue = vi
      .mocked(deps.enqueueXeroModificationCreditNoteOperation)
      .mock.calls.map(([params]) => params as Record<string, unknown>)
      .find((params) => params.reviewTaskId === billedOffsetScoped.reviewTaskId);
    expect(billedOffsetEnqueue).toMatchObject({ refundAmountCents: 2000 });
    expect(billedOffsetEnqueue).not.toHaveProperty("ownNoteExpected");
  });

  it("MUTATION (#4049): a lost billed-offset note whose edit recorded an own note expected still waits for it", async () => {
    const deps = createDependencies({ bookings: [recordedBilledReduction(true)], operations: [makePrimaryInvoiceCreateOperation()] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, dependencies: deps, scope: { all: true } });

    const action = report.passes[0].bookings[0].actions.find((candidate) => candidate.key === "queue:billed-offset-note:mod_reduction");
    expect(action?.payload).toMatchObject({ refundAmountCents: 2000, ...billedOffsetScoped, ownNoteExpected: true });
    expect(deps.enqueueXeroModificationCreditNoteOperation).toHaveBeenCalledWith(
      expect.objectContaining({ refundAmountCents: 2000, ...billedOffsetScoped, ownNoteExpected: true }),
    );
  });

  it("MUTATION (#4049): a recorded false outranks a carried true - the note is not held back", async () => {
    const carriedTrue = billedOffsetNote({
      status: "CANCELLED",
      xeroObjectType: null,
      xeroObjectId: null,
      requestPayload: {
        queueType: "MODIFICATION_CREDIT_NOTE",
        bookingModificationId: "mod_reduction",
        refundAmountCents: 2000,
        noteWording: "invoice-correction",
        ...billedOffsetScoped,
        ownNoteExpected: true,
      },
    });
    const deps = createDependencies({
      bookings: [recordedBilledReduction(false)],
      operations: [makePrimaryInvoiceCreateOperation(), carriedTrue],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const action = report.passes[0].bookings[0].actions.find((candidate) => candidate.key === "queue:billed-offset-note:mod_reduction");
    expect(action).toBeDefined();
    expect(action?.payload).not.toHaveProperty("ownNoteExpected");
  });

  it("MUTATION (#4049): the edit's recorded answer outranks one carried on an earlier operation", async () => {
    const deps = createDependencies({
      bookings: [recordedBilledReduction(true)],
      operations: [makePrimaryInvoiceCreateOperation(), billedOffsetNote({ status: "CANCELLED", xeroObjectType: null, xeroObjectId: null })],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const action = report.passes[0].bookings[0].actions.find((candidate) => candidate.key === "queue:billed-offset-note:mod_reduction");
    expect(action?.payload).toMatchObject({ ownNoteExpected: true });
  });

  it.each([
    { state: "queued by the edit (PENDING)", status: "PENDING" },
    { state: "being raised (RUNNING)", status: "RUNNING" },
    { state: "raised (SUCCEEDED) - the finding clears once it lands", status: "SUCCEEDED" },
  ])("MUTATION (round 5): a billed-offset note $state answers for itself - nothing reported or queued", async ({ status }) => {
    const deps = createDependencies({
      bookings: [billedReduction()],
      operations: [makePrimaryInvoiceCreateOperation(), billedOffsetNote({ status })],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: true, dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_MODIFICATION_CREDIT_NOTE");
    expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("BLOCKED_BY_XERO_OPERATION");
    expect(deps.enqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
  });

  it("MUTATION (round 5): retries a FAILED billed-offset note rather than queueing a second", async () => {
    const deps = createDependencies({
      bookings: [billedReduction()],
      operations: [makePrimaryInvoiceCreateOperation(), billedOffsetNote({ status: "FAILED", xeroObjectId: null })],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.find((candidate) => candidate.code === "BLOCKED_BY_XERO_OPERATION")).toMatchObject({
      details: { modificationId: "mod_reduction", operationId: "op_billed_offset" },
    });
    expect(bookingReport.actions.map((action) => action.key)).not.toContain("queue:billed-offset-note:mod_reduction");
  });

  it("MUTATION (round 7, F6): a billed-offset note that stopped waiting for the edit's own note, which never appeared, is a person's to retry - never auto-applied", async () => {
    const waited = billedOffsetNote({
      status: "FAILED",
      xeroObjectId: null,
      requestPayload: {
        queueType: "MODIFICATION_CREDIT_NOTE",
        bookingModificationId: "mod_reduction",
        refundAmountCents: 2000,
        noteWording: "invoice-correction",
        ...billedOffsetScoped,
        ownNoteExpected: true,
      },
    });
    const deps = createDependencies({ bookings: [billedReduction()], operations: [makePrimaryInvoiceCreateOperation(), waited] });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.findings.find((candidate) => candidate.code === "BLOCKED_BY_XERO_OPERATION")).toMatchObject({
      severity: "manual_review",
      safeToAutoApply: false,
      details: { modificationId: "mod_reduction", operationId: "op_billed_offset" },
    });
    expect(bookingReport.actions.find((action) => action.key === "retry:op_billed_offset")).toMatchObject({ safeToAutoApply: false });
  });

  it("MUTATION (round 5): the billed-offset note never stands in for the edit's own note on what the ask left", async () => {
    // $80 off: $20 of the ask billed by the primary invoice (its note raised),
    // and the $60 left still owed its own note.
    const deps = createDependencies({
      bookings: [reducedAfterUnpaidAsk(-8000, 2000, { unpaidAskRetiredModificationIds: ["mod_increase"], unpaidAskBilledOffsetCents: 2000 })],
      operations: [makePrimaryInvoiceCreateOperation(), billedOffsetNote({ status: "SUCCEEDED" })],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const finding = report.passes[0].bookings[0].findings.find(
      (candidate) => candidate.code === "MISSING_MODIFICATION_CREDIT_NOTE",
    );
    expect(finding?.details).toMatchObject({ modificationId: "mod_reduction", refundDueCents: 6000 });
  });

  it("expects no billed-offset note where the increase's own invoice was retired instead (none recorded)", async () => {
    const deps = createDependencies({
      bookings: [reducedAfterUnpaidAsk(-5000, 5000, { unpaidAskRetiredModificationIds: ["mod_increase"] })],
      operations: [makePrimaryInvoiceCreateOperation(), retiredSupplementary()],
    });

    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });

    const bookingReport = report.passes[0].bookings[0];
    expect(bookingReport.actions.map((action) => action.key)).not.toContain("queue:billed-offset-note:mod_reduction");
    expect(bookingReport.findings.map((finding) => finding.code)).not.toContain("MISSING_MODIFICATION_CREDIT_NOTE");
  });
});

/**
 * #3953 (`INV-PAY-139`): "card payment not recorded in Xero" - a change's card
 * capture on a booking whose primary invoice exists, that no supplementary
 * invoice and no receipt of its own records.
 */
describe("runBookingXeroRepair - a change's card capture no Xero invoice records (#3953)", () => {
  const changeCapture = (overrides: Record<string, unknown> = {}) => ({
    id: "txn_change",
    paymentId: "payment_1",
    kind: "ADDITIONAL",
    source: "STRIPE",
    stripePaymentIntentId: "pi_change",
    amountCents: 8000,
    refundedAmountCents: 0,
    status: "SUCCEEDED",
    paymentMethodId: "pm_123",
    reason: null,
    withdrawnAt: null,
    createdAt: new Date("2026-05-03T00:00:00Z"),
    updatedAt: new Date("2026-05-03T00:00:00Z"),
    ...overrides,
  });
  const bookingWithChangeCapture = (bookingOverrides: Record<string, unknown> = {}, source = "STRIPE") =>
    makeBooking({
      payment: { ...makeBooking().payment, source, amountCents: 18000, transactions: [changeCapture()] },
      ...bookingOverrides,
    });
  const figures = (captured: string[] | undefined) => ({
    id: "op_primary_create",
    requestPayload: {
      primaryInvoiceBilledFee: {
        xeroInvoiceId: "inv_primary",
        billedChangeFeeCents: 0,
        billedTotalCents: 18000,
        recordedChangeFeeCentsAtLink: 0,
        primaryInvoiceCashCents: 10000,
        ...(captured ? { paymentIntentIdsRecordedAtLink: captured } : {}),
      },
    },
  });
  const run = async (state: { booking?: ReturnType<typeof makeBooking>; operations?: unknown[]; links?: unknown[]; figures?: ReturnType<typeof figures> | null }, apply = false) => {
    const deps = createDependencies({
      bookings: [state.booking ?? bookingWithChangeCapture()],
      operations: state.operations ?? [],
      links: state.links ?? [],
      primaryInvoiceFiguresOperation: state.figures === undefined ? figures(["pi_123"]) : state.figures,
    });
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply, dependencies: deps, scope: { all: true } });
    return { bookingReport: report.passes[0].bookings[0], deps };
  };
  const finding = (bookingReport: { findings: Array<{ code: string }> }) =>
    bookingReport.findings.find((entry) => entry.code === "ADDITIONAL_CAPTURE_NOT_RECORDED_IN_XERO") as
      | { severity: string; summary: string; safeToAutoApply: boolean; details: Record<string, unknown> }
      | undefined;

  it("names it and queues the capture's receipt, automatically where the invoice's figures say it was not counted", async () => {
    const { bookingReport, deps } = await run({});

    expect(finding(bookingReport)).toMatchObject({
      severity: "critical",
      safeToAutoApply: true,
      summary: expect.stringContaining("Card payment not recorded in Xero"),
      details: { paymentId: "payment_1", paymentIntentId: "pi_change", paymentTransactionId: "txn_change", capturedCents: 8000 },
    });
    expect(bookingReport.actions.find((action) => action.type === "QUEUE_ADDITIONAL_CAPTURE_RECEIPT")).toMatchObject({
      key: "queue:additional-capture-receipt:pi_change",
      safeToAutoApply: true,
      payload: { paymentIntentId: "pi_change" },
    });

    await run({}, true).then(({ deps: applied }) => {
      expect(applied.enqueueAdditionalCaptureReceiptOperation).toHaveBeenCalledWith("pi_change");
    });
    expect(deps.enqueueAdditionalCaptureReceiptOperation).not.toHaveBeenCalled();
  });

  it("MUTATION ALP-1370: on a booking since paid by internet banking, lists it for a person and applies nothing", async () => {
    const { bookingReport, deps } = await run({ booking: bookingWithChangeCapture({}, "INTERNET_BANKING") }, true);
    expect(finding(bookingReport)).toMatchObject({ severity: "manual_review", safeToAutoApply: false, summary: expect.stringContaining("now paid by internet banking") });
    expect(bookingReport.actions.some((action) => action.type === "QUEUE_ADDITIONAL_CAPTURE_RECEIPT")).toBe(false);
    expect(deps.enqueueAdditionalCaptureReceiptOperation).not.toHaveBeenCalled();
  });

  it("asks an officer to check Xero first where the invoice predates its counted-capture figures", async () => {
    const { bookingReport } = await run({ figures: figures(undefined) });

    expect(finding(bookingReport)).toMatchObject({
      severity: "manual_review",
      safeToAutoApply: false,
      summary: expect.stringContaining("check Xero first"),
    });
  });

  it.each([
    ["the primary invoice's create counted it", { figures: figures(["pi_123", "pi_change"]) }],
    [
      "its receipt's payment is linked",
      { links: [{ id: "link_receipt", localModel: "PaymentTransaction", localId: "txn_change", xeroObjectType: "PAYMENT", xeroObjectId: "xp_1", role: "ADDITIONAL_CAPTURE_PAYMENT", active: true, metadata: null, createdAt: new Date(), updatedAt: new Date(), xeroObjectNumber: null, xeroObjectUrl: null }] },
    ],
    [
      "a supplementary invoice names the capture",
      { operations: [makeOperation({ id: "op_supp", queueType: "SUPPLEMENTARY_INVOICE", status: "SUCCEEDED", requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", paymentIntentId: "pi_change" } })] },
    ],
    ["the booking is cancelled", { booking: bookingWithChangeCapture({ status: "CANCELLED" }) }],
    ["the booking has no Xero invoice", { booking: makeBooking({ payment: { ...makeBooking().payment, xeroInvoiceId: null, xeroInvoiceNumber: null, transactions: [changeCapture()] } }) }],
  ])("raises nothing when %s", async (_label, state) => {
    const { bookingReport } = await run(state as never);
    expect(finding(bookingReport)).toBeUndefined();
    expect(bookingReport.actions.find((action) => action.type === "QUEUE_ADDITIONAL_CAPTURE_RECEIPT")).toBeUndefined();
  });

  const receiptOperation = (overrides: Record<string, unknown>) =>
    makeOperation({
      id: "op_receipt",
      entityType: "PAYMENT",
      operationType: "CREATE",
      localModel: "PaymentTransaction",
      localId: "txn_change",
      queueType: "ADDITIONAL_CAPTURE_RECEIPT",
      xeroObjectType: null,
      xeroObjectId: null,
      replayable: true,
      requestPayload: {
        queueType: "ADDITIONAL_CAPTURE_RECEIPT",
        bookingId: "booking_1",
        paymentId: "payment_1",
        paymentTransactionId: "txn_change",
        paymentIntentId: "pi_change",
      },
      ...overrides,
    });

  it("offers a retry of a receipt whose Xero write failed", async () => {
    const { bookingReport } = await run({ operations: [receiptOperation({ status: "FAILED", lastErrorCode: "500" })] });

    expect(bookingReport.findings.find((entry) => entry.code === "BLOCKED_BY_XERO_OPERATION")).toMatchObject({
      details: expect.objectContaining({ operationId: "op_receipt", paymentIntentId: "pi_change" }),
    });
    expect(finding(bookingReport)).toBeUndefined();
  });

  it("hands a receipt the worker refused to an officer, never retrying it automatically", async () => {
    const { bookingReport } = await run({
      operations: [receiptOperation({ status: "FAILED", lastErrorCode: "ADDITIONAL_CAPTURE_RECEIPT_REFUSED", lastErrorMessage: "nothing due" })],
    });

    expect(finding(bookingReport)).toMatchObject({ severity: "manual_review", safeToAutoApply: false });
    expect(bookingReport.actions.some((action) => action.type === "REQUEUE_XERO_OPERATION")).toBe(false);
  });

  describe("one recorder per capture (review round 1, B)", () => {
    const changeOnPrimary = {
      id: "mod_change",
      bookingId: "booking_1",
      modificationType: "GUEST_ADD",
      priceDiffCents: 8000,
      changeFeeCents: 0,
      createdAt: new Date("2026-05-02T00:00:00Z"),
    };
    const receiptLink = {
      id: "link_receipt",
      localModel: "PaymentTransaction",
      localId: "txn_change",
      xeroObjectType: "PAYMENT",
      xeroObjectId: "xp_1",
      role: "ADDITIONAL_CAPTURE_PAYMENT",
      active: true,
      metadata: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      xeroObjectNumber: null,
      xeroObjectUrl: null,
    };
    const withChange = (
      receipt: "linked" | "queued" | "running" | "planned" | "none",
      capture: Record<string, unknown> = { bookingModificationId: "mod_change" },
    ) =>
      run({
        booking: makeBooking({
          payment: { ...makeBooking().payment, amountCents: 18000, transactions: [changeCapture(capture)] },
          modifications: [changeOnPrimary],
        }),
        operations: [
          makePrimaryInvoiceCreateOperation(),
          ...(receipt === "none"
            ? []
            : [
                receiptOperation({
                  status: receipt === "linked" ? "SUCCEEDED" : receipt === "running" ? "RUNNING" : receipt === "planned" ? "FAILED" : "PENDING",
                  ...(receipt === "planned"
                    ? {
                        requestPayload: {
                          queueType: "ADDITIONAL_CAPTURE_RECEIPT",
                          bookingId: "booking_1",
                          paymentId: "payment_1",
                          paymentTransactionId: "txn_change",
                          paymentIntentId: "pi_change",
                          plan: { target: "PRIMARY_INVOICE", invoiceId: "inv_primary", amountCents: 8000, capturedCents: 8000, date: "2026-06-30" },
                        },
                      }
                    : {}),
                }),
              ]),
        ],
        links: receipt === "linked" ? [receiptLink] : [],
      });

    it("never reports a capture its change's own supplementary invoice records", async () => {
      const { bookingReport } = await run({
        booking: bookingWithChangeCapture({
          payment: { ...makeBooking().payment, amountCents: 18000, transactions: [changeCapture({ bookingModificationId: "mod_change" })] },
        }),
        operations: [
          makeOperation({ id: "op_change_invoice", queueType: "SUPPLEMENTARY_INVOICE", localModel: "BookingModification", localId: "mod_change", status: "SUCCEEDED", requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", paymentIntentId: null } }),
        ],
      });
      expect(finding(bookingReport)).toBeUndefined();
    });

    it("never reports a capture a gap invoice's own payment took", async () => {
      const { bookingReport } = await run({
        operations: [
          makeOperation({ id: "op_gap", queueType: "SUPPLEMENTARY_INVOICE", localId: "mod_racing", status: "SUCCEEDED", requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", primaryInvoiceGap: true, coveredPaymentIntentIds: ["pi_change"] } }),
        ],
      });
      expect(finding(bookingReport)).toBeUndefined();
    });

    it("raises the change's missing supplementary invoice UNPAID where the capture's own receipt records it", async () => {
      const queueAction = (bookingReport: { actions: Array<{ type: string; payload: Record<string, unknown> }> }) =>
        bookingReport.actions.find((action) => action.type === "QUEUE_SUPPLEMENTARY_INVOICE");
      const withReceipt = (await withChange("linked")).bookingReport;
      expect(queueAction(withReceipt)?.payload).toMatchObject({ bookingModificationId: "mod_change", recordPayment: false });
      // No receipt: the capture covers the invoice, so the repair records that payment explicitly.
      const without = (await withChange("none")).bookingReport;
      expect(queueAction(without)?.payload).toMatchObject({
        bookingModificationId: "mod_change",
        recordPayment: true,
        waitForConfirmedAdditionalPayment: false,
        paymentIntentId: "pi_change",
      });
    });

    it("MUTATION round 7: raises it unpaid where an officer's review charge for the change - no stamp, its reason naming the change - has a receipt", async () => {
      const queueAction = (bookingReport: { actions: Array<{ type: string; payload: Record<string, unknown> }> }) =>
        bookingReport.actions.find((action) => action.type === "QUEUE_SUPPLEMENTARY_INVOICE");
      const reviewCharge = { bookingModificationId: null, reason: buildEditFinancialReviewChargeReason("mod_change") };
      for (const receipt of ["linked", "planned"] as const) {
        const report = (await withChange(receipt, reviewCharge)).bookingReport;
        expect(queueAction(report)?.payload).toMatchObject({ bookingModificationId: "mod_change", recordPayment: false });
      }
    });

    it("MUTATION round 3 (F1): raises it unpaid only for a receipt that RECORDED the capture, never one still queued or refused", async () => {
      const queueAction = (bookingReport: { actions: Array<{ type: string; payload: Record<string, unknown> }> }) =>
        bookingReport.actions.find((action) => action.type === "QUEUE_SUPPLEMENTARY_INVOICE");
      const queued = (await withChange("queued")).bookingReport;
      expect(queueAction(queued)?.payload).toMatchObject({
        bookingModificationId: "mod_change",
        recordPayment: true,
        paymentIntentId: "pi_change",
      });
    });

    it.each(["running", "planned"] as const)(
      "MUTATION round 4 (1a): raises it unpaid where the capture's receipt may be recording it (%s)",
      async (receipt) => {
        const queueAction = (bookingReport: { actions: Array<{ type: string; payload: Record<string, unknown> }> }) =>
          bookingReport.actions.find((action) => action.type === "QUEUE_SUPPLEMENTARY_INVOICE");
        const report = (await withChange(receipt)).bookingReport;
        expect(queueAction(report)?.payload).toMatchObject({ bookingModificationId: "mod_change", recordPayment: false });
      },
    );

    it("MUTATION round 3 (F1): still reports a capture whose change's own invoice was raised UNPAID - the receipt records against it", async () => {
      const { bookingReport } = await run({
        booking: bookingWithChangeCapture({
          payment: { ...makeBooking().payment, amountCents: 18000, transactions: [changeCapture({ bookingModificationId: "mod_change" })] },
        }),
        operations: [
          makeOperation({ id: "op_change_invoice", queueType: "SUPPLEMENTARY_INVOICE", localModel: "BookingModification", localId: "mod_change", status: "SUCCEEDED", requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", paymentIntentId: null, recordPayment: false } }),
        ],
      });
      expect(finding(bookingReport)).toMatchObject({ details: expect.objectContaining({ paymentIntentId: "pi_change" }) });
    });
  });

  it("raises nothing while the receipt is queued or after it finished", async () => {
    for (const status of ["PENDING", "RUNNING", "SUCCEEDED", "CANCELLED"]) {
      const { bookingReport } = await run({ operations: [receiptOperation({ status })] });
      expect(finding(bookingReport)).toBeUndefined();
      expect(bookingReport.findings.find((entry) => entry.code === "BLOCKED_BY_XERO_OPERATION")).toBeUndefined();
    }
  });
});

describe("a bank payment's several live refund notes are judged together (#4328, INV-ADDPAY-043)", () => {
  // $100 refunded by bank transfer on a cancelled booking. The canonical note
  // cn_main records the first hand-back; each later hand-back or card refund
  // has its own per-refund note beside it.
  const cancelledBank = () =>
    makeBooking({
      status: "CANCELLED",
      payment: {
        ...makeBooking().payment,
        source: "INTERNET_BANKING",
        stripePaymentIntentId: null,
        stripePaymentMethodId: null,
        stripeCustomerId: null,
        status: "REFUNDED",
        refundedAmountCents: 10000,
        xeroRefundCreditNoteId: "cn_main",
      },
    });
  const canonicalNote = (amountCents: number) =>
    paymentLink({ id: "link_main", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_main", role: "REFUND_CREDIT_NOTE", metadata: { amountCents } });
  const perRefundNote = (id: string, amountCents: number, extra: Record<string, unknown> = {}) =>
    paymentLink({ id: `link_${id}`, xeroObjectType: "CREDIT_NOTE", xeroObjectId: id, role: "REFUND_CREDIT_NOTE", metadata: { amountCents, perDelta: true, ...extra } });
  const run = async (state: {
    links: any[];
    coveredCents: number;
    cashRefundCents?: number;
    lateCaptureExcludedCents?: number;
    neverReceivedExcludedCents?: number;
    unreadableResolvedOperationIds?: string[];
    apply?: boolean;
    paidBackRefundRequests?: { paymentId: string; amountCents: number; refundRequestId?: string }[];
  }) => {
    const deps = createDependencies({ bookings: [cancelledBank()], links: state.links, operations: [makePrimaryInvoiceCreateOperation()], paidBackRefundRequests: state.paidBackRefundRequests });
    const cashRefundCents = state.cashRefundCents ?? 10000;
    deps.readRefundCreditNoteGap = vi.fn().mockResolvedValue(refundCreditNoteGap({
      cashRefundCents,
      coveredCents: state.coveredCents,
      resolvedInXeroCents: 0,
      uncoveredCents: Math.max(0, cashRefundCents - state.coveredCents),
      paidAnotherWayUncoveredCents: 0,
      unreadableResolvedOperationIds: state.unreadableResolvedOperationIds ?? [],
      lateCaptureExcludedCents: state.lateCaptureExcludedCents ?? 0,
      neverReceivedExcludedCents: state.neverReceivedExcludedCents ?? 0,
    }));
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { apply: state.apply, dependencies: deps, scope: { all: true } });
    const booking = report.passes[0].bookings[0];
    return { deps, booking, mismatches: booking.findings.filter((finding) => finding.code === "XERO_AMOUNT_MISMATCH") };
  };
  const severalNotes = [canonicalNote(4000), perRefundNote("cn_back_1", 3000), perRefundNote("cn_back_2", 3000)];

  it("MUTATION: only a bank-transfer payment takes the several-notes path; a card payment keeps the canonical note's own comparison", async () => {
    const cancelledCard = makeBooking({
      status: "CANCELLED",
      payment: { ...cancelledBank().payment, source: "STRIPE" },
    });
    const deps = createDependencies({ bookings: [cancelledCard], links: severalNotes, operations: [makePrimaryInvoiceCreateOperation()] });
    deps.readRefundCreditNoteGap = vi.fn().mockResolvedValue(refundCreditNoteGap({
      cashRefundCents: 10000,
      coveredCents: 10000,
      resolvedInXeroCents: 0,
      uncoveredCents: 0,
      paidAnotherWayUncoveredCents: 0,
      unreadableResolvedOperationIds: [],
      lateCaptureExcludedCents: 0,
      neverReceivedExcludedCents: 0,
    }));
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });
    const mismatches = report.passes[0].bookings[0].findings.filter((finding) => finding.code === "XERO_AMOUNT_MISMATCH");
    // The several-notes path would find 10,000 covered and say nothing; the card
    // path compares the canonical note (4,000) alone, as before #4328.
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0].details).not.toHaveProperty("otherRefundNotes");
  });

  it("notes that together cover the cash refund raise no mismatch, queue and resize", async () => {
    const { deps, booking, mismatches } = await run({ links: severalNotes, coveredCents: 10000 });
    expect(mismatches).toEqual([]);
    expect(deps.readRefundCreditNoteGap).toHaveBeenCalledTimes(1);
    expect(booking.actions.map((action) => action.type)).not.toContain("QUEUE_REFUND_CREDIT_NOTE");
    expect(booking.actions.map((action) => action.type)).not.toContain("MARK_MANUAL_REVIEW");
  });

  it("notes that together fall short are one manual-review mismatch, and --apply enqueues nothing", async () => {
    const { deps, booking, mismatches } = await run({ links: severalNotes, coveredCents: 9000, apply: true });
    expect(mismatches).toEqual([
      expect.objectContaining({
        severity: "manual_review",
        safeToAutoApply: false,
        details: {
          paymentId: "payment_1",
          expectedAmountCents: 10000,
          coveredCents: 9000,
          cashRefundCandidateCents: 10000,
          paymentRefundedAmountCents: 10000,
          canonicalCreditNoteId: "cn_main",
          otherRefundNotes: [
            { creditNoteId: "cn_back_1", amountCents: 3000 },
            { creditNoteId: "cn_back_2", amountCents: 3000 },
          ],
        },
      }),
    ]);
    expect(mismatches[0].summary).toMatch(/notes together do not match/);
    expect(mismatches[0].actions.map((action) => action.type)).toEqual(["MARK_MANUAL_REVIEW"]);
    expect(booking.actions.map((action) => action.type)).not.toContain("QUEUE_REFUND_CREDIT_NOTE");
    expect(deps.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
  });

  it("coverage that cannot be read is a manual-review finding, never the canonical note's own comparison", async () => {
    const deps = createDependencies({ bookings: [cancelledBank()], links: severalNotes, operations: [makePrimaryInvoiceCreateOperation()] });
    deps.readRefundCreditNoteGap = vi.fn().mockRejectedValue(new Error("database unavailable"));
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });
    const mismatches = report.passes[0].bookings[0].findings.filter((finding) => finding.code === "XERO_AMOUNT_MISMATCH");
    expect(mismatches).toEqual([
      expect.objectContaining({ severity: "manual_review", safeToAutoApply: false, details: expect.objectContaining({ coveredCents: null, expectedAmountCents: null, cashRefundCandidateCents: 10000 }) }),
    ]);
    expect(mismatches[0].summary).toMatch(/could not be totalled/);
  });

  it("notes that cover the cash a note may answer raise nothing, when a late capture's refund Xero never received is left out", async () => {
    // $100 refunded, $20 of it a late capture's refund no note may answer: the
    // notes' $80 is the whole of what they should cover (INV-PAY-110).
    const { mismatches } = await run({ links: [canonicalNote(4000), perRefundNote("cn_back_1", 4000)], coveredCents: 8000, cashRefundCents: 8000, lateCaptureExcludedCents: 2000 });
    expect(mismatches).toEqual([]);
  });

  it("MUTATION: notes covering a late capture's refund Xero never received are one mismatch against the cash less that refund", async () => {
    const { mismatches } = await run({ links: [canonicalNote(4000), perRefundNote("cn_back_1", 6000)], coveredCents: 10000, cashRefundCents: 8000, lateCaptureExcludedCents: 2000 });
    expect(mismatches).toEqual([expect.objectContaining({ details: expect.objectContaining({ expectedAmountCents: 8000, coveredCents: 10000 }) })]);
  });

  it("#4322: notes that leave out a never-received capture's refund raise nothing; the same notes judged without that exclusion would", async () => {
    // $100 refunded, $20 of it the refund of a superseded card capture the
    // bank-transfer invoice never received: no note may answer it (INV-PAY-110).
    const { mismatches } = await run({ links: [canonicalNote(4000), perRefundNote("cn_back_1", 4000)], coveredCents: 8000, cashRefundCents: 8000, neverReceivedExcludedCents: 2000 });
    expect(mismatches).toEqual([]);
    const { mismatches: unexcluded } = await run({ links: [canonicalNote(4000), perRefundNote("cn_back_1", 4000)], coveredCents: 8000, cashRefundCents: 8000 });
    expect(unexcluded).toEqual([expect.objectContaining({ details: expect.objectContaining({ expectedAmountCents: 10000, coveredCents: 8000 }) })]);
  });

  it("MUTATION: #4322: both exclusions come off the cash refund together", async () => {
    const { mismatches } = await run({ links: [canonicalNote(3000), perRefundNote("cn_back_1", 3000)], coveredCents: 6000, cashRefundCents: 6000, lateCaptureExcludedCents: 2000, neverReceivedExcludedCents: 2000 });
    expect(mismatches).toEqual([]);
  });

  it("notes are judged against the local cash refund, not the reader's note-eligible cash, which leaves out the canonical note's hand-back once a card refund is recorded", async () => {
    // A card refund row puts the reader on its card ledger: its note-eligible
    // cash counts the card refund and own-note hand-backs ($50), never the
    // first hand-back the canonical note answers - so it is not the notes' match.
    const { mismatches } = await run({ links: [canonicalNote(5000), perRefundNote("cn_back_1", 3000), perRefundNote("cn_card", 2000)], coveredCents: 10000, cashRefundCents: 5000 });
    expect(mismatches).toEqual([]);
  });

  it("a hand-resolved note with no readable amount is coverage that could not be totalled, never a disagreement", async () => {
    const { deps, mismatches } = await run({ links: severalNotes, coveredCents: 7000, unreadableResolvedOperationIds: ["op_resolved_unreadable"], apply: true });
    expect(mismatches).toEqual([
      expect.objectContaining({ severity: "manual_review", safeToAutoApply: false, details: expect.objectContaining({ coveredCents: null, expectedAmountCents: null }) }),
    ]);
    expect(mismatches[0].summary).toMatch(/could not be totalled/);
    expect(mismatches[0].actions.map((action) => action.type)).toEqual(["MARK_MANUAL_REVIEW"]);
    expect(deps.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
  });

  it("a confirmed bank booking with several notes reads its coverage once, for this check", async () => {
    const deps = createDependencies({
      bookings: [{ ...cancelledBank(), status: "CONFIRMED" }],
      links: severalNotes,
      operations: [makePrimaryInvoiceCreateOperation()],
    });
    deps.readRefundCreditNoteGap = vi.fn().mockResolvedValue(refundCreditNoteGap({ cashRefundCents: 10000, coveredCents: 10000, resolvedInXeroCents: 0, uncoveredCents: 0, paidAnotherWayUncoveredCents: 0, unreadableResolvedOperationIds: [], lateCaptureExcludedCents: 0, neverReceivedExcludedCents: 0 }));
    const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { dependencies: deps, scope: { all: true } });
    expect(deps.readRefundCreditNoteGap).toHaveBeenCalledTimes(1);
    expect(report.passes[0].bookings[0].findings.map((finding) => finding.code)).not.toContain("XERO_AMOUNT_MISMATCH");
  });

  it("the canonical note alone matching the cash refund raises nothing", async () => {
    const { mismatches } = await run({ links: [canonicalNote(10000)], coveredCents: 0 });
    expect(mismatches).toEqual([]);
  });

  it("the canonical note alone short of the cash refund still raises the canonical mismatch", async () => {
    const { mismatches } = await run({ links: [canonicalNote(5000)], coveredCents: 5000 });
    expect(mismatches).toEqual([
      expect.objectContaining({
        summary: "The refund credit-note amount evidence does not match the local cash refund amount.",
        details: expect.objectContaining({ xeroObjectId: "cn_main", expectedAmountCents: 10000 }),
      }),
    ]);
  });

  it("a voided per-refund note leaves the payment on the single-note check", async () => {
    // The mirror link is still active; Xero's recorded VOIDED status is what retires it.
    const { mismatches } = await run({ links: [canonicalNote(10000), perRefundNote("cn_voided", 3000, { status: "VOIDED" })], coveredCents: 0 });
    expect(mismatches).toEqual([]);
  });

  it("a refund request's paid-back cash leaves no candidate to compare, beside a live per-refund note", async () => {
    const { mismatches } = await run({
      links: [canonicalNote(4000), perRefundNote("cn_back_1", 3000)],
      coveredCents: 0,
      paidBackRefundRequests: [{ paymentId: "payment_1", amountCents: 3000, refundRequestId: "rr_1" }],
    });
    expect(mismatches).toEqual([]);
  });
});

describe("#5220: the repair tool's run of the keep's decision on a retired change invoice", () => {
  const action = () => ({
    key: "queue:kept-late-capture-record:task_kept",
    bookingId: "booking_1",
    type: "QUEUE_KEPT_LATE_CAPTURE_RECORD" as const,
    description: "",
    safeToAutoApply: true,
    payload: { manualRefundTaskId: "task_kept", bookingId: "booking_1", paymentIntentId: "pi_kept" },
    status: "planned" as const,
    resultMessage: null as string | null,
  });
  const run = async (plan: unknown, alerted: string | null = "sent") => {
    const order: string[] = [];
    const deps = {
      prisma: { $transaction: async (fn: (tx: unknown) => unknown) => { const out = await fn({}); order.push("commit"); return out; } },
      planKeptLateCaptureXeroRecord: vi.fn().mockResolvedValue(plan),
      alertKeptCaptureRefusal: vi.fn(async () => { order.push("alert"); return alerted; }),
    };
    const planned = action();
    await applyKeptChangeCaptureRecordAction(planned as never, deps as never);
    return { planned, deps, order };
  };

  it("emails the officer for a refusal the decision stamped, after its commit", async () => {
    const plan = {
      kind: "change-payment",
      paymentIntentId: "pi_kept",
      refusalAlert: { operationId: "op_retired", localModel: "BookingModification", localId: "mod_change", paymentIntentId: "pi_kept", reason: "short-of-ask", wasRetired: true },
    };
    const { planned, deps, order } = await run(plan);
    expect(deps.alertKeptCaptureRefusal).toHaveBeenCalledWith(plan);
    expect(order).toEqual(["commit", "alert"]);
    expect(planned.status).toBe("skipped");
    // Not "a change invoice already answers": no invoice was issued, and the report says so.
    expect(planned.resultMessage).toContain("could not be re-issued");
    expect(planned.resultMessage).toContain("an officer was emailed");
  });

  // #5312: the report says an officer was emailed only when the email went out.
  for (const [alerted, says] of [
    ["undelivered", "the officer's email could not be sent"],
    ["queued-for-retry", "the officer's email did not send and is queued to retry"],
    ["no-recipients", "no officer was emailed"],
    ["skipped-by-policy", "no officer was emailed"],
  ] as const) {
    it(`a refusal whose officer email was ${alerted} never reports one emailed`, async () => {
      const plan = {
        kind: "change-payment",
        paymentIntentId: "pi_kept",
        refusalAlert: { operationId: "op_retired", localModel: "BookingModification", localId: "mod_change", paymentIntentId: "pi_kept", reason: "short-of-ask", wasRetired: true },
      };
      const { planned } = await run(plan, alerted);
      expect(planned.status).toBe("skipped");
      expect(planned.resultMessage).toContain("marked captured");
      expect(planned.resultMessage).toContain(says);
      expect(planned.resultMessage).not.toContain("an officer was emailed");
    });
  }

  it("reports the receipt it queued beside a revived unpaid invoice", async () => {
    const { planned } = await run({ kind: "change-payment", paymentIntentId: "pi_kept", receiptQueueOperationId: "op_receipt" });
    expect(planned).toMatchObject({ status: "queued", resultMessage: expect.stringContaining("op_receipt") });
    expect(planned.resultMessage).toContain("receipt");
  });
});
