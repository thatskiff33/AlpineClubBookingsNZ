/**
 * #3953 (`INV-PAY-139`): a booking change's card capture that nothing else
 * records is recorded against the Xero invoice that bills it - the gap invoice
 * where the capture's change is one it bills for, otherwise the primary -
 * capped at what Xero shows due, once, by one recorder, and refused with an
 * officer told wherever the figures do not fit.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUniqueOperation: vi.fn(),
  findFirstOperation: vi.fn(),
  findManyOperation: vi.fn(),
  countOperation: vi.fn(),
  updateOperation: vi.fn(),
  updateManyOperation: vi.fn(),
  findFirstLink: vi.fn(),
  findManyLink: vi.fn(),
  findUniqueTransaction: vi.fn(),
  findManyTransaction: vi.fn(),
  findUniqueOrThrowPayment: vi.fn(),
  findFirstRefund: vi.fn(),
  transaction: vi.fn(),
  completeXeroSyncOperation: vi.fn(),
  failXeroSyncOperation: vi.fn(),
  startXeroSyncOperation: vi.fn(),
  sendAdminXeroSyncErrorAlert: vi.fn(),
  readCaptureRecorder: vi.fn(),
  lateCaptureRefundState: vi.fn(),
  cardSettleAppliedCreditCents: vi.fn(),
  recheckPrimaryInvoiceWorthGap: vi.fn(),
  appMayStillBillShortfall: vi.fn(),
  // ALP-1328: the shortfall's own invoice that may still reach Xero, and the move of an unlinked one.
  readQueuedGapInvoiceCovering: vi.fn(),
  followSupersededAskInvoicesSafely: vi.fn(),
  supersededAskCancelInFlight: vi.fn(),
  lockSupplementaryInvoiceAnchor: vi.fn(),
  // Round 9: reads inside the switch's and the plan store's transactions.
  txFindFirstLink: vi.fn(),
  txFindManyModification: vi.fn(),
  txFindManyLink: vi.fn(),
  // #4324: the capture's approval task, and what a kept capture's receipt does once recorded.
  findUniqueTask: vi.fn(),
  creditBackLateCaptureRefunds: vi.fn(),
  queueWaitingPaidAnotherWayNote: vi.fn(),
  // #4494: the unpaid payload a gap invoice's payment overlapping the credit-release sweep's share is sent with.
  unpaidGapPayloadIfOverlapping: vi.fn(),
  // #4381: whether the capture's approved refund was closed paid another way.
  findLateCaptureRefundPaidAnotherWay: vi.fn(async (): Promise<unknown> => null),
}));
// #4525 (M13): each leg's capture receipt; the recorder has its own suite.
const captureReceipts = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock("@/lib/member-money/doors", () => ({ recordCaptureReceiptManifest: captureReceipts.record }));

vi.mock("@/lib/credit-release-xero-payment", () => ({
  unpaidGapPayloadIfOverlapping: mocks.unpaidGapPayloadIfOverlapping,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    xeroSyncOperation: {
      findUnique: mocks.findUniqueOperation,
      findFirst: mocks.findFirstOperation,
      findMany: mocks.findManyOperation,
      count: mocks.countOperation,
      update: mocks.updateOperation,
      updateMany: mocks.updateManyOperation,
    },
    xeroObjectLink: { findFirst: mocks.findFirstLink, findMany: mocks.findManyLink },
    paymentTransaction: { findUnique: mocks.findUniqueTransaction, findMany: mocks.findManyTransaction },
    payment: { findUniqueOrThrow: mocks.findUniqueOrThrowPayment },
    paymentRefund: { findFirst: mocks.findFirstRefund },
    manualRefundTask: { findUnique: mocks.findUniqueTask },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/late-capture-refund-credit-note", () => ({ creditBackLateCaptureRefunds: mocks.creditBackLateCaptureRefunds }));
vi.mock("@/lib/paid-another-way-receipt-note", () => ({ queueWaitingPaidAnotherWayNote: mocks.queueWaitingPaidAnotherWayNote }));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/email", () => ({ sendAdminXeroSyncErrorAlert: mocks.sendAdminXeroSyncErrorAlert }));
vi.mock("@/lib/club-time-zone-runtime", () => ({
  readClubTimeZoneOutsideRequest: vi.fn().mockResolvedValue("Pacific/Auckland"),
}));
vi.mock("@/lib/club-format-server", () => ({
  clubFormatValues: vi.fn().mockResolvedValue({ currencyCode: "NZD", locale: "en-NZ" }),
}));
vi.mock("@/lib/utils", () => ({ formatCents: (cents: number) => `$${(cents / 100).toFixed(2)}` }));
vi.mock("@/lib/xero-sync", () => ({
  buildXeroIdempotencyKey: (...parts: unknown[]) => parts.join(":"),
  completeXeroSyncOperation: mocks.completeXeroSyncOperation,
  failXeroSyncOperation: mocks.failXeroSyncOperation,
  sanitizeForJson: (value: unknown) => value,
  startXeroSyncOperation: mocks.startXeroSyncOperation,
  upsertXeroObjectLink: vi.fn(),
}));
vi.mock("@/lib/additional-capture-recorder", () => ({ readCaptureRecorder: mocks.readCaptureRecorder }));
vi.mock("@/lib/xero-supplementary-invoice-late-capture", () => ({
  lateCaptureRefundState: mocks.lateCaptureRefundState,
}));
vi.mock("@/lib/xero-primary-invoice-fee-gap", () => ({
  cardSettleAppliedCreditCents: mocks.cardSettleAppliedCreditCents,
  // The real cap, so the applied credit's reservation is exercised here.
  primaryInvoiceStripeCashCents: (input: { netCapturedCents: number; amountDueCents: number | null; appliedCreditCents: number }) =>
    input.amountDueCents === null
      ? input.netCapturedCents
      : Math.max(0, Math.min(input.netCapturedCents, input.amountDueCents - input.appliedCreditCents)),
  recheckPrimaryInvoiceWorthGap: mocks.recheckPrimaryInvoiceWorthGap,
}));
vi.mock("@/lib/xero-primary-invoice-gap-anchors", async (importOriginal) => ({
  ...(await importOriginal<typeof GapAnchors>()),
  readQueuedGapInvoiceCovering: mocks.readQueuedGapInvoiceCovering,
}));
vi.mock("@/lib/superseded-ask-invoice-carry", () => ({
  followSupersededAskInvoicesSafely: mocks.followSupersededAskInvoicesSafely,
  supersededAskCancelInFlight: mocks.supersededAskCancelInFlight,
}));
vi.mock("@/lib/xero-primary-invoice-review-task", () => ({ appMayStillBillShortfall: mocks.appMayStillBillShortfall }));
vi.mock("@/lib/xero-supplementary-invoice-enqueue", () => ({
  lockSupplementaryInvoiceAnchor: mocks.lockSupplementaryInvoiceAnchor,
}));
vi.mock("@/lib/late-capture-paid-another-way", () => ({
  findLateCaptureRefundPaidAnotherWay: mocks.findLateCaptureRefundPaidAnotherWay,
}));

import type * as GapAnchors from "@/lib/xero-primary-invoice-gap-anchors";
import {
  ADDITIONAL_CAPTURE_RECEIPT_REFUSED_CODE,
  recordAdditionalCaptureReceipt,
  type AdditionalCaptureReceiptProviders,
} from "@/lib/additional-capture-xero-receipt";
import {
  enqueueAdditionalCaptureReceiptOperation,
  queueReceiptsForUnrecordedCaptures,
} from "@/lib/additional-capture-receipt-enqueue";
import { readAdditionalCaptureReceiptPayload } from "@/lib/additional-capture-receipt-payload";
import { fillAdditionalCaptureReceiptLegs, invoiceIdsForReceiptTargets, sameInvoiceIds } from "@/lib/additional-capture-receipt-legs";
import {
  ADDITIONAL_CAPTURE_RECEIPT_PLANNING_CODE,
  ADDITIONAL_CAPTURE_RECEIPT_WAITING_CODE,
  supplementaryReplayMayRecordPayment,
} from "@/lib/additional-capture-receipt-gate";
import { ADDITIONAL_CAPTURE_PAYMENT_ROLE } from "@/lib/additional-capture-receipt-link";
import { buildEditFinancialReviewChargeReason } from "@/lib/payment-recovery-keys";
import { supplementaryInvoicesTakenBackFromWhere } from "@/lib/supplementary-invoice-parked-from";
import { XeroAppliedCreditOperationBusyError } from "@/lib/xero-applied-credit-operation-serialization";
import { TEST_XERO_CLAIMED_AT, xeroClaim } from "@/lib/__tests__/helpers/xero-claim";

const PRIMARY = "11111111-1111-4111-8111-111111111111";
const GAP = "22222222-2222-4222-8222-222222222222";
const PAYLOAD = {
  queueType: "ADDITIONAL_CAPTURE_RECEIPT",
  bookingId: "booking_1",
  paymentId: "payment_1",
  paymentTransactionId: "ptx_1",
  paymentIntentId: "pi_change",
};

/** `amountDue` in cents here; Xero sends major units, so the fake divides. */
type InvoiceState = { status?: string; amountDue: number; payments?: Array<Record<string, unknown>> };
let invoices: Record<string, InvoiceState>;
let order: string[];
/** The other writers `waitForOtherWriters` and the primary's own-payment check read. */
let rows: {
  otherReceiptRunning: boolean;
  createRunning: boolean;
  primaryCreate: { status: string; responsePayload: unknown; manuallyResolvedAt: Date | null } | null;
};

function providers(): AdditionalCaptureReceiptProviders & { createXeroPaymentForInvoice: ReturnType<typeof vi.fn> } {
  return {
    getAuthenticatedXeroClient: vi.fn().mockResolvedValue({
      tenantId: "tenant_1",
      xero: {
        accountingApi: {
          getInvoice: vi.fn(async (_tenant: string, id: string) => {
            const state = invoices[id];
            return {
              body: {
                invoices: state
                  ? [{ invoiceID: id, status: state.status ?? "AUTHORISED", amountDue: state.amountDue / 100, payments: state.payments ?? [] }]
                  : [],
              },
            };
          }),
        },
      },
    }),
    callXeroApi: vi.fn(async (call: () => Promise<unknown>) => call()) as never,
    createXeroPaymentForInvoice: vi.fn(async () => {
      order.push("createPayment");
      return `xero_payment_${order.filter((step) => step === "createPayment").length}`;
    }),
    readStripeCaptureDocumentDate: vi.fn().mockResolvedValue("2026-06-30"),
  };
}

function capture(overrides: Record<string, unknown> = {}, booking = "CONFIRMED", paymentSource = "STRIPE") {
  return {
    kind: "ADDITIONAL",
    source: "STRIPE",
    status: "SUCCEEDED",
    amountCents: 8000,
    stripePaymentIntentId: "pi_change",
    bookingModificationId: "mod_change",
    payment: {
      id: "payment_1",
      source: paymentSource,
      status: "SUCCEEDED",
      amountCents: 38000,
      refundedAmountCents: 0,
      creditAppliedCents: 0,
      xeroInvoiceId: PRIMARY,
      booking: { status: booking },
    },
    ...overrides,
  };
}

const PRIMARY_TARGET = { kind: "PRIMARY_INVOICE", operation: null, link: null };
/** `target` is the old single invoice. The receipt now walks that invoice, then the primary. */
const receiptRecorder = (overrides: Record<string, unknown> = {}) => {
  const { target, targets, ...rest } = overrides;
  const chain =
    targets ??
    (target && typeof target === "object" && (target as { kind?: string }).kind !== "PRIMARY_INVOICE"
      ? [target, PRIMARY_TARGET]
      : [PRIMARY_TARGET]);
  return {
    kind: "receipt",
    figures: { operationId: "op_primary", atLink: { xeroInvoiceId: PRIMARY, paymentIntentIdsRecordedAtLink: ["pi_primary"] } },
    gap: null,
    gapBillsChange: false,
    // As `gapShareOfCapture` answers: all of it for one of the gap's own changes, else none.
    gapMayTakeCents: rest.gapBillsChange ? 8000 : 0,
    heldForGap: Boolean(rest.gapBillsChange),
    targets: chain,
    alreadyRecordedCents: 0,
    ...rest,
  };
};
const gapInXero = (status = "SUCCEEDED", recordPayment = false) => ({
  operation: { id: "op_gap", status, requestPayload: { recordPayment }, responsePayload: {}, manuallyResolvedAt: null },
  link: { id: "link_gap", xeroObjectId: GAP, active: status === "SUCCEEDED" || status === "PARTIAL" },
  anchorIds: ["mod_change"],
});
/** What an officer reads where 20.00 of the 80.00 is another writer's, the failed invoice's own included. */
const LEFT_TO_OTHERS =
  "The app leaves $20.00 of this payment to another Xero invoice, payment or operation, so this is about the other $60.00. Before you record any of it by hand, look for that $20.00 in Xero: if it is there, or its own operation is still to run or be retried, record no more than $60.00; if neither, record that $20.00 too.";
/** The recorder's answer where the gap invoice bills the capture's change (C). */
const gapTarget = (status = "SUCCEEDED") => {
  const gap = gapInXero(status);
  return receiptRecorder({ gap, gapBillsChange: true, target: { kind: "GAP_INVOICE", operation: gap.operation, link: gap.link } });
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.unpaidGapPayloadIfOverlapping.mockResolvedValue(null);
  mocks.readQueuedGapInvoiceCovering.mockResolvedValue({ queueOperationId: "op_gap" });
  mocks.followSupersededAskInvoicesSafely.mockResolvedValue({ moved: 0 });
  mocks.supersededAskCancelInFlight.mockResolvedValue(false);
  mocks.countOperation.mockResolvedValue(1);
  mocks.findLateCaptureRefundPaidAnotherWay.mockResolvedValue(null);
  order = [];
  invoices = { [PRIMARY]: { amountDue: 8000 } };
  rows = { otherReceiptRunning: false, createRunning: false, primaryCreate: { status: "SUCCEEDED", responsePayload: {}, manuallyResolvedAt: null } };
  mocks.findUniqueOperation.mockResolvedValue({ requestPayload: PAYLOAD });
  mocks.findFirstOperation.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
    if (where.queueType === "ADDITIONAL_CAPTURE_RECEIPT") return rows.otherReceiptRunning ? { id: "op_other" } : null;
    if (where.status === "RUNNING") return rows.createRunning ? { id: "op_create" } : null;
    if (where.xeroObjectId) return rows.primaryCreate;
    return null;
  });
  mocks.findManyOperation.mockResolvedValue([]);
  mocks.findFirstLink.mockResolvedValue(null);
  mocks.findManyLink.mockResolvedValue([]);
  mocks.findUniqueTransaction.mockResolvedValue(capture());
  mocks.findFirstRefund.mockResolvedValue(null);
  mocks.findUniqueOrThrowPayment.mockResolvedValue({ source: "STRIPE", status: "SUCCEEDED", amountCents: 38000, refundedAmountCents: 0, creditAppliedCents: 0 });
  mocks.lateCaptureRefundState.mockResolvedValue("kept");
  mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder());
  mocks.cardSettleAppliedCreditCents.mockResolvedValue(0);
  mocks.recheckPrimaryInvoiceWorthGap.mockResolvedValue({
    gapCents: 0,
    queueOperationId: null,
    alreadyQueued: false,
    cashTakenCents: 0,
    reviewOperationId: null,
  });
  mocks.updateOperation.mockResolvedValue({});
  mocks.updateManyOperation.mockImplementation(async (args: { data?: { requestPayload?: { plan?: unknown } } }) => {
    if (args?.data?.requestPayload?.plan) order.push("storePlan");
    return { count: 1 };
  });
  // Round 4: the planning gate runs on a transaction of its own; round 6: so
  // does storing the decision, and switching another invoice unpaid.
  mocks.transaction.mockImplementation(async (fn: (client: unknown) => unknown) =>
    fn({
      xeroSyncOperation: {
        findFirst: mocks.findFirstOperation,
        findUnique: mocks.findUniqueOperation,
        findMany: mocks.findManyOperation,
        update: mocks.updateOperation,
        updateMany: mocks.updateManyOperation,
      },
      xeroObjectLink: { findFirst: mocks.txFindFirstLink, findMany: mocks.txFindManyLink },
      bookingModification: { findMany: mocks.txFindManyModification },
      paymentTransaction: { findMany: mocks.findManyTransaction },
      manualRefundTask: { findUnique: mocks.findUniqueTask },
    }),
  );
  mocks.findUniqueTask.mockResolvedValue(null);
  mocks.txFindFirstLink.mockResolvedValue(null);
  mocks.txFindManyModification.mockResolvedValue([]);
  mocks.txFindManyLink.mockResolvedValue([]);
});

const run = (seam = providers()) => recordAdditionalCaptureReceipt({ syncOperation: xeroClaim("op_receipt") }, seam);
const storedPlan = () =>
  mocks.updateManyOperation.mock.calls.map((call) => call[0]?.data?.requestPayload?.plan).find((plan) => plan != null);
const planStoreCall = () => mocks.updateManyOperation.mock.calls.find((call) => call[0]?.data?.requestPayload?.plan)?.[0];
const expectRefused = (reason: string) => {
  expect(mocks.failXeroSyncOperation).toHaveBeenCalledWith(
    expect.objectContaining({ id: "op_receipt" }),
    expect.any(Error),
    expect.objectContaining({ refused: reason }),
    expect.objectContaining({ lastErrorMessage: expect.stringContaining("was not recorded in Xero") }),
  );
  expect(mocks.updateManyOperation).toHaveBeenCalledWith({
    where: { id: "op_receipt", status: "FAILED", startedAt: TEST_XERO_CLAIMED_AT },
    data: { lastErrorCode: ADDITIONAL_CAPTURE_RECEIPT_REFUSED_CODE },
  });
  expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledTimes(1);
};
const expectWait = async (seam = providers()) => {
  const error = await run(seam).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(XeroAppliedCreditOperationBusyError);
  expect(error).toMatchObject({ waitCode: ADDITIONAL_CAPTURE_RECEIPT_WAITING_CODE });
  expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
  expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
};

describe("fillAdditionalCaptureReceiptLegs", () => {
  it("skips a candidate with no room and caps the next at its room", () => {
    expect(
      fillAdditionalCaptureReceiptLegs(8000, [
        { target: "GAP_INVOICE", invoiceId: GAP, roomCents: 0 },
        { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, roomCents: 5000 },
      ]),
    ).toEqual([{ target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 5000 }]);
  });

  it("chooses nothing where no invoice has room or nothing was captured", () => {
    expect(fillAdditionalCaptureReceiptLegs(8000, [{ target: "PRIMARY_INVOICE", invoiceId: PRIMARY, roomCents: 0 }])).toEqual([]);
    expect(fillAdditionalCaptureReceiptLegs(0, [{ target: "PRIMARY_INVOICE", invoiceId: PRIMARY, roomCents: 100 }])).toEqual([]);
  });

  it("fills each invoice only up to its room, and never the same invoice twice", () => {
    const legs = fillAdditionalCaptureReceiptLegs(8000, [
      { target: "CHANGE_INVOICE", invoiceId: "inv_a", roomCents: 5000 },
      { target: "CHANGE_INVOICE", invoiceId: "inv_a", roomCents: 5000 },
      { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, roomCents: 10000 },
    ]);
    expect(legs).toEqual([
      { target: "CHANGE_INVOICE", invoiceId: "inv_a", amountCents: 5000 },
      { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 3000 },
    ]);
    expect(legs.reduce((sum, leg) => sum + leg.amountCents, 0)).toBe(8000);
  });

  it("counts an invoice moved onto the capture before it reaches Xero as a change of target", () => {
    const primaryOnly = invoiceIdsForReceiptTargets([{ kind: "PRIMARY_INVOICE", operation: null, link: null }], PRIMARY);
    const afterMove = invoiceIdsForReceiptTargets(
      [
        { kind: "CHANGE_INVOICE", operation: { id: "op_a" }, link: null },
        { kind: "PRIMARY_INVOICE", operation: null, link: null },
      ],
      PRIMARY,
    );
    expect(afterMove).toEqual(["pending:op_a", PRIMARY]);
    expect(sameInvoiceIds(afterMove, primaryOnly)).toBe(false);
  });
});

describe("the stored plan's credit-release share (#4380)", () => {
  const payload = (plan: Record<string, unknown>) => ({
    queueType: "ADDITIONAL_CAPTURE_RECEIPT", bookingId: "b1", paymentId: "p1", paymentTransactionId: "ptx_1", paymentIntentId: "pi_1",
    plan: { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 5000, capturedCents: 5000, date: "2026-06-30", ...plan },
  });

  it("reads it where stored, is absent on a plan from before it was stored, and makes a plan with a bad one unreadable", () => {
    expect(readAdditionalCaptureReceiptPayload(payload({ creditReleaseCents: 3000 }))?.plan?.creditReleaseCents).toBe(3000);
    expect(readAdditionalCaptureReceiptPayload(payload({}))?.plan).not.toHaveProperty("creditReleaseCents");
    expect(readAdditionalCaptureReceiptPayload(payload({ creditReleaseCents: -1 }))).toBeNull();
  });
});

describe("recordAdditionalCaptureReceipt", () => {
  it("records the capture against the primary invoice that bills it, its decision stored before Xero is asked", async () => {
    const seam = providers();

    await expect(run(seam)).resolves.toBe("xero_payment_1");

    expect(order).toEqual(["storePlan", "createPayment"]);
    expect(storedPlan()).toEqual({
      target: "PRIMARY_INVOICE",
      invoiceId: PRIMARY,
      amountCents: 8000,
      capturedCents: 8000,
      date: "2026-06-30",
      legs: [{ target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 8000 }],
      targetInvoiceIds: [PRIMARY],
      creditReleaseCents: 0,
    });
    expect(planStoreCall()).toEqual(
      expect.objectContaining({
        where: { id: "op_receipt", status: "RUNNING", startedAt: TEST_XERO_CLAIMED_AT, lastErrorCode: ADDITIONAL_CAPTURE_RECEIPT_PLANNING_CODE },
      }),
    );
    expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        localModel: "PaymentTransaction",
        localId: "ptx_1",
        invoiceId: PRIMARY,
        amountCents: 8000,
        idempotencyKey: `payment-intent:pi_change:additional-capture-payment:${PRIMARY}:v1`,
        reference: "Stripe pi_change",
        role: ADDITIONAL_CAPTURE_PAYMENT_ROLE,
        date: "2026-06-30",
      }),
    );
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_receipt" }),
      expect.objectContaining({
        xeroObjectType: "PAYMENT",
        xeroObjectId: "xero_payment_1",
        extraLinks: [expect.objectContaining({ role: ADDITIONAL_CAPTURE_PAYMENT_ROLE, localId: "ptx_1" })],
      }),
    );
    expect(mocks.sendAdminXeroSyncErrorAlert).not.toHaveBeenCalled();
  });

  it("records it against the #3980 gap invoice where the capture's change is one the gap bills for", async () => {
    invoices[GAP] = { amountDue: 8000 };
    mocks.readCaptureRecorder.mockResolvedValue(gapTarget());
    const seam = providers();

    await run(seam);

    expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: GAP, amountCents: 8000 }));
    expect(storedPlan()).toEqual(expect.objectContaining({ target: "GAP_INVOICE" }));
    expect(mocks.recheckPrimaryInvoiceWorthGap).not.toHaveBeenCalled();
  });

  it("records it against the primary, never the gap invoice, where the gap bills another change (C)", async () => {
    invoices[GAP] = { amountDue: 8000 };
    mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ gap: gapInXero(), target: null }));
    const seam = providers();

    await run(seam);

    expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: PRIMARY }));
    expect(mocks.recheckPrimaryInvoiceWorthGap).not.toHaveBeenCalled();
  });

  it("leaves room on the primary for the applied credit its settle still allocates there", async () => {
    invoices[PRIMARY] = { amountDue: 10000 };
    mocks.cardSettleAppliedCreditCents.mockResolvedValue(4000);
    const seam = providers();

    await run(seam);

    expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 6000 }));
    // The 20.00 the invoice could not take is told to an officer, with both figures.
    expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(
      expect.objectContaining({ errorMessage: expect.stringContaining("$20.00") }),
    );
  });

  it("records only the part the primary's or the gap invoice's own payment did not take (F2)", async () => {
    // The primary's payment reached 30.00 of it, or the gap invoice's took that much (F2).
    mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ alreadyRecordedCents: 3000 }));
    const seam = providers();

    await run(seam);

    expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 5000 }));
    expect(storedPlan()).toEqual(expect.objectContaining({ capturedCents: 5000 }));
  });

  it("MUTATION #4380: stores the credit-release sweep's share it left out, so a refund note is sized by it after the share is gone", async () => {
    // 30.00 of the 80.00 is the sweep's: the receipt records 50.00 and says why.
    mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ alreadyRecordedCents: 3000, creditReleaseCents: 3000 }));
    await run(providers());
    expect(storedPlan()).toEqual(expect.objectContaining({ capturedCents: 5000, creditReleaseCents: 3000 }));
  });

  describe("one recorder per capture (review round 1)", () => {
    it.each([
      ["the primary invoice's own payment", { kind: "primary-invoice" }, "recorded-by-primary-invoice"],
      ["a supplementary invoice for the change, or naming or covering it", { kind: "supplementary-invoice", operationId: "op_supp" }, "recorded-by-supplementary-invoice"],
      ["the credit-release sweep (#4253)", { kind: "credit-release-sweep" }, "recorded-by-credit-release-sweep"],
    ])("stands down, writing nothing to Xero, where %s records it", async (_label, recorder, skipped) => {
      mocks.readCaptureRecorder.mockResolvedValue(recorder);
      const seam = providers();

      await expect(run(seam)).resolves.toBeNull();

      expect(seam.getAuthenticatedXeroClient).not.toHaveBeenCalled();
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
        expect.objectContaining({ id: "op_receipt" }),
        expect.objectContaining({ status: "SUCCEEDED", responsePayload: expect.objectContaining({ skipped }) }),
      );
    });

    it("asks who records it with the capture's own change", async () => {
      await run();
      expect(mocks.readCaptureRecorder).toHaveBeenCalledWith({
        bookingId: "booking_1",
        primaryInvoiceId: PRIMARY,
        paymentIntentId: "pi_change",
        bookingModificationId: "mod_change",
      });
    });

    it("waits while another receipt for the booking is being recorded (D)", async () => {
      rows.otherReceiptRunning = true;
      await expectWait();
      expect(mocks.readCaptureRecorder).not.toHaveBeenCalled();
    });

    it("passes a gate under the booking's anchor lock: waits for a LIVE receipt past it, else stamps its own row (round 4, item 2)", async () => {
      await run();
      expect(mocks.lockSupplementaryInvoiceAnchor).toHaveBeenCalledWith(expect.anything(), "booking_1");
      const gateRead = mocks.findFirstOperation.mock.calls.map((call) => call[0].where).find((where) => where.queueType === "ADDITIONAL_CAPTURE_RECEIPT");
      expect(gateRead).toMatchObject({
        id: { not: "op_receipt" },
        lastErrorCode: "ADDITIONAL_CAPTURE_RECEIPT_PLANNING",
        status: "RUNNING",
        // Live only: a dead row past the staleness threshold blocks nothing (C1).
        startedAt: { gte: expect.any(Date) },
      });
      expect(gateRead).not.toHaveProperty("AND");
      expect(mocks.updateManyOperation).toHaveBeenCalledWith({
        where: { id: "op_receipt", status: "RUNNING" },
        data: { lastErrorCode: "ADDITIONAL_CAPTURE_RECEIPT_PLANNING" },
      });
      expect(mocks.lockSupplementaryInvoiceAnchor.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.readCaptureRecorder.mock.invocationCallOrder[0],
      );
      // A create dead past the staleness threshold blocks nothing.
      const createRead = mocks.findFirstOperation.mock.calls.map((call) => call[0].where).find((where) => where.correlationKey && where.status);
      expect(createRead).toMatchObject({ status: "RUNNING", startedAt: { gte: expect.any(Date) } });
    });

    it("stamps nothing, and plans nothing, while another receipt holds the gate", async () => {
      rows.otherReceiptRunning = true;
      await expectWait();
      expect(mocks.updateManyOperation).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: { lastErrorCode: "ADDITIONAL_CAPTURE_RECEIPT_PLANNING" } }),
      );
    });

    it("waits while the booking's invoice create is still running (D)", async () => {
      rows.createRunning = true;
      await expectWait();
    });

    it("waits, before sending even a stored decision, while another writer runs", async () => {
      mocks.findUniqueOperation.mockResolvedValue({
        requestPayload: { ...PAYLOAD, plan: { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 8000, capturedCents: 8000, date: "2026-06-30" } },
      });
      rows.otherReceiptRunning = true;
      await expectWait();
    });
  });

  it("records it against the change's own invoice raised UNPAID, which bills the change (round 3, F1)", async () => {
    const CHANGE = "33333333-3333-4333-8333-333333333333";
    invoices[CHANGE] = { amountDue: 8000 };
    mocks.readCaptureRecorder.mockResolvedValue(
      receiptRecorder({
        target: {
          kind: "CHANGE_INVOICE",
          operation: { id: "op_change", status: "SUCCEEDED", requestPayload: { recordPayment: false }, responsePayload: {}, manuallyResolvedAt: null },
          link: { id: "link_change", xeroObjectId: CHANGE, active: true },
        },
      }),
    );
    const seam = providers();

    await run(seam);

    expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: CHANGE, amountCents: 8000 }));
    expect(storedPlan()).toEqual(expect.objectContaining({ target: "CHANGE_INVOICE" }));
    expect(mocks.recheckPrimaryInvoiceWorthGap).not.toHaveBeenCalled();
  });

  it("waits, failing nothing, while the gap invoice for its change is still on its way to Xero", async () => {
    mocks.readCaptureRecorder.mockResolvedValue(gapTarget("PENDING"));
    const seam = providers();
    await expectWait(seam);
    expect(seam.getAuthenticatedXeroClient).not.toHaveBeenCalled();
  });

  it("returns at once, and writes nothing to Xero, when the capture's payment is already linked", async () => {
    mocks.findFirstLink.mockResolvedValue({ xeroObjectId: "xero_payment_earlier", metadata: { invoiceId: PRIMARY } });
    const seam = providers();

    await expect(run(seam)).resolves.toBe("xero_payment_earlier");

    expect(seam.getAuthenticatedXeroClient).not.toHaveBeenCalled();
    expect(mocks.findUniqueTransaction).not.toHaveBeenCalled();
  });

  it("links the payment an earlier run recorded, found by its reference, rather than recording a second", async () => {
    invoices[PRIMARY] = {
      amountDue: 0,
      payments: [{ paymentID: "xero_payment_lost", reference: "Stripe pi_change", amount: 80, status: "AUTHORISED" }],
    };
    const seam = providers();

    await run(seam);

    expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(expect.objectContaining({ id: "op_receipt" }), expect.objectContaining({ xeroObjectId: "xero_payment_lost" }));
  });

  it("does not adopt a payment under the same reference for a different amount (the credit-release sweep)", async () => {
    invoices[PRIMARY] = {
      amountDue: 8000,
      payments: [{ paymentID: "sweep_pay", reference: "Stripe pi_change", amount: 30, status: "AUTHORISED" }],
    };
    const seam = providers();
    await expect(run(seam)).resolves.toBe("xero_payment_1");
    expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: PRIMARY, amountCents: 8000 }));
  });

  it("does not adopt the sweep's payment of a later leg's amount (#4435)", async () => {
    const CHANGE = "33333333-3333-4333-8333-333333333333";
    invoices[CHANGE] = { amountDue: 5000 };
    invoices[PRIMARY] = {
      amountDue: 3000,
      payments: [{ paymentID: "sweep_pay", reference: "Stripe pi_change", amount: 30, status: "AUTHORISED" }],
    };
    mocks.findManyLink.mockImplementation(async (args: { where?: { role?: string; xeroObjectId?: { in?: string[] } } }) =>
      args.where?.role === "CREDIT_RELEASE_PAYMENT" && args.where.xeroObjectId?.in?.includes("sweep_pay")
        ? [{ xeroObjectId: "sweep_pay" }]
        : [],
    );
    mocks.readCaptureRecorder.mockResolvedValue(
      receiptRecorder({
        target: {
          kind: "CHANGE_INVOICE",
          operation: { id: "op_change", status: "SUCCEEDED", requestPayload: { recordPayment: false }, responsePayload: {}, manuallyResolvedAt: null },
          link: { id: "link_change", xeroObjectId: CHANGE, active: true },
        },
      }),
    );
    const seam = providers();
    await expect(run(seam)).resolves.toBe("xero_payment_1");
    expect(seam.createXeroPaymentForInvoice).toHaveBeenNthCalledWith(1, expect.objectContaining({ invoiceId: CHANGE, amountCents: 5000 }));
    expect(seam.createXeroPaymentForInvoice).toHaveBeenNthCalledWith(2, expect.objectContaining({ invoiceId: PRIMARY, amountCents: 3000 }));
    expect(mocks.findManyLink).toHaveBeenCalledWith({
      where: { role: "CREDIT_RELEASE_PAYMENT", active: true, xeroObjectType: "PAYMENT", xeroObjectId: { in: ["sweep_pay"] } },
      select: { xeroObjectId: true },
    });
  });

  it("records the rest on the next invoice when the first has less due than the capture", async () => {
    const CHANGE = "33333333-3333-4333-8333-333333333333";
    invoices[CHANGE] = { amountDue: 5000 };
    invoices[PRIMARY] = { amountDue: 8000 };
    mocks.readCaptureRecorder.mockResolvedValue(
      receiptRecorder({
        target: {
          kind: "CHANGE_INVOICE",
          operation: { id: "op_change", status: "SUCCEEDED", requestPayload: { recordPayment: false }, responsePayload: {}, manuallyResolvedAt: null },
          link: { id: "link_change", xeroObjectId: CHANGE, active: true },
        },
      }),
    );
    mocks.recheckPrimaryInvoiceWorthGap.mockResolvedValue({ queueOperationId: "op_should_not_run", reviewOperationId: null });
    const seam = providers();

    await expect(run(seam)).resolves.toBe("xero_payment_1");

    expect(seam.createXeroPaymentForInvoice).toHaveBeenNthCalledWith(1, expect.objectContaining({ invoiceId: CHANGE, amountCents: 5000 }));
    expect(seam.createXeroPaymentForInvoice).toHaveBeenNthCalledWith(2, expect.objectContaining({ invoiceId: PRIMARY, amountCents: 3000 }));
    // Each link says its place in the plan, so a refund names leg 0 whichever was linked first.
    expect(seam.createXeroPaymentForInvoice).toHaveBeenNthCalledWith(1, expect.objectContaining({ metadata: expect.objectContaining({ leg: 0 }) }));
    expect(seam.createXeroPaymentForInvoice).toHaveBeenNthCalledWith(2, expect.objectContaining({ metadata: expect.objectContaining({ leg: 1 }) }));
    expect(mocks.recheckPrimaryInvoiceWorthGap).not.toHaveBeenCalled();
    expect(mocks.sendAdminXeroSyncErrorAlert).not.toHaveBeenCalled();
    expect(storedPlan()).toEqual(
      expect.objectContaining({
        target: "CHANGE_INVOICE",
        invoiceId: CHANGE,
        amountCents: 5000,
        capturedCents: 8000,
        legs: [
          { target: "CHANGE_INVOICE", invoiceId: CHANGE, amountCents: 5000 },
          { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 3000 },
        ],
      }),
    );
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_receipt" }),
      expect.objectContaining({
        responsePayload: expect.objectContaining({ unrecordedCents: 0, paymentIds: ["xero_payment_1", "xero_payment_2"] }),
      }),
    );
    // #4525 (M13): one capture receipt per leg, each under that leg's own payment key and cents.
    const keyOf = (invoiceId: string) => `payment-intent:pi_change:additional-capture-payment:${invoiceId}:v1`;
    expect(captureReceipts.record.mock.calls.map(([input]) => input)).toEqual([
      { bookingId: "booking_1", paymentIntentId: "pi_change", paymentKey: keyOf(CHANGE), amountCents: 5000,
        providerPaymentId: "xero_payment_1", invoiceId: CHANGE, reference: "Stripe pi_change" },
      { bookingId: "booking_1", paymentIntentId: "pi_change", paymentKey: keyOf(PRIMARY), amountCents: 3000,
        providerPaymentId: "xero_payment_2", invoiceId: PRIMARY, reference: "Stripe pi_change" },
    ]);
    expect(captureReceipts.record.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.completeXeroSyncOperation.mock.invocationCallOrder[0]!);
  });

  it("waits for a later invoice still on its way, even when the first could take the whole capture", async () => {
    const CHANGE = "33333333-3333-4333-8333-333333333333";
    invoices[CHANGE] = { amountDue: 8000 };
    mocks.readCaptureRecorder.mockResolvedValue(
      receiptRecorder({
        targets: [
          {
            kind: "CHANGE_INVOICE",
            operation: { id: "op_change", status: "SUCCEEDED", requestPayload: { recordPayment: false }, responsePayload: {}, manuallyResolvedAt: null },
            link: { id: "link_change", xeroObjectId: CHANGE, active: true },
          },
          {
            kind: "GAP_INVOICE",
            operation: { id: "op_later", status: "PENDING", requestPayload: {}, responsePayload: {}, manuallyResolvedAt: null },
            link: null,
          },
          PRIMARY_TARGET,
        ],
      }),
    );
    const seam = providers();
    await expectWait(seam);
    expect(seam.getAuthenticatedXeroClient).not.toHaveBeenCalled();
  });

  it("records nothing past a later invoice that never reached Xero; the rest goes to an officer", async () => {
    const CHANGE = "33333333-3333-4333-8333-333333333333";
    invoices[CHANGE] = { amountDue: 3000 };
    invoices[PRIMARY] = { amountDue: 8000 };
    mocks.readCaptureRecorder.mockResolvedValue(
      receiptRecorder({
        targets: [
          {
            kind: "CHANGE_INVOICE",
            operation: { id: "op_change", status: "SUCCEEDED", requestPayload: { recordPayment: false }, responsePayload: {}, manuallyResolvedAt: null },
            link: { id: "link_change", xeroObjectId: CHANGE, active: true },
          },
          {
            kind: "CHANGE_INVOICE",
            operation: { id: "op_failed", status: "FAILED", requestPayload: { recordPayment: false }, responsePayload: {}, manuallyResolvedAt: null },
            link: null,
          },
          PRIMARY_TARGET,
        ],
      }),
    );
    const seam = providers();
    await run(seam);
    expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledTimes(1);
    expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: CHANGE, amountCents: 3000 }));
    expect(storedPlan()).toEqual(expect.objectContaining({ legs: [{ target: "CHANGE_INVOICE", invoiceId: CHANGE, amountCents: 3000 }] }));
    expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledTimes(1);
  });

  it("ignores a later invoice's owed card payment when an earlier invoice takes the whole capture", async () => {
    const CHANGE = "33333333-3333-4333-8333-333333333333";
    const GAP = "44444444-4444-4444-8444-444444444444";
    invoices[CHANGE] = { amountDue: 8000 };
    invoices[GAP] = { amountDue: 8000 };
    const partial = { status: "PARTIAL", requestPayload: {}, responsePayload: { paymentError: { message: "x" } }, manuallyResolvedAt: null };
    const targets = (gapOperation: typeof partial) => [
      {
        kind: "CHANGE_INVOICE",
        operation: { id: "op_change", status: "SUCCEEDED", requestPayload: { recordPayment: false }, responsePayload: {}, manuallyResolvedAt: null },
        link: { id: "link_change", xeroObjectId: CHANGE, active: true },
      },
      { kind: "GAP_INVOICE", operation: { id: "op_gap", ...gapOperation }, link: { id: "link_gap", xeroObjectId: GAP, active: true } },
      PRIMARY_TARGET,
    ];
    mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ targets: targets(partial) }));
    const seam = providers();
    await run(seam);
    expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledTimes(1);
    expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: CHANGE, amountCents: 8000 }));
  });

  describe("the shortfall's invoice offered to another change's payment (ALP-1328, INV-PAY-191)", () => {
    const OTHER = "33333333-3333-4333-8333-333333333333";
    /** FAILED: refused by Xero, so never linked. */
    const gapAs = (status: string) => {
      const gap = { ...gapInXero(status), ...(status === "FAILED" ? { link: null } : {}) };
      return { gap, target: { kind: "GAP_INVOICE", operation: gap.operation, link: gap.link } };
    };
    const other = { kind: "CHANGE_INVOICE", operation: { id: "op_other", status: "SUCCEEDED", requestPayload: { recordPayment: false }, responsePayload: {}, manuallyResolvedAt: null }, link: { id: "link_other", xeroObjectId: OTHER, active: true } };
    const carried = (gap: unknown, targets: unknown[], over: Record<string, unknown> = {}) => receiptRecorder({ gap, gapMayTakeCents: 5000, heldForGap: true, targets, ...over });

    it("MUTATION: never takes more than its share, however much is due on it, and an officer is told of the rest", async () => {
      const { gap, target } = gapAs("SUCCEEDED");
      invoices = { [PRIMARY]: { amountDue: 1000 }, [GAP]: { amountDue: 9000 } };
      mocks.readCaptureRecorder.mockResolvedValue(carried(gap, [PRIMARY_TARGET, target], { payingOperationIds: ["op_paying"] }));
      await run();
      expect(storedPlan()).toMatchObject({
        legs: [{ target: "PRIMARY_INVOICE", amountCents: 1000 }, { target: "GAP_INVOICE", invoiceId: GAP, amountCents: 5000 }],
        payingOperationIds: ["op_paying"],
      });
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: expect.stringContaining("The remaining $20.00") }));
    });

    it.each([
      ["for one of its changes, behind another invoice", (target: unknown) => [other, target, PRIMARY_TARGET]],
      ["carrying its money, behind the first invoice", (target: unknown) => [PRIMARY_TARGET, target]],
    ])("MUTATION: its invoice failed: a payment %s is refused whole, naming it", async (_which, targets) => {
      const { gap, target } = gapAs("FAILED");
      invoices = { [PRIMARY]: { amountDue: 1000 }, [OTHER]: { amountDue: 2000 } };
      mocks.readCaptureRecorder.mockResolvedValue(carried(gap, targets(target)));
      const seam = providers();
      await run(seam);
      expectRefused("gap-invoice-not-in-xero");
      expect(mocks.failXeroSyncOperation.mock.calls[0]?.[2]).toMatchObject({ supplementaryOperationId: "op_gap" });
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: expect.stringContaining("Once that invoice is voided, or you resolve its operation (with its number, where you are asked for one), retry this operation: what fits is recorded and you are told of the rest") }));
      expect(storedPlan()).toBeUndefined();
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    });

    it.each([
      ["an officer answered it", { gap: gapInXero("FAILED"), covering: null }],
      ["it was voided in Xero", { gap: gapInXero("FAILED"), covering: { queueOperationId: "op_gap" } }],
    ])("MUTATION: its invoice will never come (%s): a payment carrying its money is not held, what fits is recorded and an officer told", async (_which, { gap, covering }) => {
      const link = covering ? gap.link : null;
      mocks.readQueuedGapInvoiceCovering.mockResolvedValue(covering);
      invoices = { [PRIMARY]: { amountDue: 1000 } };
      mocks.readCaptureRecorder.mockResolvedValue(carried({ ...gap, link }, [PRIMARY_TARGET, { kind: "GAP_INVOICE", operation: gap.operation, link }]));
      await run();
      expect(storedPlan()).toMatchObject({ legs: [{ target: "PRIMARY_INVOICE", amountCents: 1000 }] });
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["the earlier request is still being cancelled", true, 0],
      ["that invoice has just followed the money", false, 1],
    ])("MUTATION: another change's invoice waits on a request this payment took over: it waits where %s", async (_which, inFlight, moved) => {
      mocks.supersededAskCancelInFlight.mockResolvedValue(inFlight);
      mocks.followSupersededAskInvoicesSafely.mockResolvedValue({ moved });
      mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ disputed: { how: "carried", waitingOnIntentIds: ["pi_earlier"] } }));
      await expectWait();
      expect(mocks.supersededAskCancelInFlight).toHaveBeenCalledWith("pi_earlier");
      expect(mocks.followSupersededAskInvoicesSafely).toHaveBeenCalledTimes(inFlight ? 0 : 1);
    });

    it.each([
      ["the move could not say what it did", null, 1],
      ["another caller moved it since it was read", { moved: 0 }, 0],
    ])("MUTATION: it waits, never decides on what it read, where %s", async (_which, followed, stillWaiting) => {
      mocks.followSupersededAskInvoicesSafely.mockResolvedValue(followed);
      mocks.countOperation.mockResolvedValue(stillWaiting);
      invoices = { [PRIMARY]: { amountDue: 0 } };
      mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ disputed: { how: "carried", waitingOnIntentIds: ["pi_earlier"] } }));
      await expectWait();
    });

    it("MUTATION: its missing invoice comes first: the officer is told a retry helps only once that invoice's number is given", async () => {
      const { gap, target } = gapAs("FAILED");
      mocks.readCaptureRecorder.mockResolvedValue(carried(gap, [target, PRIMARY_TARGET], { gapBillsChange: true }));
      await run();
      expectRefused("gap-invoice-not-in-xero");
      const { errorMessage } = mocks.sendAdminXeroSyncErrorAlert.mock.calls[0]![0];
      expect(errorMessage).toContain("If you are asked for that invoice's number when you resolve its operation, and give it, retry this operation");
      expect(errorMessage).toContain("If that invoice is voided, or resolved without a number, a retry is refused again");
      expect(errorMessage).not.toContain("Once that invoice is voided");
    });

    it("MUTATION: another invoice records part of the payment: the officer is told what was left for this receipt, not the whole charge", async () => {
      const { gap, target } = gapAs("SUCCEEDED");
      invoices = { [PRIMARY]: { amountDue: 1000 }, [GAP]: { amountDue: 0 } };
      mocks.readCaptureRecorder.mockResolvedValue(carried(gap, [PRIMARY_TARGET, target], { alreadyRecordedCents: 2000, payingOperationIds: ["op_paying"] }));
      await run();
      const { errorMessage } = mocks.sendAdminXeroSyncErrorAlert.mock.calls[0]![0];
      expect(errorMessage).toContain("$10.00 on");
      expect(errorMessage).toContain("of the $60.00 left for this receipt to record. The remaining $50.00 is not on any Xero invoice.");
    });

    it("MUTATION: a hold for its missing invoice also says some of the money may be another change's", async () => {
      const { gap, target } = gapAs("FAILED");
      invoices = { [PRIMARY]: { amountDue: 0 } };
      mocks.readCaptureRecorder.mockResolvedValue(carried(gap, [PRIMARY_TARGET, target], { disputed: { how: "carried", waitingOnIntentIds: [] } }));
      await run();
      expectRefused("gap-invoice-not-in-xero");
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: expect.stringContaining("some of this payment may be for it") }));
    });

    it("MUTATION: a stored plan part sent and then short of room: the officer is told to record only what is left", async () => {
      const legs = [{ target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 3000 }, { target: "GAP_INVOICE", invoiceId: GAP, amountCents: 2000 }];
      mocks.findUniqueOperation.mockResolvedValue({ requestPayload: { ...PAYLOAD, plan: { ...legs[0], capturedCents: 5000, date: "2026-06-30", legs, targetInvoiceIds: [PRIMARY, GAP], payingOperationIds: ["op_own"] } } });
      mocks.findManyLink.mockResolvedValue([{ xeroObjectId: "xero_payment_1", metadata: { invoiceId: PRIMARY } }]);
      invoices = { [PRIMARY]: { amountDue: 0 }, [GAP]: { amountDue: 0 } };
      await run();
      expectRefused("figures-changed");
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: expect.stringContaining("record no more than $20.00") }));
    });

    it("MUTATION: that invoice cannot follow: decided, and the officer is told even where the first invoice took all of it", async () => {
      mocks.followSupersededAskInvoicesSafely.mockResolvedValue({ moved: 0 });
      mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ disputed: { how: "carried", waitingOnIntentIds: ["pi_earlier"] } }));
      await run();
      expect(storedPlan()).toMatchObject({ legs: [{ target: "PRIMARY_INVOICE", amountCents: 8000 }], disputed: "carried" });
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: expect.stringContaining("some of this payment may be for it") }));
    });

    it("MUTATION: what another writer records changed while it was being decided: decided again, nothing sent", async () => {
      mocks.readCaptureRecorder.mockResolvedValueOnce(receiptRecorder({ alreadyRecordedCents: 1000 })).mockResolvedValue(receiptRecorder({ alreadyRecordedCents: 3000 }));
      await expectWait();
      expect(storedPlan()).toBeUndefined();
    });

    it("MUTATION: a stored plan retried after a cancel does not take the invoice it left money to for a rival", async () => {
      const plan = { target: "GAP_INVOICE", invoiceId: GAP, amountCents: 5000, capturedCents: 5000, date: "2026-06-30", payingOperationIds: ["op_own"] };
      mocks.findUniqueOperation.mockResolvedValue({ requestPayload: { ...PAYLOAD, plan } });
      invoices = { [GAP]: { amountDue: 5000 } };
      mocks.readCaptureRecorder.mockResolvedValue({ kind: "supplementary-invoice", operationId: "op_own" });
      const seam = providers();
      await run(seam);
      expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ invoiceId: GAP, amountCents: 5000 }));
      // Any other invoice still is one.
      mocks.readCaptureRecorder.mockResolvedValue({ kind: "supplementary-invoice", operationId: "op_new" });
      const again = providers();
      await run(again);
      expectRefused("recorded-elsewhere");
      expect(again.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    });

    it("MUTATION: its invoice failed, but the invoices in Xero have room for all of the payment: recorded at once", async () => {
      const { gap, target } = gapAs("FAILED");
      invoices = { [PRIMARY]: { amountDue: 9000 } };
      mocks.readCaptureRecorder.mockResolvedValue(carried(gap, [PRIMARY_TARGET, target]));
      await run();
      expect(storedPlan()).toMatchObject({ legs: [{ target: "PRIMARY_INVOICE", amountCents: 8000 }] });
    });

    it("MUTATION: its invoice failed and the payment names no change: what fits is recorded, and it is refused only where nothing does", async () => {
      const { gap, target } = gapAs("FAILED");
      const unnamed = carried(gap, [PRIMARY_TARGET, target], { gapMayTakeCents: 8000, heldForGap: false });
      mocks.readCaptureRecorder.mockResolvedValue(unnamed);
      invoices = { [PRIMARY]: { amountDue: 1000 } };
      await run();
      expect(storedPlan()).toMatchObject({ legs: [{ target: "PRIMARY_INVOICE", amountCents: 1000 }] });
      mocks.updateManyOperation.mockClear();
      mocks.sendAdminXeroSyncErrorAlert.mockClear();
      invoices = { [PRIMARY]: { amountDue: 0 } };
      await run();
      expectRefused("gap-invoice-not-in-xero");
    });

    it("MUTATION: on a cancelled booking nothing is recorded past its missing invoice, and what fits before it is", async () => {
      const { gap, target } = gapAs("FAILED");
      invoices = { [OTHER]: { amountDue: 2000 }, [PRIMARY]: { amountDue: 9000 } };
      mocks.findUniqueTransaction.mockResolvedValue(capture({}, "CANCELLED"));
      mocks.findUniqueTask.mockResolvedValue({ status: "DISMISSED", createdAt: new Date(), bookingId: "booking_1" });
      mocks.readCaptureRecorder.mockResolvedValue(carried(gap, [other, target, PRIMARY_TARGET], { gapBillsChange: true, gapMayTakeCents: 8000 }));
      await run();
      expect(storedPlan()).toMatchObject({ legs: [{ target: "CHANGE_INVOICE", amountCents: 2000 }] });
    });

    it.each([5000, 3000])("the first invoice and shortfall share one limit, rechecked together under lock: %i", async (limit) => {
      const { gap, target } = gapAs("SUCCEEDED");
      invoices = { [PRIMARY]: { amountDue: 2000 }, [GAP]: { amountDue: 9000 } };
      const initial = carried(gap, [PRIMARY_TARGET, target], { primaryMayTakeCents: 5000, alreadyRecordedCents: 3000 });
      mocks.readCaptureRecorder.mockResolvedValueOnce(initial).mockResolvedValue({ ...initial, gapMayTakeCents: limit });
      if (limit < 5000) {
        await expectWait();
        expect(storedPlan()).toBeUndefined();
      } else {
        await run();
        expect(storedPlan()).toMatchObject({ legs: [{ target: "PRIMARY_INVOICE", amountCents: 2000 }, { target: "GAP_INVOICE", amountCents: 3000 }] });
      }
    });

    it("MUTATION: another invoice's figure becomes unreadable while it was being decided: refused under the lock, both figures told, nothing stored or sent", async () => {
      mocks.findUniqueTransaction.mockResolvedValue(capture({ carriedAskCents: 5000 }));
      invoices = { [PRIMARY]: { amountDue: 9000 } };
      const initial = carried(null, [PRIMARY_TARGET], { primaryMayTakeCents: 5000, alreadyRecordedCents: 3000 });
      mocks.readCaptureRecorder.mockResolvedValueOnce(initial).mockResolvedValue({ ...initial, namingUnreadable: true });
      const seam = providers();
      await run(seam);
      expectRefused("naming-unreadable");
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: expect.stringMatching(/\$80\.00, including \$50\.00 carried/) }));
      expect(storedPlan()).toBeUndefined();
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    });

    describe("a change paid twice, which has an email of its own", () => {
      const SAME = "is the same money as in the separate email saying a booking change was paid twice by card";
      const takenBack = (cents: number | null) => ({ id: "op_middle", requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", bookingId: "booking_1", bookingModificationId: "mod_middle", priceDiffCents: cents, changeFeeCents: 0, recordPayment: true, paymentIntentId: "pi_middle", takenBackFromPaymentIntentId: "pi_change" } });
      const told = () => mocks.sendAdminXeroSyncErrorAlert.mock.calls.map((call) => call[0].errorMessage as string);
      beforeEach(() => {
        mocks.findUniqueTransaction.mockResolvedValue(capture({ carriedAskCents: 5000 }));
        mocks.findManyOperation.mockImplementation(async ({ where }: { where: { requestPayload?: { path?: string[]; equals?: string } } }) =>
          where.requestPayload?.path?.[0] === "takenBackFromPaymentIntentId" && where.requestPayload.equals === "pi_change" ? [takenBack(4000)] : []);
        mocks.readCaptureRecorder.mockResolvedValue(carried(null, [PRIMARY_TARGET], { gapMayTakeCents: 1000, heldForGap: false, primaryMayTakeCents: 1000, alreadyRecordedCents: 3000 }));
      });

      it("MUTATION: the money left over is said to be that email's", async () => {
        invoices = { [PRIMARY]: { amountDue: 9000 } };
        await run();
        expect(told()).toEqual([expect.stringContaining(`The remaining $40.00 is not on any Xero invoice. Of the $40.00 still to record, $40.00 ${SAME}`)]);
      });

      it("and where nothing fits, only that much of the rest is", async () => {
        invoices = { [PRIMARY]: { amountDue: 0 } };
        await run();
        expectRefused("nothing-due");
        expect(told()).toEqual([expect.stringMatching(/the other \$50\.00.*Of the \$50\.00 still to record, \$40\.00 is the same money/)]);
      });

      it("never more than is left over", async () => {
        invoices = { [PRIMARY]: { amountDue: 9000 } };
        mocks.readCaptureRecorder.mockResolvedValue(carried(null, [PRIMARY_TARGET], { gapMayTakeCents: 3000, heldForGap: false, primaryMayTakeCents: 3000, alreadyRecordedCents: 3000 }));
        await run();
        expect(told()).toEqual([expect.stringContaining(`Of the $20.00 still to record, $20.00 ${SAME}`)]);
      });

      it("a stored plan refused for the officer to record by hand says so too", async () => {
        const plan = { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 1000, capturedCents: 5000, date: "2026-06-30" };
        mocks.findUniqueOperation.mockResolvedValue({ requestPayload: { ...PAYLOAD, plan } });
        invoices = { [PRIMARY]: { amountDue: 0 } };
        await run();
        expectRefused("figures-changed");
        expect(told()).toEqual([expect.stringContaining(`Of the $50.00 still to record, $40.00 ${SAME}`)]);
      });

      it("where one invoice's amount cannot be read, says only that some may be, never a figure that is too low", async () => {
        invoices = { [PRIMARY]: { amountDue: 9000 } };
        mocks.findManyOperation.mockResolvedValue([takenBack(1000), takenBack(null)]);
        await run();
        expect(told()).toEqual([expect.stringContaining("Some of the $40.00 still to record may be the same money as in the separate email")]);
      });

      it("never counts a cancelled invoice: it records nothing", () => {
        expect(supplementaryInvoicesTakenBackFromWhere("pi_change")).toMatchObject({ status: { not: "CANCELLED" } });
      });

      it("nothing is said of it where every cent was recorded, or no change was paid twice", async () => {
        invoices = { [PRIMARY]: { amountDue: 9000 } };
        mocks.findManyOperation.mockResolvedValue([]);
        await run();
        expect(told()).toEqual([expect.not.stringContaining("the same money")]);
      });
    });

    it("the first invoice stops at its own limit though the share has more left", async () => {
      invoices = { [PRIMARY]: { amountDue: 9000 } };
      mocks.readCaptureRecorder.mockResolvedValue(carried(null, [PRIMARY_TARGET], { gapMayTakeCents: 6000, heldForGap: false, primaryMayTakeCents: 4000 }));
      await run();
      expect(storedPlan()).toMatchObject({ legs: [{ target: "PRIMARY_INVOICE", amountCents: 4000 }] });
    });

    it("does not hold the payment for a missing invoice once the first invoice has taken the whole share", async () => {
      const { gap, target } = gapAs("FAILED");
      invoices = { [PRIMARY]: { amountDue: 9000 } };
      mocks.readCaptureRecorder.mockResolvedValue(carried(gap, [PRIMARY_TARGET, target], { primaryMayTakeCents: 5000 }));
      await run();
      expect(storedPlan()).toMatchObject({ legs: [{ target: "PRIMARY_INVOICE", amountCents: 5000 }] });
    });

    it("nor for the treasurer's open task about a shortfall the app may still bill", async () => {
      invoices = { [PRIMARY]: { amountDue: 9000 } };
      mocks.recheckPrimaryInvoiceWorthGap.mockResolvedValue({ gapCents: 5000, queueOperationId: null, alreadyQueued: false, cashTakenCents: 0, reviewOperationId: "op_task" });
      mocks.appMayStillBillShortfall.mockResolvedValue(true);
      mocks.readCaptureRecorder.mockResolvedValue(carried(null, [PRIMARY_TARGET], { primaryMayTakeCents: 5000 }));
      await run();
      expect(storedPlan()).toMatchObject({ legs: [{ target: "PRIMARY_INVOICE", amountCents: 5000 }] });
    });

    it("never says an invoice has nothing due when the money was only withheld from it", async () => {
      invoices = { [PRIMARY]: { amountDue: 9000 } };
      mocks.readCaptureRecorder.mockResolvedValue(carried(null, [PRIMARY_TARGET], { gapMayTakeCents: 0, heldForGap: false, primaryMayTakeCents: 0, alreadyRecordedCents: 3000, disputed: { how: "carried", waitingOnIntentIds: [] } }));
      await run();
      expectRefused("share-withheld");
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: expect.stringMatching(/still has money due.*the other \$50\.00/) }));
    });

    it.each([
      ["more than was captured is refused", { alreadyRecordedCents: 5000 }, false],
      ["a figure that cannot be read is refused", { alreadyRecordedCents: 0, namingUnreadable: true }, false],
      ["no more than was captured is sent", { alreadyRecordedCents: 3000 }, true],
    ] as const)("a stored plan beside a paying invoice it did not know of: %s", async (_which, recorded, sent) => {
      const plan = { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 5000, capturedCents: 5000, date: "2026-06-30", payingOperationIds: ["op_own"] };
      mocks.findUniqueOperation.mockResolvedValue({ requestPayload: { ...PAYLOAD, plan } });
      invoices = { [PRIMARY]: { amountDue: 5000 } };
      mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ ...recorded, payingOperationIds: ["op_own", "op_new"] }));
      const seam = providers();
      await run(seam);
      expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledTimes(sent ? 1 : 0);
      if (!sent) expectRefused("recorded-elsewhere");
    });

    it("a stored plan is refused where paying invoices now record the whole payment and one of them is new to it, whichever the recorder names", async () => {
      const plan = { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 5000, capturedCents: 5000, date: "2026-06-30", payingOperationIds: ["op_own"] };
      mocks.findUniqueOperation.mockResolvedValue({ requestPayload: { ...PAYLOAD, plan } });
      invoices = { [PRIMARY]: { amountDue: 5000 } };
      mocks.readCaptureRecorder.mockResolvedValue({ kind: "supplementary-invoice", operationId: "op_own", payingOperationIds: ["op_new", "op_own"] });
      const seam = providers();
      await run(seam);
      expectRefused("recorded-elsewhere");
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    });

    it("MUTATION: another invoice came to claim part of its share while it was being decided: decided again, nothing sent", async () => {
      const { gap, target } = gapAs("SUCCEEDED");
      invoices = { [PRIMARY]: { amountDue: 0 }, [GAP]: { amountDue: 9000 } };
      mocks.readCaptureRecorder.mockResolvedValueOnce(carried(gap, [PRIMARY_TARGET, target])).mockResolvedValue(carried(gap, [PRIMARY_TARGET, target], { gapMayTakeCents: 3000 }));
      await expectWait();
      expect(storedPlan()).toBeUndefined();
    });

    it("MUTATION: nothing due, and some of the money may be another change's: the officer is pointed at that invoice", async () => {
      invoices = { [PRIMARY]: { amountDue: 0 } };
      mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ disputed: { how: "carried", waitingOnIntentIds: [] }, alreadyRecordedCents: 3000 }));
      await run();
      expectRefused("nothing-due");
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: expect.stringContaining("check the other invoice before you record anything by hand") }));
      // And how much is already another invoice's, so nobody records that twice.
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: expect.stringContaining("The app leaves $30.00 of this payment to another Xero invoice") }));
    });

    it("MUTATION: a payment naming no change with no room beside the treasurer's task is told it may be the shortfall's", async () => {
      invoices = { [PRIMARY]: { amountDue: 0 } };
      mocks.recheckPrimaryInvoiceWorthGap.mockResolvedValue({ gapCents: 5000, queueOperationId: null, alreadyQueued: false, cashTakenCents: 0, reviewOperationId: "op_task" });
      mocks.appMayStillBillShortfall.mockResolvedValue(true);
      mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ gapMayTakeCents: 8000 }));
      await run();
      expectRefused("gap-review-task");
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: expect.stringContaining("it may be for that shortfall") }));
    });
  });

  it("refuses when an invoice it would pay still owes its own card payment", async () => {
    const CHANGE = "33333333-3333-4333-8333-333333333333";
    const GAP = "44444444-4444-4444-8444-444444444444";
    invoices[CHANGE] = { amountDue: 3000 };
    invoices[GAP] = { amountDue: 8000 };
    mocks.readCaptureRecorder.mockResolvedValue(
      receiptRecorder({
        targets: [
          {
            kind: "CHANGE_INVOICE",
            operation: { id: "op_change", status: "SUCCEEDED", requestPayload: { recordPayment: false }, responsePayload: {}, manuallyResolvedAt: null },
            link: { id: "link_change", xeroObjectId: CHANGE, active: true },
          },
          {
            kind: "GAP_INVOICE",
            operation: { id: "op_gap", status: "PARTIAL", requestPayload: {}, responsePayload: { paymentError: { message: "x" } }, manuallyResolvedAt: null },
            link: { id: "link_gap", xeroObjectId: GAP, active: true },
          },
          PRIMARY_TARGET,
        ],
        gapMayTakeCents: 8000,
      }),
    );
    const seam = providers();
    await run(seam);
    expectRefused("own-payment-pending");
    expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
  });

  it("sends only the unlinked leg when an earlier run recorded the first", async () => {
    const CHANGE = "33333333-3333-4333-8333-333333333333";
    const plan = {
      target: "CHANGE_INVOICE",
      invoiceId: CHANGE,
      amountCents: 5000,
      capturedCents: 8000,
      date: "2026-06-30",
      legs: [
        { target: "CHANGE_INVOICE", invoiceId: CHANGE, amountCents: 5000 },
        { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 3000 },
      ],
      targetInvoiceIds: [CHANGE, PRIMARY],
    };
    invoices[CHANGE] = { amountDue: 0 };
    invoices[PRIMARY] = { amountDue: 3000 };
    mocks.findUniqueOperation.mockResolvedValue({ requestPayload: { ...PAYLOAD, plan } });
    mocks.findManyLink.mockResolvedValue([{ xeroObjectId: "xero_payment_leg1", metadata: { invoiceId: CHANGE } }]);
    const seam = providers();

    await expect(run(seam)).resolves.toBe("xero_payment_leg1");

    expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledTimes(1);
    expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: PRIMARY, amountCents: 3000 }));
  });

  it("refuses the unsent leg when its room has gone, and names the leg already recorded", async () => {
    const CHANGE = "33333333-3333-4333-8333-333333333333";
    const plan = {
      target: "CHANGE_INVOICE",
      invoiceId: CHANGE,
      amountCents: 5000,
      capturedCents: 8000,
      date: "2026-06-30",
      legs: [
        { target: "CHANGE_INVOICE", invoiceId: CHANGE, amountCents: 5000 },
        { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 3000 },
      ],
      targetInvoiceIds: [CHANGE, PRIMARY],
    };
    invoices[PRIMARY] = { amountDue: 0 };
    mocks.findUniqueOperation.mockResolvedValue({ requestPayload: { ...PAYLOAD, plan } });
    mocks.findManyLink.mockResolvedValue([{ xeroObjectId: "xero_payment_leg1", metadata: { invoiceId: CHANGE } }]);
    const seam = providers();
    await run(seam);
    expectRefused("figures-changed");
    expect(mocks.failXeroSyncOperation.mock.calls[0][3].lastErrorMessage).toContain("Already recorded: xero_payment_leg1");
    expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    // #4525 (M13): a refused receipt finishes nothing, so it records no capture receipt either.
    expect(captureReceipts.record).not.toHaveBeenCalled();
  });

  it("refuses, recording nothing, when a paying invoice names the capture and what it bills cannot be read", async () => {
    mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ namingUnreadable: true }));
    const seam = providers();
    await run(seam);
    expectRefused("naming-unreadable");
    expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
  });

  it("waits, sending nothing, when the plan could not be stored on this run's row", async () => {
    mocks.updateManyOperation.mockImplementation(async (args: { data?: { requestPayload?: { plan?: unknown } } }) => {
      if (args?.data?.requestPayload?.plan) return { count: 0 };
      return { count: 1 };
    });
    const seam = providers();
    await expectWait(seam);
  });

  it("a stale planning claim cannot replace a newer claim's plan or send", async () => {
    const newerClaim = new Date(TEST_XERO_CLAIMED_AT.getTime() + 1000);
    mocks.updateManyOperation.mockImplementation(async (args) => {
      if (args.data?.requestPayload?.plan) {
        return { count: args.where.startedAt?.getTime() === newerClaim.getTime() ? 1 : 0 };
      }
      return { count: 1 };
    });
    await expectWait();
    expect(planStoreCall().where.startedAt).toEqual(TEST_XERO_CLAIMED_AT);
  });

  it("finishes all linked legs in plan order and still alerts for the unrecorded remainder", async () => {
    const plan = {
      target: "CHANGE_INVOICE", invoiceId: GAP, amountCents: 3000,
      capturedCents: 8000, date: "2026-06-30",
      legs: [
        { target: "CHANGE_INVOICE", invoiceId: GAP, amountCents: 3000 },
        { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 2000 },
      ],
    };
    mocks.findUniqueOperation.mockResolvedValue({ requestPayload: { ...PAYLOAD, plan } });
    mocks.findManyLink.mockResolvedValue([
      { xeroObjectId: "pay_primary", metadata: { invoiceId: PRIMARY } },
      { xeroObjectId: "pay_gap", metadata: { invoiceId: GAP } },
    ]);
    const seam = providers();
    await expect(run(seam)).resolves.toBe("pay_gap");
    expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({
        responsePayload: expect.objectContaining({ paymentIds: ["pay_gap", "pay_primary"], unrecordedCents: 3000 }),
      }),
    );
    expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(expect.objectContaining({
      errorMessage: expect.stringContaining("remaining $30.00"),
    }));
  });

  it("recovers only the remainder after another recorder's share, before applying the room cap (#4435)", async () => {
    mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ alreadyRecordedCents: 3000 }));
    invoices[PRIMARY] = { amountDue: 0, payments: [
      { paymentID: "full_capture", reference: "Stripe pi_change", amount: 80 },
      { paymentID: "receipt_remainder", reference: "Stripe pi_change", amount: 50 },
    ] };
    const seam = providers();

    await run(seam);

    expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      xeroObjectId: "receipt_remainder",
      responsePayload: expect.objectContaining({ plan: expect.objectContaining({ amountCents: 5000, capturedCents: 5000 }) }),
    }));  });

  it.each([
    ["a booking since cancelled (K)", capture({}, "CANCELLED"), "booking-cancelled"],
    ["a booking paid by internet banking (H)", capture({}, "CONFIRMED", "INTERNET_BANKING"), "not-a-card-booking"],
  ])("closes the row unsent, telling nobody, for %s", async (_label, transaction, skipped) => {
    mocks.findUniqueTransaction.mockResolvedValue(transaction);
    const seam = providers();

    await expect(run(seam)).resolves.toBeNull();

    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(expect.objectContaining({ id: "op_receipt" }), { status: "CANCELLED", responsePayload: { skipped } });
    expect(mocks.sendAdminXeroSyncErrorAlert).not.toHaveBeenCalled();
    expect(seam.getAuthenticatedXeroClient).not.toHaveBeenCalled();
  });

  // #4707 (`INV-INT-029`): a stalled run's stand-down lands after a stale reset and a
  // retry's claim took the row - that claim's planning stamp is the retry's, not this run's.
  // RUNNING pins the status scope; CANCELLED (a withdrawal keeps `startedAt`) pins `startedAt`.
  it.each(["RUNNING", "CANCELLED"])("MUTATION: a stand-down after another claim took the row leaves that claim's planning stamp (%s)", async (newerStatus) => {
    mocks.findUniqueTransaction.mockResolvedValue(capture({}, "CANCELLED"));
    const newer = { id: "op_receipt", status: newerStatus, startedAt: new Date("2026-07-01T00:05:00.000Z"), lastErrorCode: ADDITIONAL_CAPTURE_RECEIPT_PLANNING_CODE };
    const row: Record<string, unknown> = { ...newer };
    mocks.updateManyOperation.mockImplementation(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const matches = Object.entries(where).every(([key, value]) =>
        value instanceof Date ? row[key] instanceof Date && (row[key] as Date).getTime() === value.getTime() : row[key] === value,
      );
      if (matches) Object.assign(row, data);
      return { count: matches ? 1 : 0 };
    });

    await expect(run()).resolves.toBeNull();

    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(expect.objectContaining({ id: "op_receipt" }), expect.objectContaining({ status: "CANCELLED" }));
    expect(row).toEqual(newer);
  });

  it("a stand-down clears the planning stamp from the end its own claim wrote", async () => {
    mocks.findUniqueTransaction.mockResolvedValue(capture({}, "CANCELLED"));

    await expect(run()).resolves.toBeNull();

    expect(mocks.updateManyOperation).toHaveBeenCalledWith({
      where: { id: "op_receipt", status: "CANCELLED", startedAt: TEST_XERO_CLAIMED_AT, lastErrorCode: ADDITIONAL_CAPTURE_RECEIPT_PLANNING_CODE },
      data: { lastErrorCode: null },
    });
  });

  /**
   * #4324 (owner decision 25 Oct 2026; `INV-PAY-144`): a late capture a
   * treasurer KEPT on a cancelled booking whose primary invoice bills its
   * change is recorded as a payment on that invoice, capped at what Xero
   * shows due.
   */
  describe("#4324: a kept capture on a cancelled booking", () => {
    beforeEach(() => {
      mocks.findUniqueTransaction.mockResolvedValue(capture({}, "CANCELLED"));
      mocks.findUniqueTask.mockResolvedValue({ id: "task_kept", status: "DISMISSED" });
    });

    it("MUTATION: records it against the primary that bills the change, then answers its refunds and a waiting close's note", async () => {
      const seam = providers();
      await expect(run(seam)).resolves.toBe("xero_payment_1");
      expect(storedPlan()).toEqual(expect.objectContaining({ target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 8000 }));
      expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: PRIMARY, amountCents: 8000 }));
      expect(mocks.creditBackLateCaptureRefunds).toHaveBeenCalledWith("pi_change");
      expect(mocks.queueWaitingPaidAnotherWayNote).toHaveBeenCalledWith("pi_change");
      expect(mocks.creditBackLateCaptureRefunds.mock.invocationCallOrder[0]).toBeGreaterThan(
        mocks.completeXeroSyncOperation.mock.invocationCallOrder[0]!,
      );
    });

    it("keeps the receipt successful when the post-record refund follow-up cannot read its task", async () => {
      const failure = new Error("task lookup unavailable");
      mocks.completeXeroSyncOperation.mockImplementationOnce(async () => {
        // Only the follow-up fails; the locked planning reads already succeeded.
        mocks.findUniqueTask.mockRejectedValueOnce(failure);
      });
      const seam = providers();
      await expect(run(seam)).resolves.toBe("xero_payment_1");
      expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledTimes(1);
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledTimes(1);
      expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
      expect(mocks.creditBackLateCaptureRefunds).not.toHaveBeenCalled();
      expect(mocks.queueWaitingPaidAnotherWayNote).not.toHaveBeenCalled();
    });

    it("MUTATION: caps it at Xero's AmountDue, tells an officer the rest, and never raises a gap invoice on a cancelled booking", async () => {
      invoices[PRIMARY] = { amountDue: 5000 };
      const seam = providers();
      await run(seam);
      expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 5000 }));
      expect(mocks.recheckPrimaryInvoiceWorthGap).not.toHaveBeenCalled();
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledTimes(1);
    });

    it("MUTATION (INV-PAY-144): caps it at the change invoice's AmountDue and never spills the rest onto the primary", async () => {
      const CHANGE = "33333333-3333-4333-8333-333333333333";
      invoices[CHANGE] = { amountDue: 5000 };
      invoices[PRIMARY] = { amountDue: 8000 };
      mocks.readCaptureRecorder.mockResolvedValue(
        receiptRecorder({
          targets: [
            {
              kind: "CHANGE_INVOICE",
              operation: { id: "op_change", status: "SUCCEEDED", requestPayload: { recordPayment: false }, responsePayload: {}, manuallyResolvedAt: null },
              link: { id: "link_change", xeroObjectId: CHANGE, active: true },
            },
            PRIMARY_TARGET,
          ],
        }),
      );
      const seam = providers();
      await run(seam);
      expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledTimes(1);
      expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: CHANGE, amountCents: 5000 }));
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledTimes(1);
    });

    it("refuses, telling an officer, where the primary has nothing due - never overpaying it", async () => {
      invoices[PRIMARY] = { amountDue: 0 };
      const seam = providers();
      await run(seam);
      expectRefused("nothing-due");
      expect(mocks.recheckPrimaryInvoiceWorthGap).not.toHaveBeenCalled();
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    });

    // #4673 (PR #4687 review): a refusal whose failure lost its claim (an officer's
    // Retry queued the row again, or a later run failed it) stamps nothing and
    // alerts nobody: the run that holds the row decides.
    it("MUTATION: a refusal whose failure was refused (INV-INT-029) stamps no code and alerts no officer", async () => {
      invoices[PRIMARY] = { amountDue: 0 };
      mocks.failXeroSyncOperation.mockResolvedValueOnce(null);
      const seam = providers();
      await expect(run(seam)).resolves.toBeNull();
      expect(mocks.failXeroSyncOperation).toHaveBeenCalledTimes(1);
      expect(mocks.updateManyOperation).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: { lastErrorCode: ADDITIONAL_CAPTURE_RECEIPT_REFUSED_CODE } }),
      );
      expect(mocks.sendAdminXeroSyncErrorAlert).not.toHaveBeenCalled();
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    });

    it("MUTATION: stands down, unsent, where the task was reopened or approved before the decision was stored (read under the anchor lock)", async () => {
      mocks.findUniqueTask
        .mockResolvedValueOnce({ id: "task_kept", status: "DISMISSED" })
        .mockResolvedValueOnce({ status: "COMPLETED" });
      const seam = providers();
      await expect(run(seam)).resolves.toBeNull();
      // Review C1: closed in the transaction that read it, guarded on its claim.
      expect(mocks.updateManyOperation).toHaveBeenCalledWith({
        where: { id: "op_receipt", status: "RUNNING", startedAt: TEST_XERO_CLAIMED_AT, manuallyResolvedAt: null },
        data: expect.objectContaining({
          status: "CANCELLED",
          responsePayload: { skipped: "capture-not-kept", decidedAgainUnderLock: true },
        }),
      });
      expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
      expect(mocks.updateOperation).not.toHaveBeenCalled();
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
      const lock = mocks.lockSupplementaryInvoiceAnchor.mock.invocationCallOrder.at(-1)!;
      expect(lock).toBeLessThan(mocks.findUniqueTask.mock.invocationCallOrder.at(-1)!);
    });

    it("MUTATION review C1: a reopened task read before any Xero call is decided again under the anchor and closed there, never left to an unlocked stand-down", async () => {
      mocks.lateCaptureRefundState.mockResolvedValue("pending");
      mocks.findUniqueTask.mockResolvedValueOnce({ id: "task_kept", status: "OPEN" }).mockResolvedValueOnce({ status: "OPEN" });
      const seam = providers();
      await expect(run(seam)).resolves.toBeNull();
      expect(mocks.updateManyOperation).toHaveBeenCalledWith({
        where: { id: "op_receipt", status: "RUNNING", startedAt: TEST_XERO_CLAIMED_AT, manuallyResolvedAt: null },
        data: expect.objectContaining({ status: "CANCELLED", responsePayload: expect.objectContaining({ refundState: "pending" }) }),
      });
      expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
      expect(seam.getAuthenticatedXeroClient).not.toHaveBeenCalled();
      const lock = mocks.lockSupplementaryInvoiceAnchor.mock.invocationCallOrder.at(-1)!;
      expect(lock).toBeLessThan(mocks.findUniqueTask.mock.invocationCallOrder.at(-1)!);
    });

    it("review C1: kept again by the time the anchor is held, it goes on and records", async () => {
      mocks.lateCaptureRefundState.mockResolvedValue("pending");
      mocks.findUniqueTask.mockResolvedValue({ id: "task_kept", status: "DISMISSED" });
      const seam = providers();
      await expect(run(seam)).resolves.toBe("xero_payment_1");
    });

    it("MUTATION #4381: an approved capture whose refund was closed paid another way still owes its receipt - the worker records it, never cancels the close's receipt", async () => {
      mocks.lateCaptureRefundState.mockResolvedValue("refunded");
      mocks.findUniqueTask.mockResolvedValue({ id: "task_kept", status: "COMPLETED" });
      mocks.findLateCaptureRefundPaidAnotherWay.mockResolvedValue({ id: "close-1" });
      const seam = providers();
      await expect(run(seam)).resolves.toBe("xero_payment_1");
      expect(mocks.updateManyOperation).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "CANCELLED" }) }));
    });

    it("stands down where its kept-capture invoice records it (INV-PAY-139)", async () => {
      mocks.readCaptureRecorder.mockResolvedValue({ kind: "kept-late-capture-invoice", operationId: "op_kept" });
      const seam = providers();
      await expect(run(seam)).resolves.toBeNull();
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(expect.objectContaining({ id: "op_receipt" }), {
        status: "SUCCEEDED",
        responsePayload: { skipped: "recorded-by-kept-late-capture-invoice", operationId: "op_kept" },
      });
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    });
  });

  it("refuses while the primary invoice's own card payment is still owed (its create PARTIAL)", async () => {
    rows.primaryCreate = { status: "PARTIAL", responsePayload: { paymentError: { message: "x" } }, manuallyResolvedAt: null };
    const seam = providers();

    await run(seam);

    expectRefused("own-payment-pending");
    expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
  });

  it("records it once an officer resolved that PARTIAL create in Xero (its payment recorded by hand)", async () => {
    rows.primaryCreate = {
      status: "PARTIAL",
      responsePayload: { paymentError: { message: "x" } },
      manuallyResolvedAt: new Date("2026-06-30T00:00:00.000Z"),
    };
    const seam = providers();

    await run(seam);

    expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: PRIMARY }));
  });

  it.each([
    ["the shortfall's invoice failed", {}],
    ["no invoice to record it on is known", { targets: [] }],
  ])("MUTATION: %s and another writer records part: an officer is told how much is left to record by hand (ALP-1257)", async (_name, overrides) => {
    mocks.readCaptureRecorder.mockResolvedValue({ ...gapTarget("FAILED"), alreadyRecordedCents: 2000, ...overrides });
    await run();
    expectRefused("gap-invoice-not-in-xero");
    expect(mocks.sendAdminXeroSyncErrorAlert.mock.calls[0]?.[0].errorMessage).toContain(
      LEFT_TO_OTHERS,
    );
  });

  it("refuses a gap invoice for its change that never reached Xero", async () => {
    mocks.readCaptureRecorder.mockResolvedValue(gapTarget("FAILED"));
    await run();
    expectRefused("gap-invoice-not-in-xero");
  });

  it("refuses, in words of its own, an invoice Xero did not return (J)", async () => {
    invoices = {};
    await run();
    expectRefused("xero-unreadable");
  });

  it("with nothing due and no gap invoice, asks #3980's check, and refuses when it finds no gap", async () => {
    invoices[PRIMARY] = { amountDue: 0 };
    const seam = providers();

    await run(seam);

    expect(mocks.recheckPrimaryInvoiceWorthGap).toHaveBeenCalledWith(expect.objectContaining({ bookingId: "booking_1", xeroInvoiceId: PRIMARY }));
    expectRefused("nothing-due");
    expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
  });

  it("MUTATION: records none of it where part would fit and the app may still bill the shortfall, and says so (ALP-1257)", async () => {
    invoices[PRIMARY] = { amountDue: 1000 };
    mocks.recheckPrimaryInvoiceWorthGap.mockResolvedValue({ gapCents: 5000, queueOperationId: null, reviewOperationId: "op_review" });
    mocks.appMayStillBillShortfall.mockResolvedValue(true);
    mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ gapBillsChange: true }));
    const seam = providers();

    await run(seam);

    expectRefused("gap-review-task");
    expect(mocks.appMayStillBillShortfall).toHaveBeenCalledWith("op_review");
    expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    const told = mocks.sendAdminXeroSyncErrorAlert.mock.calls[0]?.[0].errorMessage;
    expect(told).toContain("this payment is for a change in it");
    expect(told).toContain("This operation recorded nothing, even if part of the payment would fit an invoice in Xero now");
    expect(told).not.toContain("another Xero invoice, payment or operation");
    expect(told).toContain("Once a person has resolved that task, the app sends no invoice for it: retry this operation, and any part that fits is recorded");
  });

  describe("a payment that would leave some over, while the app may still bill the shortfall (ALP-1257)", () => {
    const OTHER = "inv_other_change";
    const otherInvoiceFirst = { kind: "CHANGE_INVOICE", operation: { id: "op_other_change", status: "SUCCEEDED", requestPayload: { recordPayment: false }, responsePayload: {}, manuallyResolvedAt: null }, link: { id: "link_other", xeroObjectId: OTHER, active: true } };
    beforeEach(() => {
      invoices[PRIMARY] = { amountDue: 0 };
      invoices[OTHER] = { amountDue: 1000 };
      mocks.recheckPrimaryInvoiceWorthGap.mockResolvedValue({ gapCents: 5000, queueOperationId: null, reviewOperationId: "op_review" });
      mocks.appMayStillBillShortfall.mockResolvedValue(true);
    });

    it("MUTATION: for another change, records the part that fits the first invoice and tells an officer of the rest", async () => {
      invoices[PRIMARY] = { amountDue: 1000 };
      const seam = providers();
      await run(seam);
      expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ invoiceId: PRIMARY, amountCents: 1000 }));
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledOnce();
    });

    it("MUTATION: for another change, where nothing fits, never says the shortfall's invoice may take it", async () => {
      await run();
      expectRefused("gap-review-task");
      const told = mocks.sendAdminXeroSyncErrorAlert.mock.calls[0]?.[0].errorMessage;
      expect(told).toContain("this payment is not known to be for a change in that shortfall");
      expect(told).not.toContain("tried again then");
      expect(told).not.toContain("a person has resolved that task");
    });

    it("MUTATION: for a change in the shortfall, records none of it though another change's invoice comes first and has room", async () => {
      mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ gapBillsChange: true, target: otherInvoiceFirst }));
      const seam = providers();
      await run(seam);
      expectRefused("gap-review-task");
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    });

    it.each([
      ["a held payment", true],
      ["a payment for another change, where nothing fits", false],
    ])("MUTATION: tells an officer what another writer records of %s, so nobody records it twice by hand", async (_name, gapBillsChange) => {
      mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ gapBillsChange, alreadyRecordedCents: 2000 }));
      await run();
      expectRefused("gap-review-task");
      expect(mocks.sendAdminXeroSyncErrorAlert.mock.calls[0]?.[0].errorMessage).toContain(
        LEFT_TO_OTHERS,
      );
    });

    // The sweep has no operation row before its first try, so "look for it" would find nothing and the officer would
    // record it a second time beside the sweep.
    it.each([
      ["all of it", 1000, 1000, ["This is about the other $70.00: record no more than that by hand."], ["to another Xero invoice, payment or operation"]],
      ["only part of it", 3000, 1000, ["The app leaves $20.00 of this payment to another Xero invoice, payment or operation, so this is about the other $50.00.", "if neither, record that $20.00 too."], ["$30.00"]],
    ])("MUTATION: never asks an officer to record the scheduled run's own share by hand, where that is %s that others count", async (_name, alreadyRecordedCents, creditReleaseCents, says, never) => {
      mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ gapBillsChange: true, alreadyRecordedCents, creditReleaseCents }));
      await run();
      expectRefused("gap-review-task");
      const told = mocks.sendAdminXeroSyncErrorAlert.mock.calls[0]?.[0].errorMessage;
      expect(told).toContain("The app records $10.00 of this payment itself, in a scheduled run, and normally emails you separately if it cannot. Do not record that $10.00 by hand unless that email asks you to, or two weeks have passed and it is still not in Xero.");
      for (const text of says) expect(told).toContain(text);
      for (const text of never) expect(told).not.toContain(text);
    });

    it("MUTATION: for another change, asks for no shortfall where another invoice comes first", async () => {
      mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ target: otherInvoiceFirst }));
      const seam = providers();
      await run(seam);
      expect(mocks.recheckPrimaryInvoiceWorthGap).not.toHaveBeenCalled();
      expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ invoiceId: OTHER, amountCents: 1000 }));
    });

    it("MUTATION: for a change in the shortfall, asks nothing where another invoice takes all of it", async () => {
      invoices[OTHER] = { amountDue: 8000 };
      mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ gapBillsChange: true, target: otherInvoiceFirst }));
      const seam = providers();
      await run(seam);
      expect(mocks.recheckPrimaryInvoiceWorthGap).not.toHaveBeenCalled();
      expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ invoiceId: OTHER, amountCents: 8000 }));
    });

    it("MUTATION: another invoice comes first with no room and the app never bills the shortfall: nothing is due, as before", async () => {
      invoices[OTHER] = { amountDue: 0 };
      mocks.appMayStillBillShortfall.mockResolvedValue(false);
      mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ gapBillsChange: true, target: otherInvoiceFirst }));
      await run();
      expectRefused("nothing-due");
    });
  });

  it("MUTATION: records the part that fits where the app never bills what the task is for, an overcharge included (ALP-1257)", async () => {
    invoices[PRIMARY] = { amountDue: 1000 };
    mocks.recheckPrimaryInvoiceWorthGap.mockResolvedValue({ gapCents: -5000, queueOperationId: null, reviewOperationId: "op_review" });
    mocks.appMayStillBillShortfall.mockResolvedValue(false);
    mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ gapBillsChange: true }));
    const seam = providers();

    await run(seam);

    expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ invoiceId: PRIMARY, amountCents: 1000 }));
    expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledOnce();
  });

  it.each([0, 8000])(
    "waits for a gap invoice #3980's check raised (it took %i cents of other cash, never this receipt's), never finishing as recorded by it (G)",
    async (cashTakenCents) => {
      invoices[PRIMARY] = { amountDue: 0 };
      mocks.recheckPrimaryInvoiceWorthGap.mockResolvedValue({
        gapCents: 8000,
        queueOperationId: "op_gap_new",
        alreadyQueued: false,
        cashTakenCents,
        reviewOperationId: null,
      });
      await expectWait();
      expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
    },
  );

  it("closes the row unsent for a capture the club does not keep", async () => {
    mocks.lateCaptureRefundState.mockResolvedValue("refunded");
    const seam = providers();

    await run(seam);

    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(expect.objectContaining({ id: "op_receipt" }), {
      status: "CANCELLED",
      responsePayload: { skipped: "capture-not-kept", refundState: "refunded" },
    });
    expect(seam.getAuthenticatedXeroClient).not.toHaveBeenCalled();
  });

  it("tells an officer when a refund note queued before the receipt names the booking's invoice, not the gap invoice it paid (L)", async () => {
    invoices[GAP] = { amountDue: 8000 };
    mocks.readCaptureRecorder.mockResolvedValue(gapTarget());
    mocks.findFirstRefund.mockResolvedValue({ createdAt: new Date("2026-06-30T00:00:00.000Z") });
    mocks.findManyOperation.mockResolvedValue([
      { id: "op_note_primary", requestPayload: { queueType: "REFUND_CREDIT_NOTE" } },
      { id: "op_note_gap", requestPayload: { queueType: "REFUND_CREDIT_NOTE", creditsInvoiceId: GAP } },
    ]);

    await run();

    expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledTimes(1);
    expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(
      expect.objectContaining({ errorMessage: expect.stringContaining("op_note_primary") }),
    );
    expect(mocks.sendAdminXeroSyncErrorAlert.mock.calls[0][0].errorMessage).not.toContain("op_note_gap");
  });

  it("plans its own payment instead of adopting the sweep's equal payment (#4435)", async () => {
    invoices[PRIMARY] = { amountDue: 8000, payments: [{ paymentID: "sweep_payment", reference: "Stripe pi_change", amount: 80 }] };
    mocks.findManyLink.mockResolvedValue([{ xeroObjectId: "sweep_payment" }]);
    const seam = providers();

    await expect(run(seam)).resolves.toBe("xero_payment_1");

    expect(storedPlan()).toMatchObject({ invoiceId: PRIMARY, amountCents: 8000, capturedCents: 8000 });
    expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      invoiceId: PRIMARY,
      amountCents: 8000,
      idempotencyKey: `payment-intent:pi_change:additional-capture-payment:${PRIMARY}:v1`,
    }));
  });

  describe("a retry, with the decision stored", () => {
    const plan = { target: "GAP_INVOICE", invoiceId: GAP, amountCents: 8000, capturedCents: 8000, date: "2026-06-30" };
    beforeEach(() => {
      mocks.findUniqueOperation.mockResolvedValue({ requestPayload: { ...PAYLOAD, plan } });
    });

    it("sends the same invoice, amount, date and Xero key, never deciding again", async () => {
      invoices[GAP] = { amountDue: 8000 };
      const seam = providers();

      await run(seam);

      // Round 4 (1b): who records it is read again, but nothing is decided again.
      expect(mocks.readCaptureRecorder).toHaveBeenCalledTimes(1);
      expect(mocks.findManyLink).not.toHaveBeenCalled();
      expect(mocks.updateOperation).not.toHaveBeenCalled();
      expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledWith(
        expect.objectContaining({
          invoiceId: GAP,
          amountCents: 8000,
          date: "2026-06-30",
          idempotencyKey: `payment-intent:pi_change:additional-capture-payment:${GAP}:v1`,
        }),
      );
    });

    it("sends its stored payment when the same reference and amount belong to the sweep (#4435)", async () => {
      invoices[GAP] = { amountDue: 8000, payments: [{ paymentID: "sweep_payment", reference: "Stripe pi_change", amount: 80 }] };
      mocks.findManyLink.mockResolvedValue([{ xeroObjectId: "sweep_payment" }]);
      const seam = providers();

      await expect(run(seam)).resolves.toBe("xero_payment_1");

      expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        invoiceId: GAP,
        amountCents: 8000,
        role: ADDITIONAL_CAPTURE_PAYMENT_ROLE,
        idempotencyKey: `payment-intent:pi_change:additional-capture-payment:${GAP}:v1`,
      }));
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ xeroObjectId: "xero_payment_1" }));
      expect(mocks.findManyLink).toHaveBeenCalledExactlyOnceWith({
        where: { role: "CREDIT_RELEASE_PAYMENT", active: true, xeroObjectType: "PAYMENT", xeroObjectId: { in: ["sweep_payment"] } },
        select: { xeroObjectId: true },
      });
    });

    it.each([10, undefined, NaN, Infinity])("does not recover a payment with the right reference but amount %s (#4435)", async (amount) => {
      invoices[GAP] = { amountDue: 8000, payments: [{ paymentID: "wrong_amount", reference: "Stripe pi_change", amount }] };
      const seam = providers();

      await expect(run(seam)).resolves.toBe("xero_payment_1");

      expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledTimes(1);
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ xeroObjectId: "xero_payment_1" }));
    });

    it.each(["DELETED", "VOIDED"])("does not recover a %s payment even with the right reference and amount", async (status) => {
      invoices[GAP] = { amountDue: 8000, payments: [{ paymentID: "retired_payment", reference: "Stripe pi_change", amount: 80, status }] };
      const seam = providers();

      await expect(run(seam)).resolves.toBe("xero_payment_1");

      expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledTimes(1);
    });

    it("still refuses changed figures when only the sweep's equal payment exists (#4435)", async () => {
      invoices[GAP] = { amountDue: 0, payments: [{ paymentID: "sweep_payment", reference: "Stripe pi_change", amount: 80 }] };
      mocks.findManyLink.mockResolvedValue([{ xeroObjectId: "sweep_payment" }]);
      const seam = providers();

      await run(seam);

      expectRefused("figures-changed");
      expect(mocks.failXeroSyncOperation.mock.calls[0][3].lastErrorMessage).toContain("no payment of this amount that is not already the credit-release payment");
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    });

    it("skips the sweep's first match and recovers its own second payment (#4435)", async () => {
      invoices[GAP] = { amountDue: 0, payments: [
        { paymentID: "sweep_payment", reference: "Stripe pi_change", amount: 80 },
        { paymentID: "receipt_payment", reference: "Stripe pi_change", amount: 80 },
      ] };
      mocks.findManyLink.mockResolvedValue([{ xeroObjectId: "sweep_payment" }]);
      const seam = providers();

      await expect(run(seam)).resolves.toBe("receipt_payment");

      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ xeroObjectId: "receipt_payment" }));
    });

    it.each([
      ["a supplementary invoice now names or covers it", { kind: "supplementary-invoice", operationId: "op_repair_invoice" }],
      ["the primary's own payment records it", { kind: "primary-invoice" }],
    ])("MUTATION round 4 (1b): refuses, telling an officer, rather than send a stored decision where %s", async (_label, recorder) => {
      invoices[GAP] = { amountDue: 8000 };
      mocks.readCaptureRecorder.mockResolvedValue(recorder);
      const seam = providers();

      await run(seam);

      expectRefused("recorded-elsewhere");
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    });

    it("MUTATION round 5 (item 2): links its own payment found by reference, rather than refuse it, and tells an officer another document records it too", async () => {
      invoices[GAP] = { amountDue: 0, payments: [{ paymentID: "xero_payment_first", reference: "Stripe pi_change", amount: 80, status: "AUTHORISED" }] };
      mocks.readCaptureRecorder.mockResolvedValue({ kind: "supplementary-invoice", operationId: "op_repair_invoice" });
      const seam = providers();

      await expect(run(seam)).resolves.toBe("xero_payment_first");

      expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(expect.objectContaining({ id: "op_receipt" }), expect.objectContaining({ xeroObjectId: "xero_payment_first" }));
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(
        expect.objectContaining({ errorMessage: expect.stringContaining("another document now records it too") }),
      );
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    });

    it("MUTATION round 6 (item 2): switches an invoice that has not sent yet to raise unpaid, under its anchor lock, and says so", async () => {
      invoices[GAP] = { amountDue: 0, payments: [{ paymentID: "xero_payment_first", reference: "Stripe pi_change", amount: 80, status: "AUTHORISED" }] };
      mocks.readCaptureRecorder.mockResolvedValue({ kind: "supplementary-invoice", operationId: "op_repair_invoice" });
      const repairRow = { status: "PENDING", localModel: "BookingModification", localId: "mod_change", requestPayload: { recordPayment: true, paymentIntentId: "pi_change" } };
      mocks.findUniqueOperation.mockImplementation(async ({ where }: { where: { id: string } }) =>
        where.id === "op_repair_invoice" ? repairRow : { requestPayload: { ...PAYLOAD, plan } },
      );
      const seam = providers();

      await expect(run(seam)).resolves.toBe("xero_payment_first");

      expect(mocks.lockSupplementaryInvoiceAnchor).toHaveBeenCalledWith(expect.anything(), "mod_change");
      expect(mocks.updateManyOperation).toHaveBeenCalledWith({
        where: { id: "op_repair_invoice", status: "PENDING" },
        data: { requestPayload: { recordPayment: false, paymentIntentId: "pi_change" } },
      });
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(
        expect.objectContaining({ errorMessage: expect.stringContaining("now set to be raised unpaid") }),
      );
    });

    describe("which unsent invoice it switches (round 9, items 2 and 3)", () => {
      const switching = async (row: Record<string, unknown>, secondRead?: Record<string, unknown>) => {
        invoices[GAP] = { amountDue: 0, payments: [{ paymentID: "xero_payment_first", reference: "Stripe pi_change", amount: 80, status: "AUTHORISED" }] };
        mocks.readCaptureRecorder.mockResolvedValue({ kind: "supplementary-invoice", operationId: "op_other" });
        let reads = 0;
        mocks.findUniqueOperation.mockImplementation(async ({ where }: { where: { id: string } }) => {
          if (where.id !== "op_other") return { requestPayload: { ...PAYLOAD, plan } };
          reads += 1;
          return reads > 2 && secondRead ? secondRead : row;
        });
        await run();
        return mocks.updateManyOperation.mock.calls.filter(([args]) => (args as { where: { id: string } }).where.id === "op_other");
      };
      const base = { localModel: "BookingModification", localId: "mod_change", responsePayload: null, xeroObjectId: null };

      it("MUTATION: never a #3980 gap invoice, which may pay for other captures - an officer checks Xero", async () => {
        const writes = await switching({ ...base, status: "PENDING", requestPayload: { primaryInvoiceGap: true, paymentIntentId: "pi_change" } });
        expect(writes).toEqual([]);
        expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(
          expect.objectContaining({ errorMessage: expect.stringContaining("another document now records it too") }),
        );
      });

      it("MUTATION: never an invoice of another change naming another capture", async () => {
        const writes = await switching({ ...base, localId: "mod_other", status: "PENDING", requestPayload: { paymentIntentId: "pi_other" } });
        expect(writes).toEqual([]);
      });

      it("MUTATION: a FAILED row whose response names a Xero invoice is not unsent; one with none is", async () => {
        const failedInXero = { ...base, status: "FAILED", requestPayload: {}, responsePayload: { invoice: { invoices: [{ invoiceID: "inv_made" }] } } };
        expect(await switching(failedInXero)).toEqual([]);
        vi.clearAllMocks();
        mocks.updateManyOperation.mockResolvedValue({ count: 1 });
        mocks.txFindFirstLink.mockResolvedValue(null);
        const failedBeforeXero = { ...base, status: "FAILED", requestPayload: {}, responsePayload: { message: "Xero 500" } };
        expect(await switching(failedBeforeXero)).toEqual([
          [{ where: { id: "op_other", status: "FAILED" }, data: { requestPayload: { recordPayment: false } } }],
        ]);
        expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(
          expect.objectContaining({ errorMessage: expect.stringContaining("Check Xero shows the payment once") }),
        );
      });

      it("MUTATION: a waiting invoice released between its read and the guarded write is read again once and switched", async () => {
        mocks.updateManyOperation.mockImplementation(async ({ where }: { where: { id: string; status: string } }) => ({
          count: where.id === "op_other" && where.status === "WAITING_PAYMENT" ? 0 : 1,
        }));
        const writes = await switching(
          { ...base, status: "WAITING_PAYMENT", requestPayload: { paymentIntentId: "pi_change" } },
          { ...base, status: "PENDING", requestPayload: { paymentIntentId: "pi_change" } },
        );
        expect(writes.map(([args]) => (args as { where: { status: string } }).where.status)).toEqual(["WAITING_PAYMENT", "PENDING"]);
      });
    });

    it("leaves an invoice already in Xero as it is, and tells an officer to check for the second recording", async () => {
      invoices[GAP] = { amountDue: 0, payments: [{ paymentID: "xero_payment_first", reference: "Stripe pi_change", amount: 80, status: "AUTHORISED" }] };
      mocks.readCaptureRecorder.mockResolvedValue({ kind: "supplementary-invoice", operationId: "op_repair_invoice" });
      mocks.findUniqueOperation.mockImplementation(async ({ where }: { where: { id: string } }) =>
        where.id === "op_repair_invoice"
          ? { status: "SUCCEEDED", localModel: "BookingModification", localId: "mod_change", requestPayload: {} }
          : { requestPayload: { ...PAYLOAD, plan } },
      );

      await run();

      expect(mocks.updateManyOperation).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: "op_repair_invoice", status: "SUCCEEDED" } }));
      expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(
        expect.objectContaining({ errorMessage: expect.stringContaining("another document now records it too") }),
      );
    });

    it("MUTATION round 5 (item 1): a stored decision, then an UNPAID invoice the repair tool raised naming the capture, then the retry - records it once, as decided", async () => {
      // What `readCaptureRecorder` answers for an unpaid invoice naming the intent: the receipt still records it.
      mocks.findUniqueOperation.mockResolvedValue({ requestPayload: { ...PAYLOAD, plan: { ...plan, target: "PRIMARY_INVOICE", invoiceId: PRIMARY } } });
      invoices[PRIMARY] = { amountDue: 8000 };
      mocks.readCaptureRecorder.mockResolvedValue(
        receiptRecorder({
          target: {
            kind: "CHANGE_INVOICE",
            operation: { id: "op_repair_invoice", status: "PENDING", requestPayload: { paymentIntentId: "pi_change", recordPayment: false }, responsePayload: null, manuallyResolvedAt: null },
            link: null,
          },
        }),
      );
      const seam = providers();

      await run(seam);

      expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
      expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledTimes(1);
      expect(seam.createXeroPaymentForInvoice).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: PRIMARY, amountCents: 8000 }));
    });

    it("links what the first try recorded, if Xero has it", async () => {
      invoices[GAP] = { amountDue: 0, payments: [{ paymentID: "xero_payment_first", reference: "Stripe pi_change", amount: 80, status: "AUTHORISED" }] };
      const seam = providers();

      await expect(run(seam)).resolves.toBe("xero_payment_first");
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    });

    it("refuses, saying to record it by hand, rather than choosing another invoice, when that invoice no longer has it due", async () => {
      invoices[GAP] = { amountDue: 3000 };
      const seam = providers();

      await run(seam);

      expectRefused("figures-changed");
      expect(mocks.failXeroSyncOperation.mock.calls[0][3].lastErrorMessage).toContain("Record it by hand in Xero");
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    });

    it("re-checks a primary decision's room net of the applied credit still to be allocated (I)", async () => {
      mocks.findUniqueOperation.mockResolvedValue({ requestPayload: { ...PAYLOAD, plan: { ...plan, target: "PRIMARY_INVOICE", invoiceId: PRIMARY } } });
      invoices[PRIMARY] = { amountDue: 10000 };
      mocks.cardSettleAppliedCreditCents.mockResolvedValue(4000);
      const seam = providers();

      await run(seam);

      expectRefused("figures-changed");
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    });
  });

  describe("storing the decision under the change's anchor lock (round 6, 1b)", () => {
    it("stores it in a transaction under the capture's change's lock, after reading who records it again there", async () => {
      await run();
      expect(mocks.lockSupplementaryInvoiceAnchor).toHaveBeenCalledWith(expect.anything(), "mod_change");
      expect(mocks.readCaptureRecorder).toHaveBeenCalledTimes(2);
      expect(mocks.readCaptureRecorder.mock.calls[1]![1]).toBeDefined();
      const lockCalls = mocks.lockSupplementaryInvoiceAnchor.mock.invocationCallOrder;
      expect(lockCalls[lockCalls.length - 1]).toBeLessThan(mocks.readCaptureRecorder.mock.invocationCallOrder[1]!);
      const storedAt = mocks.updateManyOperation.mock.invocationCallOrder.find(
        (_order, index) => mocks.updateManyOperation.mock.calls[index]?.[0]?.data?.requestPayload?.plan,
      );
      expect(mocks.readCaptureRecorder.mock.invocationCallOrder[1]).toBeLessThan(storedAt!);
    });

    it("MUTATION: stands down, storing nothing and sending nothing, where an invoice for the change came to record it meanwhile", async () => {
      mocks.readCaptureRecorder
        .mockResolvedValueOnce(receiptRecorder())
        .mockResolvedValueOnce({ kind: "supplementary-invoice", operationId: "op_repair_invoice" });
      const seam = providers();

      await expect(run(seam)).resolves.toBeNull();

      expect(mocks.updateOperation).not.toHaveBeenCalled();
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
        expect.objectContaining({ id: "op_receipt" }),
        expect.objectContaining({ status: "SUCCEEDED", responsePayload: expect.objectContaining({ skipped: "recorded-by-supplementary-invoice" }) }),
      );
    });

    it("round 7: a review charge's capture (no stamp) stores under the lock of the change its reason names", async () => {
      mocks.findUniqueTransaction.mockResolvedValue(
        capture({ bookingModificationId: null, reason: buildEditFinancialReviewChargeReason("mod_review") }),
      );
      await run();
      expect(mocks.lockSupplementaryInvoiceAnchor).toHaveBeenLastCalledWith(expect.anything(), "mod_review");
      expect(mocks.readCaptureRecorder.mock.calls[1]![0]).toEqual(expect.objectContaining({ bookingModificationId: "mod_review" }));
      expect(storedPlan()).toEqual(expect.objectContaining({ invoiceId: PRIMARY }));
    });

    it("round 7: a capture no change can be read from stores under the BOOKING's lock where nothing could be recording it", async () => {
      mocks.findUniqueTransaction.mockResolvedValue(capture({ bookingModificationId: null, reason: null }));
      await run();
      expect(mocks.lockSupplementaryInvoiceAnchor).toHaveBeenLastCalledWith(expect.anything(), "booking_1");
      expect(storedPlan()).toEqual(expect.objectContaining({ invoiceId: PRIMARY }));
    });

    it("MUTATION round 7: refuses, telling an officer, a capture no change can be read from where a paid invoice on the booking names no capture", async () => {
      mocks.findUniqueTransaction.mockResolvedValue(capture({ bookingModificationId: null, reason: null }));
      mocks.findManyOperation.mockImplementation(async ({ where }: { where: { queueType?: string } }) =>
        where.queueType === "SUPPLEMENTARY_INVOICE" ? [{ requestPayload: { bookingId: "booking_1", recordPayment: true } }] : [],
      );
      const seam = providers();
      await run(seam);
      expect(mocks.updateOperation).not.toHaveBeenCalled();
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
      expectRefused("change-unknown");
    });

    it("MUTATION round 9 (item 4): refuses a capture no change can be read from where a change of the booking has its invoice's payment linked in Xero", async () => {
      mocks.findUniqueTransaction.mockResolvedValue(capture({ bookingModificationId: null, reason: null }));
      mocks.txFindManyModification.mockResolvedValue([{ id: "mod_old" }]);
      mocks.txFindManyLink.mockResolvedValue([{ localId: "mod_old" }]);
      const seam = providers();
      await run(seam);
      expect(mocks.txFindManyLink).toHaveBeenCalledWith({
        where: { localModel: "BookingModification", localId: { in: ["mod_old"] }, role: "SUPPLEMENTARY_INVOICE_PAYMENT", active: true },
        select: { localId: true },
      });
      expect(seam.createXeroPaymentForInvoice).not.toHaveBeenCalled();
      expectRefused("change-unknown");
    });

    it("MUTATION round 11 (item 1): plans freely where the booking's paid change invoice names its own capture", async () => {
      mocks.findUniqueTransaction.mockResolvedValue(capture({ bookingModificationId: null, reason: null }));
      mocks.txFindManyModification.mockResolvedValue([{ id: "mod_named" }]);
      mocks.txFindManyLink.mockResolvedValue([{ localId: "mod_named" }]);
      mocks.findManyOperation.mockImplementation(async ({ where }: { where: { queueType?: string; localModel?: string } }) =>
        where.queueType === "SUPPLEMENTARY_INVOICE" && where.localModel
          ? [{ localId: "mod_named", requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", paymentIntentId: "pi_named" } }]
          : [],
      );
      await run();
      expect(storedPlan()).toEqual(expect.objectContaining({ invoiceId: PRIMARY }));
    });

    it("decides again on the next run where the invoice it belongs to changed meanwhile", async () => {
      mocks.readCaptureRecorder.mockResolvedValueOnce(receiptRecorder()).mockResolvedValueOnce(gapTarget());
      const seam = providers();
      await expectWait(seam);
      expect(mocks.updateOperation).not.toHaveBeenCalled();
    });
  });

  it("fails the row on a Xero write error, and keeps the stored decision for the retry", async () => {
    const seam = providers();
    seam.createXeroPaymentForInvoice.mockRejectedValueOnce(new Error("Xero 500"));

    await expect(run(seam)).rejects.toThrow("Xero 500");

    expect(storedPlan()).toEqual(expect.objectContaining({ invoiceId: PRIMARY }));
    expect(mocks.failXeroSyncOperation).toHaveBeenCalledWith(expect.objectContaining({ id: "op_receipt" }), expect.objectContaining({ message: "Xero 500" }));
  });
});

describe("supplementaryReplayMayRecordPayment (rounds 9 and 11)", () => {
  const ask = () => supplementaryReplayMayRecordPayment({ operationId: "op_change_invoice", bookingId: "booking_1", bookingModificationId: "mod_change" });
  const writes = () => mocks.updateManyOperation.mock.calls.filter(([args]) => (args as { where: { id: string } }).where.id === "op_change_invoice");

  it("asks under the change's anchor lock, and says no, writing nothing, where the row is already unpaid", async () => {
    mocks.findUniqueOperation.mockResolvedValue({ status: "FAILED", requestPayload: { recordPayment: false } });
    await expect(ask()).resolves.toEqual({ recordPayment: false, raisedUnpaid: false });
    expect(mocks.lockSupplementaryInvoiceAnchor).toHaveBeenCalledWith(expect.anything(), "mod_change");
    expect(mocks.lockSupplementaryInvoiceAnchor.mock.invocationCallOrder[0]).toBeLessThan(mocks.findUniqueOperation.mock.invocationCallOrder[0]!);
    expect(writes()).toEqual([]);
  });

  it("MUTATION round 11: where a capture's receipt records it, sets the row itself unpaid there, guarded on its status, and says so", async () => {
    mocks.findUniqueOperation.mockResolvedValue({ status: "FAILED", requestPayload: { paymentIntentId: "pi_change" } });
    mocks.findManyTransaction.mockResolvedValue([{ id: "ptx_1" }]);
    mocks.txFindFirstLink.mockResolvedValue({ id: "receipt_link" });
    await expect(ask()).resolves.toEqual({ recordPayment: false, raisedUnpaid: true });
    expect(writes()).toEqual([
      [
        {
          where: { id: "op_change_invoice", status: { in: ["FAILED", "PARTIAL"] } },
          data: { requestPayload: { paymentIntentId: "pi_change", recordPayment: false } },
        },
      ],
    ]);
  });

  it("MUTATION round 12: a receipt RUNNING with no decision stored leaves the invoice paying - it reads this row again before it decides", async () => {
    mocks.findUniqueOperation.mockResolvedValue({ status: "FAILED", requestPayload: { paymentIntentId: "pi_change" } });
    mocks.findManyTransaction.mockResolvedValue([{ id: "ptx_1" }]);
    mocks.txFindFirstLink.mockResolvedValue(null);
    mocks.findManyOperation.mockResolvedValue([{ status: "RUNNING", requestPayload: { queueType: "ADDITIONAL_CAPTURE_RECEIPT" } }]);
    await expect(ask()).resolves.toEqual({ recordPayment: true, raisedUnpaid: false });
    expect(writes()).toEqual([]);
    // Control: once it stores its decision, it counts.
    mocks.findManyOperation.mockResolvedValue([{ status: "RUNNING", requestPayload: { plan: { invoiceId: "inv_1" } } }]);
    await expect(ask()).resolves.toEqual({ recordPayment: false, raisedUnpaid: true });
  });

  it("MUTATION round 12: never writes to a row that is not unsent (RUNNING), nor says it raised it unpaid; a lost guard says so too", async () => {
    mocks.findManyTransaction.mockResolvedValue([{ id: "ptx_1" }]);
    mocks.txFindFirstLink.mockResolvedValue({ id: "receipt_link" });
    mocks.findUniqueOperation.mockResolvedValue({ status: "RUNNING", requestPayload: { paymentIntentId: "pi_change" } });
    await expect(ask()).resolves.toEqual({ recordPayment: false, raisedUnpaid: false });
    expect(writes()).toEqual([]);

    mocks.findUniqueOperation.mockResolvedValue({ status: "FAILED", requestPayload: { paymentIntentId: "pi_change" } });
    mocks.updateManyOperation.mockResolvedValueOnce({ count: 0 });
    await expect(ask()).resolves.toEqual({ recordPayment: false, raisedUnpaid: false });
  });

  it("records, writing nothing, where no receipt records it", async () => {
    mocks.findUniqueOperation.mockResolvedValue({ status: "FAILED", requestPayload: { paymentIntentId: "pi_change" } });
    mocks.findManyTransaction.mockResolvedValue([]);
    await expect(ask()).resolves.toEqual({ recordPayment: true, raisedUnpaid: false });
    expect(writes()).toEqual([]);
  });

  it("leaves a #3980 gap invoice as it was asked: it decides its own cash", async () => {
    mocks.findUniqueOperation.mockResolvedValue({ status: "FAILED", requestPayload: { primaryInvoiceGap: true } });
    mocks.findManyTransaction.mockResolvedValue([{ id: "ptx_1" }]);
    mocks.txFindFirstLink.mockResolvedValue({ id: "receipt_link" });
    await expect(ask()).resolves.toEqual({ recordPayment: true, raisedUnpaid: false });
    expect(writes()).toEqual([]);
  });

  it("MUTATION #4494: raises a gap invoice unpaid where its payment would overlap the credit-release sweep's share - asked after the lock, guarded on an unsent status", async () => {
    const gapPayload = { primaryInvoiceGap: true, recordPayment: true, coveredPaymentIntentIds: ["pi_release"], coveredCaptureCents: { pi_release: 3_000 } };
    // Here an earlier attempt may have paid, so the answer still names its captures.
    const unpaid = { ...gapPayload, recordPayment: false };
    mocks.findUniqueOperation.mockResolvedValue({ status: "FAILED", requestPayload: gapPayload });
    mocks.unpaidGapPayloadIfOverlapping.mockResolvedValue(unpaid);
    await expect(ask()).resolves.toEqual({ recordPayment: false, raisedUnpaid: true });
    expect(mocks.unpaidGapPayloadIfOverlapping).toHaveBeenCalledWith({ operationId: "op_change_invoice", bookingId: "booking_1", payload: gapPayload });
    expect(mocks.transaction.mock.invocationCallOrder[0]).toBeLessThan(mocks.unpaidGapPayloadIfOverlapping.mock.invocationCallOrder[0]!);
    expect(writes()).toEqual([[{ where: { id: "op_change_invoice", status: { in: ["FAILED", "PARTIAL"] } }, data: { requestPayload: unpaid } }]]);
  });
});

describe("readAdditionalCaptureReceiptPayload", () => {
  it("refuses a payload whose stored decision does not parse, so a retry never decides again", () => {
    expect(readAdditionalCaptureReceiptPayload(PAYLOAD)).toEqual(PAYLOAD);
    expect(readAdditionalCaptureReceiptPayload({ ...PAYLOAD, plan: { target: "PRIMARY_INVOICE" } })).toBeNull();
    expect(
      readAdditionalCaptureReceiptPayload({
        ...PAYLOAD,
        plan: {
          target: "PRIMARY_INVOICE",
          invoiceId: PRIMARY,
          amountCents: 1000,
          capturedCents: 8000,
          date: "2026-06-30",
          legs: [
            { target: "CHANGE_INVOICE", invoiceId: "33333333-3333-4333-8333-333333333333", amountCents: 5000 },
            { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 3000 },
          ],
        },
      }),
    ).toBeNull();
    const legacy = readAdditionalCaptureReceiptPayload({
      ...PAYLOAD,
      plan: { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 8000, capturedCents: 8000, date: "2026-06-30" },
    });
    expect(legacy?.plan?.legs).toEqual([{ target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 8000 }]);
    expect(
      readAdditionalCaptureReceiptPayload({
        ...PAYLOAD,
        plan: { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: 9000, capturedCents: 8000, date: "2026-06-30" },
      }),
    ).toBeNull();
  });
});

describe("enqueueAdditionalCaptureReceiptOperation", () => {
  const tx = { xeroSyncOperation: { findMany: vi.fn() } };
  const eligible = (overrides: Record<string, unknown> = {}, payment: Record<string, unknown> = {}) => ({
    id: "ptx_1",
    kind: "ADDITIONAL",
    source: "STRIPE",
    status: "SUCCEEDED",
    bookingModificationId: "mod_1",
    payment: { id: "payment_1", bookingId: "booking_1", xeroInvoiceId: PRIMARY, source: "STRIPE", booking: { status: "CONFIRMED" }, ...payment },
    ...overrides,
  });
  beforeEach(() => {
    tx.xeroSyncOperation.findMany.mockReset();
    mocks.transaction.mockImplementation(async (fn: (client: typeof tx) => unknown) => fn(tx));
    mocks.findUniqueTransaction.mockResolvedValue(eligible());
    mocks.startXeroSyncOperation.mockResolvedValue({ id: "op_receipt" });
  });

  it("queues one row per capture under the change's supplementary-invoice anchor lock, after asking who records it", async () => {
    tx.xeroSyncOperation.findMany.mockResolvedValue([]);

    await expect(enqueueAdditionalCaptureReceiptOperation("pi_change")).resolves.toEqual({
      outcome: "queued",
      queueOperationId: "op_receipt",
    });

    expect(mocks.lockSupplementaryInvoiceAnchor).toHaveBeenCalledWith(tx, "mod_1");
    expect(mocks.readCaptureRecorder).toHaveBeenCalledWith(
      { bookingId: "booking_1", primaryInvoiceId: PRIMARY, paymentIntentId: "pi_change", bookingModificationId: "mod_1" },
      tx,
    );
    expect(mocks.lockSupplementaryInvoiceAnchor.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.readCaptureRecorder.mock.invocationCallOrder[0],
    );
    expect(mocks.startXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        entityType: "PAYMENT",
        localModel: "PaymentTransaction",
        localId: "ptx_1",
        status: "PENDING",
        correlationKey: "payment-intent:pi_change:additional-capture-receipt:v1",
        idempotencyKey: "payment-intent:pi_change:additional-capture-receipt:v1",
        requestPayload: PAYLOAD,
        store: tx,
      }),
    );
  });

  it.each([
    [{ kind: "primary-invoice" }, "recorded-by-primary-invoice"],
    [{ kind: "supplementary-invoice", operationId: "op_supp" }, "recorded-by-supplementary-invoice"],
    [{ kind: "kept-late-capture-invoice", operationId: "op_kept" }, "recorded-by-kept-late-capture-invoice"],
    [{ kind: "credit-release-sweep" }, "recorded-by-credit-release-sweep"],
  ])("stands down, under the lock, where another writer records it (%o)", async (recorder, reason) => {
    tx.xeroSyncOperation.findMany.mockResolvedValue([]);
    mocks.readCaptureRecorder.mockResolvedValue(recorder);

    await expect(enqueueAdditionalCaptureReceiptOperation("pi_change")).resolves.toEqual({ outcome: "not-eligible", reason });
    expect(mocks.startXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("finds the row the webhook or the confirm route queued first, and queues no second", async () => {
    tx.xeroSyncOperation.findMany.mockResolvedValue([{ id: "op_first", status: "PENDING", responsePayload: null }]);

    await expect(enqueueAdditionalCaptureReceiptOperation("pi_change")).resolves.toEqual({
      outcome: "already-queued",
      queueOperationId: "op_first",
    });
    expect(mocks.startXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("MUTATION ALP-1328: a row that finished for a supplementary invoice never hides the live one queued since", async () => {
    tx.xeroSyncOperation.findMany.mockResolvedValue([
      { id: "op_left", status: "SUCCEEDED", responsePayload: { skipped: "recorded-by-supplementary-invoice" } },
      { id: "op_live", status: "PENDING", responsePayload: null },
    ]);
    await expect(enqueueAdditionalCaptureReceiptOperation("pi_change")).resolves.toEqual({ outcome: "already-queued", queueOperationId: "op_live" });
    expect(mocks.startXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("round 7: locks the change a review charge's reason names where the ledger row carries no stamp", async () => {
    tx.xeroSyncOperation.findMany.mockResolvedValue([]);
    mocks.findUniqueTransaction.mockResolvedValue(
      eligible({ bookingModificationId: null, reason: buildEditFinancialReviewChargeReason("mod_review") }),
    );

    await enqueueAdditionalCaptureReceiptOperation("pi_change");
    expect(mocks.lockSupplementaryInvoiceAnchor).toHaveBeenCalledWith(tx, "mod_review");
  });

  it("locks the booking where the ledger row names no change", async () => {
    tx.xeroSyncOperation.findMany.mockResolvedValue([]);
    mocks.findUniqueTransaction.mockResolvedValue(eligible({ bookingModificationId: null }));

    await enqueueAdditionalCaptureReceiptOperation("pi_change");
    expect(mocks.lockSupplementaryInvoiceAnchor).toHaveBeenCalledWith(tx, "booking_1");
  });

  it.each([
    ["the booking's own payment", eligible({ kind: "PRIMARY" }), "not-a-change-card-capture"],
    ["an uncaptured ask", eligible({ status: "PENDING" }), "not-a-change-card-capture"],
    ["a booking Xero never invoiced", eligible({}, { xeroInvoiceId: null }), "no-primary-invoice"],
    ["a cancelled booking (K)", eligible({}, { booking: { status: "CANCELLED" } }), "booking-cancelled"],
    ["a booking paid by internet banking (H)", eligible({}, { source: "INTERNET_BANKING" }), "not-a-card-booking"],
  ])("queues nothing for %s", async (_label, transaction, reason) => {
    mocks.findUniqueTransaction.mockResolvedValue(transaction);

    await expect(enqueueAdditionalCaptureReceiptOperation("pi_change")).resolves.toEqual({ outcome: "not-eligible", reason });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  describe("#4324: a kept late capture on a cancelled booking", () => {
    const keepTx = {
      xeroSyncOperation: { findMany: vi.fn() },
      manualRefundTask: { findUnique: vi.fn() },
      paymentTransaction: { findUnique: mocks.findUniqueTransaction },
    };
    beforeEach(() => {
      keepTx.xeroSyncOperation.findMany.mockReset().mockResolvedValue([]);
      keepTx.manualRefundTask.findUnique.mockReset().mockResolvedValue({ status: "DISMISSED" });
      mocks.findUniqueTransaction.mockResolvedValue(eligible({}, { booking: { status: "CANCELLED" } }));
    });

    it("MUTATION: queues it on the keep's own transaction, under the anchor lock, once the task is read there still kept", async () => {
      await expect(
        enqueueAdditionalCaptureReceiptOperation("pi_change", { store: keepTx as never, keptLateCapture: true }),
      ).resolves.toEqual({ outcome: "queued", queueOperationId: "op_receipt" });
      expect(mocks.transaction).not.toHaveBeenCalled();
      expect(mocks.lockSupplementaryInvoiceAnchor).toHaveBeenCalledWith(keepTx, "mod_1");
      expect(keepTx.manualRefundTask.findUnique).toHaveBeenCalledWith({
        where: { lateCaptureApprovalIntentId: "pi_change" },
        select: { status: true },
      });
      expect(mocks.lockSupplementaryInvoiceAnchor.mock.invocationCallOrder[0]).toBeLessThan(
        keepTx.manualRefundTask.findUnique.mock.invocationCallOrder[0]!,
      );
      expect(mocks.startXeroSyncOperation).toHaveBeenCalledWith(expect.objectContaining({ store: keepTx }));
    });

    for (const target of [null, { kind: "GAP_INVOICE" }]) {
      it(`a release losing a refusal never falls back to ${target?.kind ?? "the primary"}`, async () => {
        mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ target }));
        await expect(enqueueAdditionalCaptureReceiptOperation("pi_change", {
          store: keepTx as never, keptLateCapture: true, requireUnpaidChangeInvoice: true,
        })).resolves.toEqual({ outcome: "not-eligible", reason: "no-unpaid-change-invoice" });
        expect(mocks.startXeroSyncOperation).not.toHaveBeenCalled();
      });
    }

    it("a release's follow-up records only its canonical unpaid change invoice, read under the anchor", async () => {
      mocks.readCaptureRecorder.mockResolvedValue(receiptRecorder({ target: { kind: "CHANGE_INVOICE" } }));
      await expect(enqueueAdditionalCaptureReceiptOperation("pi_change", {
        store: keepTx as never, keptLateCapture: true, requireUnpaidChangeInvoice: true,
      })).resolves.toMatchObject({ outcome: "queued" });
      expect(mocks.lockSupplementaryInvoiceAnchor.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.readCaptureRecorder.mock.invocationCallOrder[0]!);
    });

    it("queues nothing for a capture no longer kept", async () => {
      keepTx.manualRefundTask.findUnique.mockResolvedValue({ status: "OPEN" });
      await expect(
        enqueueAdditionalCaptureReceiptOperation("pi_change", { store: keepTx as never, keptLateCapture: true }),
      ).resolves.toEqual({ outcome: "not-eligible", reason: "capture-not-kept" });
      expect(mocks.startXeroSyncOperation).not.toHaveBeenCalled();
    });

    it("MUTATION: any other caller (a replayed release) finds the keep's row, and queues none of its own", async () => {
      mocks.findFirstOperation.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
        where.correlationKey === "payment-intent:pi_change:additional-capture-receipt:v1" ? { id: "op_kept_receipt" } : null,
      );
      await expect(enqueueAdditionalCaptureReceiptOperation("pi_change")).resolves.toEqual({
        outcome: "already-queued",
        queueOperationId: "op_kept_receipt",
      });
      expect(mocks.transaction).not.toHaveBeenCalled();
      expect(mocks.startXeroSyncOperation).not.toHaveBeenCalled();
    });
  });
});

describe("queueReceiptsForUnrecordedCaptures (E)", () => {
  it("queues a receipt for every captured change the primary's recorded cash does not cover", async () => {
    mocks.findManyTransaction.mockResolvedValue([
      { stripePaymentIntentId: "pi_counted", payment: { booking: { status: "CONFIRMED" } } },
      { stripePaymentIntentId: "pi_after_snapshot", payment: { booking: { status: "CONFIRMED" } } },
    ]);
    mocks.findUniqueTransaction.mockResolvedValue({
      id: "ptx_after",
      kind: "ADDITIONAL",
      source: "STRIPE",
      status: "SUCCEEDED",
      bookingModificationId: "mod_after",
      payment: { id: "payment_1", bookingId: "booking_1", xeroInvoiceId: PRIMARY, source: "STRIPE", booking: { status: "CONFIRMED" } },
    });
    const tx = { xeroSyncOperation: { findMany: vi.fn().mockResolvedValue([]) } };
    mocks.transaction.mockImplementation(async (fn: (client: typeof tx) => unknown) => fn(tx));
    mocks.startXeroSyncOperation.mockResolvedValue({ id: "op_after" });

    await expect(
      queueReceiptsForUnrecordedCaptures("booking_1", { paymentIntentIdsRecordedAtLink: ["pi_primary", "pi_counted"] }),
    ).resolves.toEqual({ queued: ["op_after"], notKept: [] });
    expect(mocks.findUniqueTransaction).toHaveBeenCalledTimes(1);
    expect(mocks.findUniqueTransaction).toHaveBeenCalledWith(expect.objectContaining({ where: { stripePaymentIntentId: "pi_after_snapshot" } }));
  });

  it.each(["CONFIRMED", "CANCELLED"])("MUTATION: a capture the club has not kept is answered, not queued, on a live booking only (%s)", async (status) => {
    mocks.findManyTransaction.mockResolvedValue([{ stripePaymentIntentId: "pi_going_back", payment: { booking: { status } } }]);
    mocks.findUniqueTransaction.mockResolvedValue(null);
    mocks.lateCaptureRefundState.mockResolvedValue("refunded");
    const live = status !== "CANCELLED";
    await expect(queueReceiptsForUnrecordedCaptures("booking_1", { paymentIntentIdsRecordedAtLink: [] })).resolves.toEqual({
      queued: [], notKept: live ? ["pi_going_back"] : [],
    });
    // The enqueue's own read: a cancelled booking's capture is still its to answer.
    expect(mocks.findUniqueTransaction).toHaveBeenCalledTimes(live ? 0 : 1);
  });

  it("queues nothing for figures written before the covered list existed", async () => {
    await expect(queueReceiptsForUnrecordedCaptures("booking_1", {})).resolves.toEqual({ queued: [], notKept: [] });
    expect(mocks.findManyTransaction).not.toHaveBeenCalled();
  });
});
