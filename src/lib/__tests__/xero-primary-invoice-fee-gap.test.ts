import { xeroSyncErrorFields } from "@/lib/xero-sync-error-text";
import { PaymentSource } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  payment: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  memberCredit: { groupBy: vi.fn(), findFirst: vi.fn(async () => null) },
  bookingModification: { findMany: vi.fn() },
  xeroSyncOperation: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
  xeroObjectLink: { findFirst: vi.fn(), findMany: vi.fn() },
  booking: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn() },
  enqueue: vi.fn(),
  review: vi.fn(),
  closeTasks: vi.fn(async () => ({ resolvedTaskId: null as string | null })),
  lockAnchors: vi.fn(),
  manualRefundTask: { findMany: vi.fn() },
  paymentTransaction: { findMany: vi.fn(async () => []) },
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/prisma", () => {
  const client = {
    $executeRaw: vi.fn(async () => 0), // `lock(1)`, taken for a named invoice
    payment: mocks.payment,
    memberCredit: mocks.memberCredit,
    bookingModification: mocks.bookingModification,
    xeroSyncOperation: mocks.xeroSyncOperation,
    xeroObjectLink: mocks.xeroObjectLink,
    booking: mocks.booking,
    manualRefundTask: mocks.manualRefundTask,
    paymentTransaction: mocks.paymentTransaction,
  };
  // One interactive transaction: the same delegates, so a test sees what it wrote.
  return { prisma: { ...client, $transaction: vi.fn(async (run: (tx: typeof client) => unknown) => run(client)) } };
});
vi.mock("@/lib/xero-supplementary-invoice-enqueue", () => ({ enqueueXeroSupplementaryInvoiceOperation: mocks.enqueue, lockSupplementaryInvoiceAnchors: mocks.lockAnchors }));
// #3953: one recorder per capture. The booking's captured cash is the payment
// fixture's, on one intent; no receipt row claims any unless a case says so.
// #4494: none of it is the credit-release sweep's unless a case sets `sweptCents`.
const recorderMocks = vi.hoisted(() => ({ claimed: new Set<string>(), supplementaryRecorded: new Set<string>(), queueReceipts: vi.fn(async () => ({ queued: [] as string[], notKept: [] as string[] })), sweptCents: 0 }));
vi.mock("@/lib/additional-capture-recorder", async () => {
  const actual = (await vi.importActual("@/lib/additional-capture-recorder")) as typeof import("@/lib/additional-capture-recorder");
  return {
    attributeGapCash: actual.attributeGapCash,
    readReceiptClaimedIntents: async () => recorderMocks.claimed,
    readSupplementaryRecordedIntents: async () => recorderMocks.supplementaryRecorded,
    readCapturedStripeCash: async () => {
      const payment = (await mocks.payment.findUnique()) as { amountCents?: number; refundedAmountCents?: number } | null;
      const net = Math.max(0, (payment?.amountCents ?? 0) - (payment?.refundedAmountCents ?? 0));
      return net > 0 ? [{ paymentIntentId: "pi_booking", netCents: net, sweptCents: recorderMocks.sweptCents, bookingModificationId: null }] : [];
    },
  };
});
vi.mock("@/lib/additional-capture-receipt-enqueue", () => ({ queueReceiptsForUnrecordedCaptures: recorderMocks.queueReceipts }));
vi.mock("@/lib/logger", () => ({ default: mocks.logger }));
vi.mock("@/lib/xero-primary-invoice-review-task", async (original) => ({ ...((await original()) as typeof import("@/lib/xero-primary-invoice-review-task")), closeShortfallTasksForInvoice: mocks.closeTasks, raisePrimaryInvoiceReviewTask: mocks.review }));
vi.mock("@/lib/club-format-settings", async () => {
  const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
  return { getClubFormat: vi.fn(async () => CLUB_FORMAT_TEST) };
});

import { primaryInvoiceGapPayload } from "@/lib/additional-capture-receipt-payload";
import { CHANGE_FEE_LINE_DESCRIPTION } from "@/lib/xero-modification-line-items";
import { XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE } from "@/lib/xero-operation-outbox-payload";
import {
  billedChangeFeeCents,
  cardSettleAllocatesAppliedCredit,
  cardSettleAppliedCreditCents,
  existingPrimaryInvoiceStripePayment,
  persistPrimaryInvoiceLink,
  primaryInvoiceBilledFee,
  primaryInvoiceStripeCashCents,
  primaryInvoiceStripePaymentReference,
  primaryInvoiceWorthGap,
  queuePrimaryInvoiceWorthGap,
  recheckPrimaryInvoiceWorthGap,
  unrecordedPrimaryInvoiceCash,
  type PrimaryInvoiceBilledFee,
} from "@/lib/xero-primary-invoice-fee-gap";

/** ALP-1257: a task that another invoice stands behind is raised in the transaction holding the changes' keys. */
const UNDER_KEYS = expect.objectContaining({ tx: expect.anything() });

const guestLine = { description: "Jordan - (ADULT, Member) - 2 nights", quantity: 1, unitAmount: 200 };
const feeLine = (dollars: number) => ({ description: CHANGE_FEE_LINE_DESCRIPTION, quantity: 1, unitAmount: dollars });

const unpaid = {
  changeFeeCents: 6_500,
  source: PaymentSource.STRIPE as PaymentSource,
  status: "PENDING",
  amountCents: 0,
  refundedAmountCents: 0,
  creditAppliedCents: 0,
};

/** The figures the link's save stores: what was billed, the fee recorded then, and the cash on the invoice. */
const atLink = (billed: PrimaryInvoiceBilledFee, recordedChangeFeeCentsAtLink = 6_500, primaryInvoiceCashCents = 0) => ({
  ...billed,
  recordedChangeFeeCentsAtLink,
  primaryInvoiceCashCents,
});

/** A gap invoice's row on `anchorIds[0]`, billing `cents` for them all: refused by Xero and still open to a Retry, unless `over` says otherwise. */
const gapRow = (anchorIds: string[], cents: number, over: Record<string, unknown> = {}, payload: Record<string, unknown> = {}) => ({
  id: "op_earlier",
  direction: "OUTBOUND",
  entityType: "INVOICE",
  operationType: "CREATE",
  queueType: XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE,
  localModel: "BookingModification",
  localId: anchorIds[0],
  status: "FAILED",
  replayable: true,
  manuallyResolvedAt: null,
  correlationKey: `gap:${anchorIds[0]}:${cents}`,
  xeroObjectId: null,
  startedAt: null,
  completedAt: null,
  createdAt: new Date("2026-06-30T00:00:00.000Z"),
  lastErrorCode: null,
  responsePayload: null,
  requestPayload: {
    queueType: XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE,
    bookingId: "booking_1",
    bookingModificationId: anchorIds[0],
    priceDiffCents: cents,
    changeFeeCents: 0,
    recordPayment: false,
    ...primaryInvoiceGapPayload({ coveredCaptures: [], billedChangeIds: anchorIds }),
    ...payload,
  },
  ...over,
});

/**
 * #3955 review X4: a primary invoice built before a fee was recorded (an edit
 * committed mid-create, or a lost response replayed under the same key) bills
 * less fee than the payment records; the remainder goes on a supplementary
 * invoice anchored on a finished-stay correction that routed its fee to the
 * primary invoice, never dropped, never billed twice, never on another edit's
 * queued invoice — and a retry re-runs the check.
 */
describe("the primary invoice's change-fee gap (#3955 X4)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.payment.findUnique.mockResolvedValue(unpaid);
    // Two corrections that routed a fee to the primary invoice (#3955).
    mocks.bookingModification.findMany.mockResolvedValue([
      { id: "mod_late", priceDiffCents: 0, changeFeeCents: 4_000, newData: {} },
      { id: "mod_early", priceDiffCents: 0, changeFeeCents: 2_500, newData: {} },
    ]);
    mocks.manualRefundTask.findMany.mockResolvedValue([]);
    mocks.xeroSyncOperation.findFirst.mockResolvedValue(null);
    mocks.xeroSyncOperation.findMany.mockReset().mockResolvedValue([]);
    mocks.xeroObjectLink.findMany.mockReset().mockResolvedValue([]);
    mocks.enqueue.mockResolvedValue({ queueOperationId: "op_gap", outcome: "covers-total" });
    mocks.review.mockResolvedValue({ operationId: "op_review", alreadyRaised: false });
    mocks.closeTasks.mockReset().mockResolvedValue({ resolvedTaskId: null });
    mocks.booking.findUniqueOrThrow.mockResolvedValue({ finalPriceCents: 20_000 });
  });

  it("reads only the change-fee lines, as Xero adds them", () => {
    expect(billedChangeFeeCents([guestLine, feeLine(12.5), feeLine(7.5)])).toBe(2_000);
    expect(billedChangeFeeCents([guestLine])).toBe(0);
    expect(primaryInvoiceBilledFee("inv_1", [guestLine, feeLine(25)])).toEqual({
      xeroInvoiceId: "inv_1",
      billedChangeFeeCents: 2_500,
      billedTotalCents: 22_500,
    });
  });

  it("does nothing when the invoice bills the fee recorded at its link", async () => {
    await expect(
      queuePrimaryInvoiceWorthGap({
        bookingId: "booking_1",
        atLink: atLink(primaryInvoiceBilledFee("inv_1", [guestLine, feeLine(25)]), 2_500),
      }),
    ).resolves.toMatchObject({ gapCents: 0, queueOperationId: null });
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("bills the gap UNPAID on the latest correction that routed its fee to the primary invoice", async () => {
    await expect(
      queuePrimaryInvoiceWorthGap({
        bookingId: "booking_1",
        // The invoice Xero returned was built before the 40.00 fee was recorded.
        atLink: atLink(primaryInvoiceBilledFee("inv_1", [guestLine, feeLine(25)])),
        createdByMemberId: "officer_1",
      }),
    ).resolves.toEqual({
      gapCents: 4_000,
      queueOperationId: "op_gap",
      alreadyQueued: false,
      cashTakenCents: 0,
      reviewOperationId: null,
    });
    // #3980: an ordinary edit's marker, or #3955's correction routing its fee.
    expect(mocks.bookingModification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          bookingId: "booking_1",
          OR: [
            { newData: { path: ["primaryInvoiceSettlement", "settledAgainstPrimaryInvoice"], equals: true } },
            { changeFeeCents: { gt: 0 }, newData: { path: ["finishedStayCorrection", "feeOnPrimaryInvoice"], equals: true } },
          ],
        },
        orderBy: { createdAt: "desc" },
        select: { id: true, priceDiffCents: true, changeFeeCents: true, newData: true, createdAt: true },
      }),
    );
    // Round 3, finding 1: never the enqueue's paid-by-Stripe default.
    expect(mocks.enqueue).toHaveBeenCalledWith(
      { bookingId: "booking_1", priceDiffCents: 0, changeFeeCents: 4_000, bookingModificationId: "mod_late" },
      { createdByMemberId: "officer_1", recordPayment: false, primaryInvoiceGap: expect.objectContaining({ coveredCaptures: [] }) },
    );
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it("records a payment only when a captured Stripe payment nets the fee beyond the primary invoice", async () => {
    // The primary invoice (total 22,500) recorded 22,500 of cash.
    const fees = atLink(primaryInvoiceBilledFee("inv_1", [guestLine, feeLine(25)]), 6_500, 22_500);
    // Captured exactly the primary's cash: nothing left over for the gap.
    mocks.payment.findUnique.mockResolvedValue({ ...unpaid, status: "SUCCEEDED", amountCents: 22_500 });
    await expect(queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: fees })).resolves.toMatchObject({
      cashTakenCents: 0,
    });
    expect(mocks.enqueue).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ recordPayment: false }));

    // Captured the primary's cash plus the 40.00 gap: the gap invoice takes it.
    mocks.payment.findUnique.mockResolvedValue({ ...unpaid, status: "SUCCEEDED", amountCents: 26_500 });
    await expect(queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: fees })).resolves.toMatchObject({
      cashTakenCents: 4_000,
    });
    expect(mocks.enqueue).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ recordPayment: true }));

    // The same cash by internet banking is never recorded as a Stripe payment.
    mocks.payment.findUnique.mockResolvedValue({
      ...unpaid,
      source: "INTERNET_BANKING",
      status: "SUCCEEDED",
      amountCents: 26_500,
    });
    await queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: fees });
    expect(mocks.enqueue).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ recordPayment: false }));
  });

  it("#3953: queues the receipts of captures the primary's cash does not cover BEFORE it measures the gap", async () => {
    const fees = atLink(primaryInvoiceBilledFee("inv_1", [guestLine, feeLine(25)]));
    await queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: fees });
    expect(recorderMocks.queueReceipts).toHaveBeenCalledWith("booking_1", fees);
    expect(recorderMocks.queueReceipts.mock.invocationCallOrder[0]).toBeLessThan(mocks.enqueue.mock.invocationCallOrder[0]);
  });

  it("#3953 MUTATION: names the captures its own payment takes, and never pays itself from a capture a receipt row claimed", async () => {
    const fees = atLink(primaryInvoiceBilledFee("inv_1", [guestLine, feeLine(25)]), 6_500, 22_500);
    mocks.payment.findUnique.mockResolvedValue({ ...unpaid, status: "SUCCEEDED", amountCents: 26_500 });
    await queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: fees });
    expect(mocks.enqueue).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ recordPayment: true, primaryInvoiceGap: expect.objectContaining({ coveredCaptures: [{ paymentIntentId: "pi_booking", cents: 4_000 }] }) }),
    );

    // The same cash, claimed by that capture's receipt - or (round 3, F3)
    // recorded by a supplementary invoice: the gap is raised unpaid and names nothing.
    for (const claimer of ["claimed", "supplementaryRecorded"] as const) {
      recorderMocks[claimer] = new Set(["pi_booking"]);
      try {
        await expect(queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: fees })).resolves.toMatchObject({ cashTakenCents: 0 });
        expect(mocks.enqueue).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ recordPayment: false, primaryInvoiceGap: expect.objectContaining({ coveredCaptures: [] }) }),
        );
      } finally {
        recorderMocks[claimer] = new Set();
      }
    }
  });

  // Both hold the gap's 40.00 on the capture's own row, so only the booking's payment says it is not this invoice's to take.
  it("MUTATION ALP-1257: a payment not yet captured never pays the gap, whatever its capture rows hold", async () => {
    mocks.payment.findUnique.mockResolvedValue({ ...unpaid, status: "PENDING", amountCents: 4_000 });
    await expect(
      queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: atLink(primaryInvoiceBilledFee("inv_1", [guestLine, feeLine(25)])) }),
    ).resolves.toMatchObject({ gapCents: 4_000, cashTakenCents: 0 });
    expect(mocks.enqueue).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ recordPayment: false }));
  });

  it("MUTATION ALP-1257: a gap invoice raised unpaid names no capture, so that capture's own receipt still records it", async () => {
    mocks.payment.findUnique.mockResolvedValue({ ...unpaid, source: PaymentSource.INTERNET_BANKING, status: "SUCCEEDED", amountCents: 4_000 });
    await queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: atLink(primaryInvoiceBilledFee("inv_1", [guestLine, feeLine(25)])) });
    expect(mocks.enqueue).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ recordPayment: false, primaryInvoiceGap: expect.objectContaining({ coveredCaptures: [] }) }),
    );
  });

  it("#4494 MUTATION: never pays itself from the credit-release sweep's share of a capture - then it is raised unpaid, naming nothing", async () => {
    const fees = { ...atLink(primaryInvoiceBilledFee("inv_1", [guestLine, feeLine(25)]), 6_500, 22_500), paymentIntentIdsRecordedAtLink: [] };
    mocks.payment.findUnique.mockResolvedValue({ ...unpaid, status: "SUCCEEDED", amountCents: 26_500 });
    recorderMocks.sweptCents = 26_500;
    try {
      await expect(queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: fees })).resolves.toMatchObject({ cashTakenCents: 0 });
      expect(mocks.enqueue).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ recordPayment: false, primaryInvoiceGap: expect.objectContaining({ coveredCaptures: [] }) }),
      );
      // Only the swept part is excluded: 40.00 of the rest still pays the gap.
      recorderMocks.sweptCents = 22_500;
      await queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: fees });
      expect(mocks.enqueue).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ recordPayment: true, primaryInvoiceGap: expect.objectContaining({ coveredCaptures: [{ paymentIntentId: "pi_booking", cents: 4_000 }] }) }),
      );
    } finally {
      recorderMocks.sweptCents = 0;
    }
  });

  it("#3953 round 3 (F4): reads what the primary recorded from its link's stored list, never re-walking its cash", async () => {
    // The primary's cash figure says 225.00, but its stored list says it covered
    // nothing of this capture: all 265.00 is spare, and the gap's 40.00 is taken.
    const fees = { ...atLink(primaryInvoiceBilledFee("inv_1", [guestLine, feeLine(25)]), 6_500, 22_500), paymentIntentIdsRecordedAtLink: [] };
    mocks.payment.findUnique.mockResolvedValue({ ...unpaid, status: "SUCCEEDED", amountCents: 26_500 });
    await queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: fees });
    expect(mocks.enqueue).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ recordPayment: true, primaryInvoiceGap: expect.objectContaining({ coveredCaptures: [{ paymentIntentId: "pi_booking", cents: 4_000 }] }) }),
    );
    // Covered wholly by the stored list: nothing spare, so the gap is raised unpaid.
    await queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: { ...fees, paymentIntentIdsRecordedAtLink: ["pi_booking"] } });
    expect(mocks.enqueue).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ recordPayment: false }));
  });

  it("MUTATION round 4, finding 3: applied credit settles the primary first, so the card's cash pays the gap", async () => {
    // Price 100.00, a 5.00 fee recorded after the invoice was built, 20.00 of
    // credit applied, 85.00 on the card. The primary bills 100.00: it takes
    // 80.00 of cash and the 20.00 credit; the 5.00 left is the gap's.
    expect(primaryInvoiceStripeCashCents({ netCapturedCents: 8_500, amountDueCents: 10_000, appliedCreditCents: 2_000 })).toBe(
      8_000,
    );
    mocks.payment.findUnique.mockResolvedValue({ ...unpaid, status: "SUCCEEDED", amountCents: 8_500, creditAppliedCents: 2_000 });
    await queuePrimaryInvoiceWorthGap({
      bookingId: "booking_1",
      atLink: atLink(primaryInvoiceBilledFee("inv_1", [{ description: "Guest", quantity: 1, unitAmount: 100 }]), 500, 8_000),
    });
    expect(mocks.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ changeFeeCents: 500 }),
      expect.objectContaining({ recordPayment: true }),
    );
  });

  it("MUTATION round 5, finding 4: the gap reads the cash the primary recorded at its link, never a recomputation from the mirror", async () => {
    // The primary recorded 80.00 (20.00 of credit allowed for). Since then a
    // give-back took the mirror to 0. Recomputed from the billed total and
    // that mirror, the primary would have "taken" all 85.00 and the 5.00 gap
    // would be raised unpaid while the card holds the money.
    mocks.payment.findUnique.mockResolvedValue({ ...unpaid, status: "SUCCEEDED", amountCents: 8_500, creditAppliedCents: 0 });
    await expect(
      queuePrimaryInvoiceWorthGap({
        bookingId: "booking_1",
        atLink: atLink(primaryInvoiceBilledFee("inv_1", [{ description: "Guest", quantity: 1, unitAmount: 100 }]), 500, 8_000),
      }),
    ).resolves.toMatchObject({ gapCents: 500, cashTakenCents: 500 });
    expect(mocks.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ changeFeeCents: 500 }),
      expect.objectContaining({ recordPayment: true }),
    );
    expect(mocks.payment.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.not.objectContaining({ creditAppliedCents: true }) }),
    );
  });

  it("the primary's cash cap: the credit always fits, never below zero, and Xero's missing amount caps at the capture", () => {
    expect(primaryInvoiceStripeCashCents({ netCapturedCents: 8_000, amountDueCents: 10_000, appliedCreditCents: 2_000 })).toBe(
      8_000,
    );
    // Credit covers the whole invoice: no cash is recorded on it.
    expect(primaryInvoiceStripeCashCents({ netCapturedCents: 500, amountDueCents: 10_000, appliedCreditCents: 10_000 })).toBe(0);
    expect(primaryInvoiceStripeCashCents({ netCapturedCents: 8_500, amountDueCents: null, appliedCreditCents: 2_000 })).toBe(
      8_500,
    );
    // Only a card capture with a credit-reduced mirror allocates credit there.
    const card = { ...unpaid, status: "SUCCEEDED", amountCents: 8_000, creditAppliedCents: 2_000 };
    expect(cardSettleAllocatesAppliedCredit(card)).toBe(true);
    expect(cardSettleAllocatesAppliedCredit({ ...card, source: PaymentSource.INTERNET_BANKING })).toBe(false);
    expect(cardSettleAllocatesAppliedCredit({ ...card, status: "PENDING" })).toBe(false);
    expect(cardSettleAllocatesAppliedCredit({ ...card, refundedAmountCents: 8_000 })).toBe(false);
    expect(cardSettleAllocatesAppliedCredit({ ...card, creditAppliedCents: 0 })).toBe(false);
    // A $0 credit-only card settle allocates too: its credit is all that pays it (#3836).
    expect(cardSettleAllocatesAppliedCredit({ ...card, amountCents: 0 })).toBe(true);
    expect(cardSettleAllocatesAppliedCredit({ ...card, amountCents: 0, source: PaymentSource.INTERNET_BANKING })).toBe(false);
  });

  it("MUTATION round 5, finding 2: the credit the cap allows for is the allocation engine's ledger figure, behind the settle's gate", async () => {
    const card = { ...unpaid, status: "SUCCEEDED", amountCents: 8_500, creditAppliedCents: 2_000 };
    mocks.booking.findUnique.mockResolvedValue({ status: "PAID", payment: null });
    // The mirror says 20.00; the ledger still has 30.00 to allocate.
    mocks.memberCredit.groupBy.mockResolvedValue([{ appliedToBookingId: "booking_1", _sum: { amountCents: -3_000 } }]);
    await expect(cardSettleAppliedCreditCents("booking_1", card)).resolves.toBe(3_000);
    expect(mocks.memberCredit.groupBy).toHaveBeenCalledWith({
      by: ["appliedToBookingId"],
      // #5204: a row stamped as covered by an overpayment is allocated too.
      where: { appliedToBookingId: { in: ["booking_1"] }, type: "BOOKING_APPLIED", xeroCreditNoteId: null, xeroCashCreditId: null },
      _sum: { amountCents: true },
    });

    // Where the settle does not allocate, there is nothing to allow for.
    mocks.memberCredit.groupBy.mockClear();
    await expect(cardSettleAppliedCreditCents("booking_1", { ...card, source: PaymentSource.INTERNET_BANKING })).resolves.toBe(0);
    expect(mocks.memberCredit.groupBy).not.toHaveBeenCalled();
  });

  it.each([
    { status: "CANCELLED", captured: false, cents: 0 },
    { status: "CANCELLED", captured: true, cents: 3_000 },
    { status: "PAID", captured: false, cents: 3_000 },
  ])("MUTATION ALP-1294: credit a cancel settled is never counted as about to pay the invoice: $status, captured $captured, is $cents", async ({ status, captured, cents }) => {
    mocks.memberCredit.groupBy.mockResolvedValue([{ appliedToBookingId: "booking_1", _sum: { amountCents: -3_000 } }]);
    const payment = { id: "pay_1", bookingId: "booking_1", source: PaymentSource.STRIPE, status: "SUCCEEDED", amountCents: 0, refundedAmountCents: 0, creditAppliedCents: 3_000 };
    const db = {
      memberCredit: { groupBy: mocks.memberCredit.groupBy, findFirst: vi.fn(async () => null) },
      booking: { findUnique: vi.fn(async () => ({ status, payment: { ...payment, transactions: captured ? [{ status: "SUCCEEDED" }] : [], booking: { organiserSettled: false, parentBookingId: null } } })) },
    } as unknown as NonNullable<Parameters<typeof cardSettleAppliedCreditCents>[2]>;
    await expect(cardSettleAppliedCreditCents("booking_1", payment, db)).resolves.toBe(cents);
  });

  it("MUTATION ALP-1294: a link's save that loses every wait for lock(1) says so in plain words, and any other failure stands as it is", async () => {
    const save = () =>
      persistPrimaryInvoiceLink({
        operationId: "op_retry", paymentId: "pay_1", xeroInvoiceNumber: "INV-1", billed: primaryInvoiceBilledFee("inv_1", [guestLine]),
        built: { worthCents: 20_000, lineTotalCents: 20_000 }, primaryInvoiceCashCents: 0, primaryInvoiceAttemptedCashCents: 0,
      });
    const lost = Object.assign(new Error("Transaction API error"), { code: "P2028" });
    mocks.payment.updateMany.mockRejectedValue(lost);
    const error = await save().catch((thrown: unknown) => thrown);
    expect(mocks.payment.updateMany).toHaveBeenCalledTimes(3);
    expect(error).toMatchObject({ name: "BookingInvoiceNotLinkedError", cause: lost });
    expect(xeroSyncErrorFields(error)).toEqual({ lastErrorCode: null, lastErrorMessage: expect.stringMatching(/^Invoice INV-1 .*is in Xero for this booking, but the database was busy.*Press Retry in background/) });
    mocks.payment.updateMany.mockReset().mockRejectedValueOnce(new Error("no such row"));
    await expect(save()).rejects.toThrow("no such row");
  });

  it("round 5, finding 3: only a partial cap whose remainder no gap invoice takes is reported", () => {
    expect(unrecordedPrimaryInvoiceCash({ netCapturedCents: 8_500, primaryInvoiceCashCents: 8_000, gapInvoiceCashCents: 0 })).toEqual({
      netCapturedCents: 8_500,
      invoicePaymentCents: 8_000,
      gapInvoiceCashCents: 0,
      unrecordedCashCents: 500,
    });
    expect(unrecordedPrimaryInvoiceCash({ netCapturedCents: 8_500, primaryInvoiceCashCents: 8_000, gapInvoiceCashCents: 500 })).toBeNull();
    expect(unrecordedPrimaryInvoiceCash({ netCapturedCents: 8_500, primaryInvoiceCashCents: 8_500, gapInvoiceCashCents: 0 })).toBeNull();
    // A cap at zero is the create's own loud skip, not this report.
    expect(unrecordedPrimaryInvoiceCash({ netCapturedCents: 500, primaryInvoiceCashCents: 0, gapInvoiceCashCents: 0 })).toBeNull();
  });

  it("round 5, finding 4: finds the earlier run's Stripe payment on the invoice by its reference", () => {
    const reference = primaryInvoiceStripePaymentReference("pi_1");
    expect(reference).toBe("Stripe pi_1");
    expect(primaryInvoiceStripePaymentReference(null)).toBe("Stripe payment");
    const invoice = {
      payments: [
        { paymentID: "xpay_other", amount: 5, reference: "Stripe pi_other" },
        { paymentID: "xpay_deleted", amount: 80, reference, status: "DELETED" as never },
        { paymentID: "xpay_run1", amount: 80, reference },
      ],
    };
    expect(existingPrimaryInvoiceStripePayment(invoice, reference)?.paymentID).toBe("xpay_run1");
    expect(existingPrimaryInvoiceStripePayment({ payments: [] }, reference)).toBeNull();
    expect(existingPrimaryInvoiceStripePayment({}, reference)).toBeNull();
  });

  it("never queues the gap twice, and never raises an anchor's queued invoice", async () => {
    const run = () =>
      queuePrimaryInvoiceWorthGap({
        bookingId: "booking_1",
        atLink: atLink(primaryInvoiceBilledFee("inv_1", [guestLine, feeLine(25)])),
      });
    mocks.xeroSyncOperation.findMany.mockResolvedValue([gapRow(["mod_late", "mod_early"], 4_000, { status: "PENDING" })]);
    await expect(run()).resolves.toEqual({
      gapCents: 4_000,
      queueOperationId: "op_earlier",
      alreadyQueued: true,
      cashTakenCents: 0,
      reviewOperationId: null,
    });

    // Round 5, finding 3: what the earlier run's queued invoice takes of the cash.
    mocks.xeroSyncOperation.findMany.mockResolvedValue([gapRow(["mod_late"], 4_000, { status: "PENDING" }, { recordPayment: true })]);
    await expect(run()).resolves.toMatchObject({ alreadyQueued: true, cashTakenCents: 4_000 });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.review).not.toHaveBeenCalled();
  });

  it("#3980: a gap no edit explains is the treasurer's task; an enqueue that queued nothing fresh is loud", async () => {
    mocks.bookingModification.findMany.mockResolvedValueOnce([]);
    await expect(
      queuePrimaryInvoiceWorthGap({
        bookingId: "booking_1",
        atLink: atLink(primaryInvoiceBilledFee("inv_1", [guestLine])),
      }),
    ).resolves.toMatchObject({ gapCents: 6_500, queueOperationId: null, reviewOperationId: "op_review" });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.logger.error).toHaveBeenCalledTimes(1);
    expect(mocks.review).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "UNDERBILLED", bookingId: "booking_1", xeroInvoiceId: "inv_1", gapCents: 6_500 }),
    );

    for (const outcome of ["none", "short-sent", "short-in-flight", "officer-marked"]) {
      mocks.logger.error.mockClear();
      mocks.enqueue.mockResolvedValueOnce({ queueOperationId: null, outcome });
      await queuePrimaryInvoiceWorthGap({
        bookingId: "booking_1",
        atLink: atLink(primaryInvoiceBilledFee("inv_1", [guestLine])),
      });
      expect(mocks.logger.error, outcome).toHaveBeenCalledTimes(1);
    }
  });

  it("#3980: an invoice billing more fee than was recorded at its link is the treasurer's task, never a credit note", async () => {
    await queuePrimaryInvoiceWorthGap({
      bookingId: "booking_1",
      atLink: atLink(primaryInvoiceBilledFee("inv_1", [feeLine(30)]), 2_500),
    });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.logger.error).toHaveBeenCalled();
    expect(mocks.review).toHaveBeenCalledWith(expect.objectContaining({ kind: "OVERBILLED", gapCents: -500 }));
  });

  /** The create operation's payload, as the database would hold it. */
  const storedOperation = () => {
    const store: { payload: unknown } = { payload: { invoices: [] } };
    mocks.xeroSyncOperation.findUnique.mockImplementation(async () => ({ requestPayload: store.payload }));
    mocks.xeroSyncOperation.update.mockImplementation(async ({ data }: { data: { requestPayload: unknown } }) => {
      store.payload = data.requestPayload;
      return {};
    });
    mocks.xeroSyncOperation.findFirst.mockImplementation(async (args: { where: { queueType?: string } }) =>
      args.where.queueType ? null : { requestPayload: store.payload },
    );
    return store;
  };

  it("MUTATION (ALP-1198): the link's save records a booking already cancelled, and says nothing of one that is not", async () => {
    const save = async (status: string) => {
      const store = storedOperation();
      mocks.payment.updateMany.mockResolvedValue({ count: 1 });
      mocks.payment.findUniqueOrThrow.mockResolvedValue({ changeFeeCents: 0, bookingId: "booking_1" });
      mocks.booking.findUniqueOrThrow.mockResolvedValue({ finalPriceCents: 20_000, status });
      await persistPrimaryInvoiceLink({
        operationId: "op_create", paymentId: "pay_1", xeroInvoiceNumber: "INV-1", billed: primaryInvoiceBilledFee("inv_1", [guestLine]),
        built: { worthCents: 20_000, lineTotalCents: 20_000 }, primaryInvoiceCashCents: 0, primaryInvoiceAttemptedCashCents: 0,
      });
      return (store.payload as { primaryInvoiceBilledFee: Record<string, unknown> }).primaryInvoiceBilledFee;
    };
    expect(await save("CANCELLED")).toMatchObject({ bookingCancelledAtLink: true });
    expect(await save("CONFIRMED")).not.toHaveProperty("bookingCancelledAtLink");
  });

  it("round 4, finding 1: the link's save reads the fee back from its own row update and stores it in the same transaction", async () => {
    const store = storedOperation();
    mocks.payment.updateMany.mockResolvedValue({ count: 1 });
    mocks.payment.findUniqueOrThrow.mockResolvedValue({ changeFeeCents: 6_500, bookingId: "booking_1" });
    const billed = primaryInvoiceBilledFee("inv_1", [guestLine, feeLine(25)]);
    // #3980: the worth read after the link's own update - price 200.00 and the 65.00 fee.
    const worth = { atBuildCents: 22_500, builtTotalCents: 22_500, atLinkCents: 26_500 };

    await expect(
      persistPrimaryInvoiceLink({
        operationId: "op_create",
        paymentId: "pay_1",
        xeroInvoiceNumber: "INV-1",
        billed,
        built: { worthCents: 22_500, lineTotalCents: 22_500 },
        primaryInvoiceCashCents: 8_000,
        primaryInvoiceAttemptedCashCents: 8_000,
      }),
    ).resolves.toEqual({
      ...billed,
      recordedChangeFeeCentsAtLink: 6_500,
      primaryInvoiceCashCents: 8_000,
      primaryInvoiceAttemptedCashCents: 8_000,
      worth,
    });

    const { prisma } = await import("@/lib/prisma");
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // #3980 review C3: the link's write is guarded on it being unset.
    expect(mocks.payment.updateMany).toHaveBeenCalledWith({
      where: { id: "pay_1", xeroInvoiceId: null },
      data: { xeroInvoiceId: "inv_1", xeroInvoiceNumber: "INV-1" },
    });
    expect(mocks.payment.update).not.toHaveBeenCalled();
    // After the row's write, in the same transaction.
    expect(mocks.booking.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: "booking_1" },
      select: { finalPriceCents: true, status: true },
    });
    expect(mocks.payment.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.booking.findUniqueOrThrow.mock.invocationCallOrder[0],
    );
    expect(store.payload).toMatchObject({
      invoices: [],
      primaryInvoiceBilledFee: {
        ...billed,
        recordedChangeFeeCentsAtLink: 6_500,
        primaryInvoiceCashCents: 8_000,
        primaryInvoiceAttemptedCashCents: 8_000,
        worth,
      },
    });
  });

  it("MUTATION #3980 review C3: a second save of the same invoice measures nothing; another invoice is overwritten and measured", async () => {
    const store = storedOperation();
    const save = () =>
      persistPrimaryInvoiceLink({
        operationId: "op_retry",
        paymentId: "pay_1",
        xeroInvoiceNumber: "INV-1",
        billed: primaryInvoiceBilledFee("inv_1", [guestLine]),
        built: { worthCents: 20_000, lineTotalCents: 20_000 },
        primaryInvoiceCashCents: 0,
        primaryInvoiceAttemptedCashCents: 0,
      });
    // Already linked to this invoice: found under the guard, nothing re-read or stored.
    mocks.payment.updateMany.mockResolvedValue({ count: 0 });
    mocks.payment.findUniqueOrThrow.mockResolvedValueOnce({ xeroInvoiceId: "inv_1" });
    await expect(save()).resolves.toBeNull();
    expect(mocks.payment.update).not.toHaveBeenCalled();
    expect(mocks.booking.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(mocks.xeroSyncOperation.update).not.toHaveBeenCalled();
    expect(store.payload).toEqual({ invoices: [] });

    // Linked to a different invoice: overwritten and measured, as it always was.
    mocks.payment.findUniqueOrThrow
      .mockResolvedValueOnce({ xeroInvoiceId: "inv_other" })
      .mockResolvedValueOnce({ changeFeeCents: 0, bookingId: "booking_1" });
    await expect(save()).resolves.toMatchObject({ xeroInvoiceId: "inv_1" });
    expect(mocks.payment.update).toHaveBeenCalledWith({
      where: { id: "pay_1" },
      data: { xeroInvoiceId: "inv_1", xeroInvoiceNumber: "INV-1" },
    });
    expect(mocks.xeroSyncOperation.update).toHaveBeenCalledTimes(1);
  });

  it("MUTATION ALP-1198: a named invoice's tasks for finance are raised with its link, and where another run had linked it already", async () => {
    storedOperation();
    const raiseTasks = vi.fn(async () => undefined);
    const save = () =>
      persistPrimaryInvoiceLink({
        operationId: "op_retry", paymentId: "pay_1", xeroInvoiceNumber: "INV-1", billed: primaryInvoiceBilledFee("inv_1", [guestLine]),
        built: { worthCents: 20_000, lineTotalCents: 20_000 }, primaryInvoiceCashCents: 0, primaryInvoiceAttemptedCashCents: 0,
        savedWithLink: { stored: {}, foundCancelled: false, raiseTasks },
      });
    const atLink = await save();
    expect(raiseTasks.mock.calls).toEqual([[expect.anything(), atLink]]);
    mocks.payment.updateMany.mockResolvedValue({ count: 0 });
    mocks.payment.findUniqueOrThrow.mockResolvedValueOnce({ xeroInvoiceId: "inv_1" });
    await expect(save()).resolves.toBeNull();
    expect(raiseTasks.mock.calls.at(-1)).toEqual([expect.anything(), null]);
    // A task that cannot be written undoes the link.
    mocks.payment.findUniqueOrThrow.mockResolvedValueOnce({ xeroInvoiceId: "inv_1" });
    raiseTasks.mockRejectedValueOnce(new Error("database gone"));
    await expect(save()).rejects.toThrow("database gone");
  });

  it("MUTATION round 4, finding 1: a fee recorded after the link is never billed by the re-check", async () => {
    storedOperation();
    // The invoice billed the 25.00 recorded when its link was saved.
    mocks.payment.updateMany.mockResolvedValue({ count: 1 });
    mocks.payment.findUniqueOrThrow.mockResolvedValue({ changeFeeCents: 2_500, bookingId: "booking_1" });
    await persistPrimaryInvoiceLink({
      operationId: "op_create",
      paymentId: "pay_1",
      xeroInvoiceNumber: null,
      billed: primaryInvoiceBilledFee("inv_1", [guestLine, feeLine(25)]),
      built: { worthCents: 22_500, lineTotalCents: 22_500 },
      primaryInvoiceCashCents: 0,
      primaryInvoiceAttemptedCashCents: 0,
    });
    // A later edit records 30.00 more, billed on its own document.
    mocks.payment.findUnique.mockResolvedValue({ ...unpaid, changeFeeCents: 5_500 });

    await expect(
      recheckPrimaryInvoiceWorthGap({ bookingId: "booking_1", xeroInvoiceId: "inv_1" }),
    ).resolves.toEqual({
      gapCents: 0,
      queueOperationId: null,
      alreadyQueued: false,
      cashTakenCents: 0,
      reviewOperationId: null,
    });
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("round 3, finding 2: a check that throws after the link is saved is billed by the retry", async () => {
    storedOperation();
    // The create saves its link with what it billed and the fee recorded
    // then, and the gap check dies.
    mocks.payment.updateMany.mockResolvedValue({ count: 1 });
    mocks.payment.findUniqueOrThrow.mockResolvedValue({ changeFeeCents: 6_500, bookingId: "booking_1" });
    const fees = await persistPrimaryInvoiceLink({
      operationId: "op_create",
      paymentId: "pay_1",
      xeroInvoiceNumber: null,
      billed: primaryInvoiceBilledFee("inv_1", [guestLine, feeLine(25)]),
      built: { worthCents: 22_500, lineTotalCents: 22_500 },
      primaryInvoiceCashCents: 0,
      primaryInvoiceAttemptedCashCents: 0,
    });
    if (!fees) throw new Error("expected the first save of this link");
    mocks.enqueue.mockRejectedValueOnce(new Error("connection reset"));
    await expect(queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: fees })).rejects.toThrow(
      "connection reset",
    );

    // The retry takes the create's "invoice already exists" exit, which
    // re-runs the check from the stored figures.
    await expect(
      recheckPrimaryInvoiceWorthGap({ bookingId: "booking_1", xeroInvoiceId: "inv_1" }),
    ).resolves.toEqual({
      gapCents: 4_000,
      queueOperationId: "op_gap",
      alreadyQueued: false,
      cashTakenCents: 0,
      reviewOperationId: null,
    });
    expect(mocks.enqueue).toHaveBeenLastCalledWith(
      { bookingId: "booking_1", priceDiffCents: 0, changeFeeCents: 4_000, bookingModificationId: "mod_late" },
      { createdByMemberId: undefined, recordPayment: false, primaryInvoiceGap: expect.objectContaining({ coveredCaptures: [] }) },
    );
  });

  it("round 5, finding 4: stored figures without the primary's cash are not figures the gap rule can read", async () => {
    mocks.xeroSyncOperation.findFirst.mockResolvedValue({
      requestPayload: {
        primaryInvoiceBilledFee: { xeroInvoiceId: "inv_1", billedChangeFeeCents: 2_500, billedTotalCents: 22_500, recordedChangeFeeCentsAtLink: 6_500 },
      },
    });
    mocks.payment.findUnique.mockResolvedValue({ changeFeeCents: 6_500 });
    await expect(recheckPrimaryInvoiceWorthGap({ bookingId: "booking_1", xeroInvoiceId: "inv_1" })).resolves.toMatchObject({
      gapCents: 0,
      queueOperationId: null,
    });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("not checked"));
  });

  it("round 4, finding 2: a retry of an invoice with no stored figures bills nothing, loudly when a fee is recorded", async () => {
    mocks.payment.findUnique.mockResolvedValue({ changeFeeCents: 0 });
    await expect(
      recheckPrimaryInvoiceWorthGap({ bookingId: "booking_1", xeroInvoiceId: "inv_legacy" }),
    ).resolves.toEqual({
      gapCents: 0,
      queueOperationId: null,
      alreadyQueued: false,
      cashTakenCents: 0,
      reviewOperationId: null,
    });
    expect(mocks.xeroSyncOperation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          requestPayload: { path: ["primaryInvoiceBilledFee", "xeroInvoiceId"], equals: "inv_legacy" },
        }),
      }),
    );
    expect(mocks.logger.warn).not.toHaveBeenCalled();

    mocks.payment.findUnique.mockResolvedValue({ changeFeeCents: 2_500 });
    await recheckPrimaryInvoiceWorthGap({ bookingId: "booking_1", xeroInvoiceId: "inv_legacy" });
    expect(mocks.logger.warn).toHaveBeenCalledTimes(1);
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ xeroInvoiceId: "inv_legacy", recordedChangeFeeCents: 2_500 }),
      expect.stringContaining("not checked"),
    );
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
});

/**
 * #3980 (owner decision, 21 Oct 2026: "refuse, and bill the gap"): the check
 * measures the booking's whole worth at the link, not its fee alone. An edit
 * that committed after the create read the booking and before its link was
 * saved, or a replayed create handed back the original invoice, leaves the
 * invoice billing other than the booking was worth; a shortfall is billed on a
 * supplementary invoice anchored on an edit that settled against the primary
 * invoice, and an overcharge is the treasurer's Xero Operations task.
 */
describe("the primary invoice's worth gap (#3980)", () => {
  const guest = (dollars: number) => ({ description: "Guest - 2 nights", quantity: 1, unitAmount: dollars });
  const promo = (dollars: number) => ({ description: "Promo adjustment", quantity: 1, unitAmount: dollars });
  /** What the link stores: billed lines, fee at link, and the worth figures. */
  const worthAtLink = (input: {
    billed: Array<{ description: string; quantity: number; unitAmount: number }>;
    feeAtLinkCents?: number;
    atBuildCents: number;
    builtTotalCents: number;
    atLinkCents: number;
    cashCents?: number;
  }) => ({
    ...primaryInvoiceBilledFee("inv_1", input.billed),
    recordedChangeFeeCentsAtLink: input.feeAtLinkCents ?? 0,
    primaryInvoiceCashCents: input.cashCents ?? 0,
    worth: { atBuildCents: input.atBuildCents, builtTotalCents: input.builtTotalCents, atLinkCents: input.atLinkCents },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.payment.findUnique.mockResolvedValue({ ...unpaid, changeFeeCents: 0 });
    mocks.bookingModification.findMany.mockResolvedValue([marked("mod_edit", 8_000)]);
    mocks.manualRefundTask.findMany.mockResolvedValue([]);
    mocks.xeroSyncOperation.findFirst.mockResolvedValue(null);
    mocks.xeroSyncOperation.findMany.mockReset().mockResolvedValue([]);
    mocks.xeroObjectLink.findMany.mockReset().mockResolvedValue([]);
    mocks.enqueue.mockResolvedValue({ queueOperationId: "op_gap", outcome: "covers-total" });
    mocks.review.mockResolvedValue({ operationId: "op_review", alreadyRaised: false });
    mocks.closeTasks.mockReset().mockResolvedValue({ resolvedTaskId: null });
  });

  /** A marked edit (#3980): it read no invoice link, with how it settled. */
  function marked(
    id: string,
    priceDiffCents: number,
    settlement: Record<string, number> = {},
    createdAt = new Date("2026-06-25T00:00:00.000Z"),
  ) {
    return {
      id,
      priceDiffCents,
      changeFeeCents: 0,
      createdAt,
      newData: {
        primaryInvoiceSettlement: {
          settledAgainstPrimaryInvoice: true,
          refundAmountCents: 0,
          accountCreditAmountCents: 0,
          appliedCreditGivenBackCents: 0,
          unpaidAskOffsetCents: 0,
          ...settlement,
        },
      },
    };
  }
  const increaseAtLink = () =>
    worthAtLink({ billed: [guest(300)], atBuildCents: 30_000, builtTotalCents: 30_000, atLinkCents: 38_000 });

  it("MUTATION: measures what moved - an edit after the create's read, or a replayed invoice - never how the lines price the booking", () => {
    // No race: nothing moved.
    expect(
      primaryInvoiceWorthGap(worthAtLink({ billed: [guest(300)], atBuildCents: 30_000, builtTotalCents: 30_000, atLinkCents: 30_000 })),
    ).toEqual({ gapCents: 0, feeGapCents: 0, measuredOn: "worth" });
    // A booking whose lines price it at 295.00 against a 300.00 headline, on
    // every invoice it ever has: not a race, so not a gap.
    expect(
      primaryInvoiceWorthGap(
        worthAtLink({ billed: [guest(300), promo(-5)], atBuildCents: 30_000, builtTotalCents: 29_500, atLinkCents: 30_000 }),
      ).gapCents,
    ).toBe(0);
    // The owner's example: billed 300.00, an edit made it 380.00 before the link.
    expect(
      primaryInvoiceWorthGap(worthAtLink({ billed: [guest(300)], atBuildCents: 30_000, builtTotalCents: 30_000, atLinkCents: 38_000 }))
        .gapCents,
    ).toBe(8_000);
    // A reduction: the invoice bills 50.00 too much.
    expect(
      primaryInvoiceWorthGap(worthAtLink({ billed: [guest(300)], atBuildCents: 30_000, builtTotalCents: 30_000, atLinkCents: 25_000 }))
        .gapCents,
    ).toBe(-5_000);
    // A replayed create read the edited booking, but Xero handed back the original invoice.
    expect(
      primaryInvoiceWorthGap(worthAtLink({ billed: [guest(300)], atBuildCents: 38_000, builtTotalCents: 38_000, atLinkCents: 38_000 }))
        .gapCents,
    ).toBe(8_000);
    // Promotion lines are lines like any other: a 20.00 promo on both sides is no gap.
    expect(
      primaryInvoiceWorthGap(
        worthAtLink({ billed: [guest(300), promo(-20)], atBuildCents: 28_000, builtTotalCents: 28_000, atLinkCents: 28_000 }),
      ).gapCents,
    ).toBe(0);
    // A record from before #3980 is measured on its fee alone.
    expect(primaryInvoiceWorthGap(atLink(primaryInvoiceBilledFee("inv_1", [guestLine, feeLine(25)])))).toEqual({
      gapCents: 4_000,
      feeGapCents: 4_000,
      measuredOn: "fee",
    });
  });

  it("bills a price increase that landed mid-create on a supplementary invoice anchored on the marked edit", async () => {
    await expect(
      queuePrimaryInvoiceWorthGap({
        bookingId: "booking_1",
        atLink: worthAtLink({ billed: [guest(300)], atBuildCents: 30_000, builtTotalCents: 30_000, atLinkCents: 38_000 }),
        createdByMemberId: "member_1",
      }),
    ).resolves.toEqual({
      gapCents: 8_000,
      queueOperationId: "op_gap",
      alreadyQueued: false,
      cashTakenCents: 0,
      reviewOperationId: null,
    });
    expect(mocks.enqueue).toHaveBeenCalledWith(
      { bookingId: "booking_1", priceDiffCents: 8_000, changeFeeCents: 0, bookingModificationId: "mod_edit" },
      { createdByMemberId: "member_1", recordPayment: false, primaryInvoiceGap: expect.objectContaining({ coveredCaptures: [] }) },
    );
    expect(mocks.review).not.toHaveBeenCalled();
  });

  describe("another invoice got to the anchor's key first (ALP-1125)", () => {
    const run = () => queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: increaseAtLink() });
    /** What stands on the anchor once the enqueue has waited: nothing was there at this run's own look. */
    const standing = (cents: number, over: { gap?: boolean; status?: string; recordPayment?: boolean } = {}) => {
      const row = gapRow(["mod_edit"], cents, { id: "op_standing", status: over.status ?? "RUNNING" }, { recordPayment: over.recordPayment ?? false, ...(over.gap === false ? { primaryInvoiceGap: undefined } : {}) });
      mocks.xeroSyncOperation.findMany.mockResolvedValueOnce([]).mockResolvedValue([row]);
    };

    it.each(["short-in-flight", "short-sent", "officer-marked"])("MUTATION: %s with no invoice for this gap is the treasurer's task, for the gap", async (outcome) => {
      mocks.enqueue.mockResolvedValue({ queueOperationId: "op_other", outcome });
      await expect(run()).resolves.toMatchObject({ gapCents: 8_000, queueOperationId: null, alreadyQueued: false, reviewOperationId: "op_review" });
      expect(mocks.review).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: "UNDERBILLED", bookingId: "booking_1", xeroInvoiceId: "inv_1", gapCents: 8_000, anotherInvoiceForChange: true, keptInvoiceBillsChange: false }),
        UNDER_KEYS,
      );
    });

    it("MUTATION: no change to carry the shortfall is not told of another invoice, and the task records that the app never bills it", async () => {
      mocks.bookingModification.findMany.mockResolvedValue([]);
      await expect(run()).resolves.toMatchObject({ reviewOperationId: "op_review" });
      expect(mocks.review).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "UNDERBILLED", anotherInvoiceForChange: false, figures: expect.objectContaining({ noChangeCarriesShortfall: true }) }));
    });

    it.each([
      ["another invoice is out for the change", { queueOperationId: null, outcome: "short-in-flight" }],
      ["a kept late card payment's invoice bills the change", { queueOperationId: null, outcome: "none", refusedBy: "kept-late-capture-invoice", keptBilledChangeId: "mod_late" }],
    ])("MUTATION: where %s, the task does not say that no change can carry it: the app may bill it later", async (_case, answer) => {
      mocks.enqueue.mockResolvedValue(answer);
      await expect(run()).resolves.toMatchObject({ reviewOperationId: "op_review" });
      expect(mocks.review.mock.lastCall![0].figures).not.toHaveProperty("noChangeCarriesShortfall");
    });

    it("MUTATION: this gap's own invoice, queued by another run, is the gap's: no task, and its cash is counted", async () => {
      mocks.enqueue.mockResolvedValue({ queueOperationId: "op_standing", outcome: "short-in-flight" });
      standing(8_000, { recordPayment: true });
      await expect(run()).resolves.toMatchObject({ gapCents: 8_000, queueOperationId: "op_standing", alreadyQueued: true, cashTakenCents: 8_000, reviewOperationId: null });
      expect(mocks.review).not.toHaveBeenCalled();
    });

    it.each([
      ["one cent short of the gap", 7_999, {}],
      ["not a gap invoice", 8_000, { gap: false }],
      ["withdrawn", 8_000, { status: "CANCELLED" }],
    ] as const)("MUTATION: an invoice standing there that is %s leaves the task", async (_case, cents, over) => {
      mocks.enqueue.mockResolvedValue({ queueOperationId: "op_standing", outcome: "short-in-flight" });
      standing(cents, over);
      await expect(run()).resolves.toMatchObject({ alreadyQueued: false, reviewOperationId: "op_review" });
    });
  });

  describe("an earlier invoice on the racing edit when the gap is checked again (ALP-1257)", () => {
    const run = () => queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: increaseAtLink() });
    const RESOLVED = new Date("2026-06-30T02:00:00.000Z");
    const RETRY = { id: "op_retry", queueType: null, requestPayload: { supplementaryRetry: { sourceId: "op_earlier", cents: 8_000, billedChangeIds: ["mod_edit"] } } };
    const MARKED_OTHER = { id: "op_other", correlationKey: "other", replayable: false };
    const link = { localId: "mod_edit", xeroObjectId: "inv_gap", metadata: null };

    it.each([
      ["waiting to be sent", [{ status: "PENDING" }], []],
      ["being sent", [{ status: "RUNNING" }], []],
      ["refused, and still open to a Retry", [{}], []],
      ["refused, its Retry being sent", [{}, { ...RETRY, status: "RUNNING" }], []],
      ["in Xero", [{ status: "SUCCEEDED", xeroObjectId: "inv_gap" }], [link]],
      ["in Xero, then voided there", [{ status: "SUCCEEDED", xeroObjectId: "inv_gap" }], [{ ...link, metadata: { status: "VOIDED" } }]],
      ["in Xero, with no link saved for it", [{ status: "SUCCEEDED", xeroObjectId: "inv_gap" }], []],
      ["skipped, its Retry being sent", [{ status: "SKIPPED" }, { ...RETRY, status: "RUNNING" }], []],
      ["refused, and in Xero by its Retry", [{}, { ...RETRY, status: "SUCCEEDED", xeroObjectId: "inv_gap" }], [link]],
      ["in Xero, then marked for its payment", [{ status: "PARTIAL", xeroObjectId: "inv_gap", manuallyResolvedAt: RESOLVED }], [link]],
      ["being sent, beside another invoice an officer marked", [{ status: "RUNNING" }, MARKED_OTHER], []],
      ["in Xero, beside another invoice an officer marked", [{ status: "SUCCEEDED", xeroObjectId: "inv_gap" }, MARKED_OTHER], [link]],
      ["in Xero by its Retry, beside another invoice an officer marked", [{}, { ...RETRY, status: "SUCCEEDED", xeroObjectId: "inv_gap" }, MARKED_OTHER], [link]],
    ] as const)("the gap's own invoice, %s, is already queued: nothing more is asked for", async (_case, rows, links) => {
      mocks.xeroSyncOperation.findMany.mockResolvedValue(rows.map((over) => gapRow(["mod_edit"], 8_000, over)));
      mocks.xeroObjectLink.findMany.mockResolvedValue(links);
      await expect(run()).resolves.toMatchObject({ gapCents: 8_000, queueOperationId: "op_earlier", alreadyQueued: true, reviewOperationId: null });
      expect(mocks.enqueue).not.toHaveBeenCalled();
      expect(mocks.review).not.toHaveBeenCalled();
    });

    it.each([
      ["marked non-replayable", [{ replayable: false }]],
      ["resolved by hand", [{ manuallyResolvedAt: RESOLVED }]],
      ["marked non-replayable on its Retry's row", [{}, { ...RETRY, replayable: false }]],
      ["resolved by hand on its Retry's row", [{}, { ...RETRY, manuallyResolvedAt: RESOLVED }]],
    ] as const)("MUTATION: the gap's own invoice, refused and %s, is an officer's: the treasurer is told of the $80.00", async (_case, rows) => {
      mocks.xeroSyncOperation.findMany.mockResolvedValue(rows.map((over) => gapRow(["mod_edit"], 8_000, over)));
      mocks.enqueue.mockResolvedValue({ queueOperationId: null, outcome: "officer-marked" });
      await expect(run()).resolves.toMatchObject({ gapCents: 8_000, queueOperationId: null, alreadyQueued: false, reviewOperationId: "op_review" });
      expect(mocks.review).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "UNDERBILLED", gapCents: 8_000, anotherInvoiceForChange: true }), UNDER_KEYS);
    });

    it.each([
      ["withdrawn", { status: "CANCELLED" }, {}],
      ["skipped, so never sent", { status: "SKIPPED" }, {}],
      ["finished with no invoice in Xero", { status: "SUCCEEDED" }, {}],
      ["for something else", { status: "SUCCEEDED", xeroObjectId: "inv_other" }, { primaryInvoiceGap: undefined }],
      ["one cent short of the gap", { status: "PENDING" }, { priceDiffCents: 7_999 }],
    ] as const)("MUTATION: an earlier invoice %s is not the gap's: the enqueue decides under its key", async (_case, over, payload) => {
      mocks.xeroSyncOperation.findMany.mockResolvedValue([gapRow(["mod_edit"], 8_000, over, payload)]);
      await expect(run()).resolves.toMatchObject({ gapCents: 8_000, queueOperationId: "op_gap", alreadyQueued: false, reviewOperationId: null });
      expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ priceDiffCents: 8_000, changeFeeCents: 0, bookingModificationId: "mod_edit" }), expect.anything());
    });

    it("MUTATION: the gap's own invoice was withdrawn, and another invoice went out for the same change and cents: the gap has none", async () => {
      const ordinary = gapRow(["mod_edit"], 8_000, { id: "op_ordinary", status: "SUCCEEDED", xeroObjectId: "inv_ordinary" }, { primaryInvoiceGap: undefined });
      mocks.xeroSyncOperation.findMany.mockResolvedValue([ordinary, gapRow(["mod_edit"], 8_000, { status: "CANCELLED" })]);
      await expect(run()).resolves.toMatchObject({ queueOperationId: "op_gap", alreadyQueued: false });
      expect(mocks.enqueue).toHaveBeenCalledOnce();
    });

    it("MUTATION: a person resolved the shortfall's task, so the enqueue queued nothing: that task answers, and none is raised beside it", async () => {
      mocks.enqueue.mockResolvedValue({ queueOperationId: null, outcome: "none", refusedBy: "shortfall-task", shortfallTaskId: "op_first" });
      await expect(run()).resolves.toEqual({ gapCents: 8_000, queueOperationId: null, alreadyQueued: false, cashTakenCents: 0, reviewOperationId: "op_first" });
      expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ primaryInvoiceGap: expect.objectContaining({ shortfallOfInvoiceId: "inv_1" }) }));
      expect(mocks.review).not.toHaveBeenCalled();
      expect(mocks.logger.warn).not.toHaveBeenCalled();
    });

    it("MUTATION: the gap's own invoice still going closes a task left open beside it", async () => {
      mocks.xeroSyncOperation.findMany.mockResolvedValue([gapRow(["mod_edit"], 8_000, { status: "PENDING" })]);
      await expect(run()).resolves.toMatchObject({ queueOperationId: "op_earlier", alreadyQueued: true, reviewOperationId: null });
      expect(mocks.closeTasks).toHaveBeenCalledExactlyOnceWith(expect.anything(), { bookingId: "booking_1", xeroInvoiceId: "inv_1", gapCents: 8_000, queueOperationId: "op_earlier" }, expect.anything());
      expect(mocks.review).not.toHaveBeenCalled();
    });

    it("raises the task under the changes' keys, and asks again quietly: only a task new or opened again is an error", async () => {
      mocks.enqueue.mockResolvedValue({ queueOperationId: null, outcome: "short-in-flight" });
      await run();
      expect(mocks.lockAnchors).toHaveBeenCalledExactlyOnceWith(expect.anything(), { bookingId: "booking_1", billedChangeIds: ["mod_edit"], mayRecordUnnamedCapture: false });
      expect(mocks.logger.error).toHaveBeenCalledOnce();
      mocks.review.mockResolvedValue({ operationId: "op_review", alreadyRaised: true });
      await run();
      expect(mocks.logger.error).toHaveBeenCalledOnce();
    });

    describe("a card payment already captured holds the shortfall, so the task says not to ask for it again", () => {
      const captured = (amountCents: number) => mocks.payment.findUnique.mockResolvedValue({ ...unpaid, changeFeeCents: 0, status: "SUCCEEDED", amountCents });
      const told = () => mocks.review.mock.lastCall![0];

      it.each([
        ["another invoice is out for the change", () => mocks.enqueue.mockResolvedValue({ queueOperationId: null, outcome: "officer-marked" })],
        ["a kept late card payment's invoice bills the change", () => mocks.enqueue.mockResolvedValue({ queueOperationId: null, outcome: "none", refusedBy: "kept-late-capture-invoice" })],
        ["no change can carry it", () => mocks.bookingModification.findMany.mockResolvedValue([])],
      ] as const)("MUTATION: where %s", async (_case, arrange) => {
        arrange();
        captured(8_000);
        await expect(run()).resolves.toMatchObject({ reviewOperationId: "op_review" });
        expect(told()).toMatchObject({ kind: "UNDERBILLED", cardAlreadyTaken: true });

        // One cent short of the gap: the gap's own invoice would have been unpaid, so there is nothing to say.
        captured(7_999);
        await run();
        expect(told()).toMatchObject({ kind: "UNDERBILLED", cardAlreadyTaken: false });
      });
    });

    it("MUTATION: an invoice in Xero that no attempt explains is not the gap's: the enqueue decides", async () => {
      mocks.xeroObjectLink.findMany.mockResolvedValue([link]);
      mocks.enqueue.mockResolvedValue({ queueOperationId: null, outcome: "short-sent" });
      await expect(run()).resolves.toMatchObject({ alreadyQueued: false, reviewOperationId: "op_review" });
    });
  });

  it("MUTATION: splits the gap into the fee recorded since the build and the price, signed as an edit's are (#1356)", async () => {
    // Price up 20.00 and a 15.00 fee recorded after the create read the booking.
    await queuePrimaryInvoiceWorthGap({
      bookingId: "booking_1",
      atLink: worthAtLink({ billed: [guest(300)], feeAtLinkCents: 1_500, atBuildCents: 30_000, builtTotalCents: 30_000, atLinkCents: 33_500 }),
    });
    expect(mocks.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ priceDiffCents: 2_000, changeFeeCents: 1_500 }),
      expect.anything(),
    );
    // A correction that removed 10.00 of stay and kept a 15.00 fee: 5.00 owed,
    // billed as the 15.00 fee and the 10.00 removal, never a 5.00 "fee".
    await queuePrimaryInvoiceWorthGap({
      bookingId: "booking_1",
      atLink: worthAtLink({ billed: [guest(300)], feeAtLinkCents: 1_500, atBuildCents: 30_000, builtTotalCents: 30_000, atLinkCents: 30_500 }),
    });
    expect(mocks.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ priceDiffCents: -1_000, changeFeeCents: 1_500 }),
      expect.anything(),
    );
  });

  it("an invoice billing more than the booking was worth is the treasurer's task: no credit note, no anchor needed", async () => {
    await expect(
      queuePrimaryInvoiceWorthGap({
        bookingId: "booking_1",
        atLink: worthAtLink({ billed: [guest(300)], atBuildCents: 30_000, builtTotalCents: 30_000, atLinkCents: 25_000 }),
        createdByMemberId: "member_1",
      }),
    ).resolves.toEqual({
      gapCents: -5_000,
      queueOperationId: null,
      alreadyQueued: false,
      cashTakenCents: 0,
      reviewOperationId: "op_review",
    });
    expect(mocks.review).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "OVERBILLED",
        bookingId: "booking_1",
        xeroInvoiceId: "inv_1",
        gapCents: -5_000,
        createdByMemberId: "member_1",
        figures: expect.objectContaining({ worthCentsAtBuild: 30_000, worthCentsAtLink: 25_000, billedTotalCents: 30_000 }),
      }),
    );
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("MUTATION review M5 / round 2 M3: an overcharge's task says how the reductions that landed mid-create settled - and nothing when none did", async () => {
    mocks.bookingModification.findMany.mockResolvedValue([
      marked("mod_racing", -5_000, { refundAmountCents: 3_000, unpaidAskOffsetCents: 2_000 }),
      // Marked, but in the create's snapshot: the invoice already billed it.
      marked("mod_known", -1_000, { accountCreditAmountCents: 1_000 }),
    ]);
    const overcharge = (markedAtBuild: string[]) => {
      const atLink = worthAtLink({ billed: [guest(300)], atBuildCents: 30_000, builtTotalCents: 30_000, atLinkCents: 25_000 });
      return { ...atLink, worth: { ...atLink.worth, markedModificationIdsAtBuild: markedAtBuild } };
    };
    await queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: overcharge(["mod_known"]) });
    const settledBy = {
      refundAmountCents: 3_000,
      accountCreditAmountCents: 0,
      appliedCreditGivenBackCents: 0,
      unpaidAskOffsetCents: 2_000,
    };
    expect(mocks.review).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "OVERBILLED",
        settledBy,
        figures: expect.objectContaining({ reductionModificationIds: ["mod_racing"], reductionsSettledBy: settledBy }),
      }),
    );
    // Both in the snapshot: no reduction landed mid-create, so no settlement is named.
    await queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: overcharge(["mod_known", "mod_racing"]) });
    expect(mocks.review).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "OVERBILLED", settledBy: undefined }));
    expect(mocks.review.mock.lastCall![0].figures).not.toHaveProperty("reductionsSettledBy");
  });

  it("MUTATION #4324 (4384-R2): the gap invoice names every racing edit its amount bills, and the task names the one a kept capture's own invoice bills - not only the first anchor", async () => {
    mocks.bookingModification.findMany.mockResolvedValue([marked("mod_first", 8_000), marked("mod_second", 8_000)]);
    mocks.enqueue.mockResolvedValue({ queueOperationId: null, outcome: "none", refusedBy: "kept-late-capture-invoice", keptBilledChangeId: "mod_second" });
    await queuePrimaryInvoiceWorthGap({
      bookingId: "booking_1",
      atLink: worthAtLink({ billed: [guest(100)], atBuildCents: 10_000, builtTotalCents: 10_000, atLinkCents: 26_000 }),
    });
    expect(mocks.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ bookingModificationId: "mod_first", priceDiffCents: 16_000 }),
      expect.objectContaining({ primaryInvoiceGap: expect.objectContaining({ billedChangeIds: ["mod_first", "mod_second"] }) }),
    );
    expect(mocks.review).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "UNDERBILLED",
        figures: expect.objectContaining({ keptLateCaptureInvoiceBillsModificationId: "mod_second" }),
      }),
      UNDER_KEYS,
    );
  });

  it("MUTATION #4324 (`INV-PAY-144`, item D): an anchor a kept late capture's own invoice bills is refused, and the shortfall goes to the treasurer's task naming why", async () => {
    mocks.enqueue.mockResolvedValue({ queueOperationId: null, outcome: "none", refusedBy: "kept-late-capture-invoice" });
    await expect(queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: increaseAtLink() })).resolves.toMatchObject({
      gapCents: 8_000,
      reviewOperationId: "op_review",
      queueOperationId: null,
    });
    expect(mocks.review).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "UNDERBILLED",
        gapCents: 8_000,
        keptInvoiceBillsChange: true,
        figures: expect.objectContaining({ keptLateCaptureInvoiceBillsModificationId: "mod_edit" }),
      }),
      UNDER_KEYS,
    );
    // Any other refusal is logged as before, and raises no task.
    mocks.review.mockClear();
    mocks.enqueue.mockResolvedValue({ queueOperationId: null, outcome: "none" });
    await expect(queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: increaseAtLink() })).resolves.toMatchObject({
      reviewOperationId: null,
    });
    expect(mocks.review).not.toHaveBeenCalled();
  });

  it("MUTATION review M3: never anchors on a $0 edit, or one with a financial review - the task instead", async () => {
    mocks.bookingModification.findMany.mockResolvedValue([marked("mod_zero", 0), marked("mod_parked", 8_000)]);
    mocks.manualRefundTask.findMany.mockResolvedValue([{ reviewContext: { bookingModificationId: "mod_parked" } }]);
    await expect(queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: increaseAtLink() })).resolves.toMatchObject({
      reviewOperationId: "op_review",
      queueOperationId: null,
    });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.review).toHaveBeenCalledWith(expect.objectContaining({ kind: "UNDERBILLED", gapCents: 8_000 }));
    expect(mocks.manualRefundTask.findMany).toHaveBeenCalledWith({
      where: { bookingId: "booking_1", kind: "EDIT_FINANCIAL_REVIEW" },
      select: { reviewContext: true },
    });

    // The money-moving edit without a review is the anchor, newest first.
    mocks.bookingModification.findMany.mockResolvedValue([
      marked("mod_zero", 0),
      marked("mod_parked", 8_000),
      marked("mod_moved", 8_000),
    ]);
    await queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: increaseAtLink() });
    expect(mocks.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ bookingModificationId: "mod_moved" }),
      expect.anything(),
    );
  });

  it("MUTATION round 2 F1: anchors only on an edit that landed mid-create - never one the snapshot held, nor one before a replayed create", async () => {
    // A re-base's gap (it marks nothing) with only an old, already-invoiced edit about.
    mocks.bookingModification.findMany.mockResolvedValue([marked("mod_old", 8_000)]);
    const atLink = increaseAtLink();
    await queuePrimaryInvoiceWorthGap({
      bookingId: "booking_1",
      atLink: { ...atLink, worth: { ...atLink.worth, markedModificationIdsAtBuild: ["mod_old"] } },
    });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.review).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "UNDERBILLED" }));

    // A replay: an edit made before the FIRST create operation is not racing,
    // one made after it is, whatever this run's snapshot held.
    const firstCreateAt = new Date("2026-06-20T00:00:00.000Z");
    mocks.xeroSyncOperation.findFirst.mockImplementation(async (args: { where: { queueType?: string; operationType?: string } }) =>
      args.where.queueType ? null : { id: "op_first", createdAt: firstCreateAt },
    );
    mocks.bookingModification.findMany.mockResolvedValue([
      marked("mod_after", 8_000, {}, new Date("2026-06-21T00:00:00.000Z")),
      marked("mod_before", 8_000, {}, new Date("2026-06-19T00:00:00.000Z")),
    ]);
    await queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: increaseAtLink(), figuresOperationId: "op_replay" });
    expect(mocks.enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ bookingModificationId: "mod_after" }), expect.anything());
    mocks.bookingModification.findMany.mockResolvedValue([marked("mod_before", 8_000, {}, new Date("2026-06-19T00:00:00.000Z"))]);
    mocks.enqueue.mockClear();
    await queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: increaseAtLink(), figuresOperationId: "op_replay" });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    // The first create itself is no replay: its own edits count.
    await queuePrimaryInvoiceWorthGap({ bookingId: "booking_1", atLink: increaseAtLink(), figuresOperationId: "op_first" });
    expect(mocks.enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ bookingModificationId: "mod_before" }), expect.anything());
  });

  it("round 2 F6: an invoice another writer linked first, with no figures stored, is measured from this run's and handed to the treasurer", async () => {
    mocks.xeroSyncOperation.findFirst.mockResolvedValue(null);
    mocks.booking.findUniqueOrThrow.mockResolvedValue({ finalPriceCents: 38_000, payment: { changeFeeCents: 0 } });
    await expect(
      recheckPrimaryInvoiceWorthGap({
        bookingId: "booking_1",
        xeroInvoiceId: "inv_1",
        unstoredSave: { built: { worthCents: 30_000, lineTotalCents: 30_000 }, billedTotalCents: 30_000 },
      }),
    ).resolves.toMatchObject({ gapCents: 8_000, reviewOperationId: "op_review", queueOperationId: null });
    expect(mocks.review).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "UNDERBILLED", gapCents: 8_000, figures: expect.objectContaining({ measuredOn: "worth-now" }) }),
    );
    expect(mocks.enqueue).not.toHaveBeenCalled();

    mocks.booking.findUniqueOrThrow.mockResolvedValue({ finalPriceCents: 30_000, payment: { changeFeeCents: 0 } });
    mocks.review.mockClear();
    await expect(
      recheckPrimaryInvoiceWorthGap({
        bookingId: "booking_1",
        xeroInvoiceId: "inv_1",
        unstoredSave: { built: { worthCents: 30_000, lineTotalCents: 30_000 }, billedTotalCents: 30_000 },
      }),
    ).resolves.toMatchObject({ gapCents: 0 });
    expect(mocks.review).not.toHaveBeenCalled();
  });
});
