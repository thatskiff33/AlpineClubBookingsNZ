import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  taskFindUnique: vi.fn(),
  taskFindMany: vi.fn(),
  linkFindFirst: vi.fn(),
  changeLinkFindFirst: vi.fn(),
  keptResolvedFindMany: vi.fn(),
  operationFindMany: vi.fn(),
  captureFindUnique: vi.fn(),
  sweepLinks: [] as Array<{ active: boolean; metadata: Record<string, unknown> }>,
  sweepShare: { ownCents: 0, held: false },
  /** The share as the capture landed, whatever the sweep's reading says: only for the L4 proof below. */
  asCapturedShare: { ownCents: 0, held: false },
}));

// #4380: the sweep's ledger share of the capture, which its own receipt's plan is net of -
// as the sweep reads it (none where the cancel cleared the invoice, else as captured where a
// refund still owes the receipt). The live share reads nothing once the capture is refunded.
vi.mock("@/lib/credit-release-capture-share", () => ({
  readCreditReleaseCaptureShare: async () => ({ ownCents: 0, held: false }),
  readCreditReleaseCaptureShareAsSwept: async () => mocks.sweepShare,
  readCreditReleaseCaptureShareAsCaptured: async () => mocks.asCapturedShare,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    manualRefundTask: {
      findUnique: (...a: unknown[]) => mocks.taskFindUnique(...a),
      findMany: (...a: unknown[]) => mocks.taskFindMany(...a),
    },
    xeroObjectLink: {
      // Round 10: a change's own invoice link is asked apart from the task's.
      findFirst: (args: { where: { role?: string } }) =>
        args.where.role === "SUPPLEMENTARY_INVOICE" ? mocks.changeLinkFindFirst(args) : mocks.linkFindFirst(args),
      // #4380: the credit-release sweep's links, filtered as PostgreSQL would.
      findMany: async (args: { where: { role?: string; active?: boolean; metadata?: { equals?: string } } }) =>
        args.where.role === "CREDIT_RELEASE_PAYMENT"
          ? mocks.sweepLinks
              .filter((link) => link.active === args.where.active && link.metadata.paymentIntentId === args.where.metadata?.equals)
              .map(({ metadata }) => ({ metadata }))
          : [],
    },
    paymentTransaction: {
      findUnique: (...a: unknown[]) => mocks.captureFindUnique(...a),
    },
    xeroSyncOperation: {
      findMany: (args: { where: { queueType?: string } }) =>
        args.where.queueType === "KEPT_LATE_CAPTURE_INVOICE"
          ? mocks.keptResolvedFindMany(args)
          : mocks.operationFindMany(args),
    },
  },
}));

import {
  findKeptLateCaptureInvoiceIdForPayment,
  findClosedLateCaptureRecords,
  findLateCapturePaymentIntents,
  lateCaptureNotableRefundCents,
  readLateCaptureXeroReceipt,
  readPaidAnotherWayLateCaptureXeroReceipt,
} from "@/lib/late-capture-xero-receipt";
import {
  cancelledBookingModificationRefundReason,
  cancelledBookingPrimaryPaymentRefundReason,
} from "@/lib/deleted-booking-modification-payment";

/**
 * #3635 (review F2, round-3 R1/R5, orchestrator decision 29 Sep 2026): whether
 * a refund of a late capture gets the app's refund note is asked of the
 * capture's OWN invoice rows, never of the booking's pre-cancel invoice, and
 * a receipt an officer recorded by hand gets none.
 */
beforeEach(() => {
  vi.clearAllMocks();
  mocks.taskFindUnique.mockResolvedValue({ id: "task_kept" });
  mocks.linkFindFirst.mockResolvedValue(null);
  mocks.changeLinkFindFirst.mockResolvedValue(null);
  mocks.keptResolvedFindMany.mockResolvedValue([]);
  mocks.operationFindMany.mockResolvedValue([]);
  mocks.taskFindMany.mockResolvedValue([{ id: "task_kept" }]);
  mocks.captureFindUnique.mockResolvedValue({ amountCents: 8000 });
  mocks.sweepLinks = [];
  mocks.sweepShare = { ownCents: 0, held: false };
  mocks.asCapturedShare = { ownCents: 0, held: false };
});

describe("readLateCaptureXeroReceipt", () => {
  it("is recorded, naming the kept invoice, once it is in Xero (the task's active link), not while it is only queued", async () => {
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "none" });
    mocks.linkFindFirst.mockResolvedValue({ xeroObjectId: "inv_kept" });
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({
      kind: "recorded",
      recordedCents: 8000,
      invoiceId: "inv_kept",
    });
    expect(mocks.linkFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          localModel: "ManualRefundTask",
          localId: "task_kept",
          role: "KEPT_LATE_CAPTURE_INVOICE",
          active: true,
        }),
      }),
    );
  });

  it("is resolved by hand once an officer recorded the kept invoice and resolved it in Xero, so no automatic note is owed", async () => {
    mocks.keptResolvedFindMany.mockResolvedValue([{ xeroObjectId: null }]);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "resolved-by-hand" });
    expect(mocks.keptResolvedFindMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        localModel: "ManualRefundTask",
        localId: "task_kept",
        queueType: "KEPT_LATE_CAPTURE_INVOICE",
        status: { not: "CANCELLED" },
        manuallyResolvedAt: { not: null },
      }),
      // #4380: with the figure it billed, to size a refund of it.
      select: { xeroObjectId: true, requestPayload: true },
    });
  });

  // #3924 round 10 (finding 1): a row resolved by hand AFTER the app sent
  // it is the app's own invoice in Xero, so a refund closed as paid another
  // way is noted against that id - the kept receipt's row, and a change's.
  // Round 11: for that close only; every card-refund path keeps the officer's
  // record (`late-capture-xero-receipt-verdicts.test.ts`).
  it("MUTATION: round 10: a row resolved by hand after the app sent it is recorded against its invoice id when paid another way", async () => {
    mocks.keptResolvedFindMany.mockResolvedValue([{ xeroObjectId: "inv_kept" }]);
    await expect(readPaidAnotherWayLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", recordedCents: 8000, invoiceId: "inv_kept" });
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "resolved-by-hand" });
    mocks.keptResolvedFindMany.mockResolvedValue([]);
    // PARTIAL (its payment failed) and then resolved by hand.
    mocks.operationFindMany.mockResolvedValue([
      { status: "PARTIAL", xeroObjectId: "inv_change", manuallyResolvedAt: new Date("2026-06-20T00:00:00Z") },
    ]);
    await expect(readPaidAnotherWayLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", recordedCents: 8000, invoiceId: "inv_change" });
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "resolved-by-hand" });
  });

  // #3924 round 10 (finding 2): a change whose invoice is linked in Xero is
  // recorded against the link, though its row failed after it - round 11:
  // when paid another way only.
  it("MUTATION: round 10: a change's active SUPPLEMENTARY_INVOICE link is the receipt when paid another way", async () => {
    mocks.operationFindMany.mockResolvedValue([
      { status: "FAILED", xeroObjectId: null, manuallyResolvedAt: null, localModel: "BookingModification", localId: "mod_1" },
    ]);
    mocks.changeLinkFindFirst.mockResolvedValue({ xeroObjectId: "inv_linked" });
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", recordedCents: 8000, invoiceId: null, invoiceFailed: true });
    expect(mocks.changeLinkFindFirst).not.toHaveBeenCalled();
    await expect(readPaidAnotherWayLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", recordedCents: 8000, invoiceId: "inv_linked" });
    expect(mocks.changeLinkFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ localModel: "BookingModification", localId: "mod_1" }],
          xeroObjectType: "INVOICE",
          role: "SUPPLEMENTARY_INVOICE",
          active: true,
        }),
      }),
    );
  });

  it("is recorded for the change's supplementary invoice released for this intent, naming it once sent, never a waiting or withdrawn one", async () => {
    mocks.operationFindMany.mockResolvedValue([
      { status: "PENDING", xeroObjectId: null, manuallyResolvedAt: null },
    ]);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({
      kind: "recorded",
      recordedCents: 8000,
      invoiceId: null,
    });
    mocks.operationFindMany.mockResolvedValue([
      { status: "SUCCEEDED", xeroObjectId: "inv_change", manuallyResolvedAt: null },
    ]);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({
      kind: "recorded",
      recordedCents: 8000,
      invoiceId: "inv_change",
    });
    expect(mocks.operationFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          queueType: "SUPPLEMENTARY_INVOICE",
          status: { notIn: ["WAITING_PAYMENT", "CANCELLED"] },
          requestPayload: { path: ["paymentIntentId"], equals: "pi_late" },
        }),
      }),
    );
    // A released one an officer resolved by hand is the officer's record.
    mocks.operationFindMany.mockResolvedValue([
      { status: "FAILED", xeroObjectId: null, manuallyResolvedAt: new Date("2026-06-20T00:00:00Z") },
    ]);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "resolved-by-hand" });
  });

  // #3924 round 9: a released invoice that FAILED reaches Xero only through
  // an officer's retry, so it is told apart from one queued or sending.
  it("MUTATION: says when every unsent released invoice FAILED, and not while any is queued or sending", async () => {
    const failed = { status: "FAILED", xeroObjectId: null, manuallyResolvedAt: null };
    mocks.operationFindMany.mockResolvedValue([failed]);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({
      kind: "recorded",
      recordedCents: 8000,
      invoiceId: null,
      invoiceFailed: true,
    });
    mocks.operationFindMany.mockResolvedValue([failed, { ...failed, status: "RUNNING" }]);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", recordedCents: 8000, invoiceId: null });
    mocks.operationFindMany.mockResolvedValue([failed, { status: "SUCCEEDED", xeroObjectId: "inv_change", manuallyResolvedAt: null }]);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", recordedCents: 8000, invoiceId: "inv_change" });
  });

  // #3924 round 10 (finding 2): a FAILED change invoice that attempted
  // `createInvoices` may be in Xero, so an officer checks Xero first.
  it("MUTATION: round 10: a FAILED change invoice whose payload carries the attempted invoices may be in Xero", async () => {
    mocks.operationFindMany.mockResolvedValue([
      { status: "FAILED", xeroObjectId: null, manuallyResolvedAt: null, requestPayload: { invoices: [{}] } },
    ]);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({
      kind: "recorded",
      recordedCents: 8000,
      invoiceId: null,
      invoiceFailed: true,
      invoiceMayBeInXero: true,
    });
  });
});

describe("#4324: a kept change capture's own receipt (review M-F4, `INV-SSOT`)", () => {
  const receiptRow = (status: string, extra: Record<string, unknown> = {}) => ({
    localId: "ptx_change",
    status,
    manuallyResolvedAt: null,
    requestPayload: { queueType: "ADDITIONAL_CAPTURE_RECEIPT", paymentIntentId: "pi_late" },
    ...extra,
  });
  beforeEach(() => {
    mocks.operationFindMany.mockImplementation(async (args: { where: { queueType?: string } }) =>
      args.where.queueType === "ADDITIONAL_CAPTURE_RECEIPT" ? [receiptRow("SUCCEEDED")] : [],
    );
  });

  it("MUTATION: reads its payment link on the capture's ledger row, whatever the link's metadata names", async () => {
    mocks.linkFindFirst.mockImplementation(async (args: { where: { role?: string; localId?: string } }) =>
      args.where.role === "ADDITIONAL_CAPTURE_PAYMENT" && args.where.localId === "ptx_change"
        ? { metadata: { invoiceId: "inv_primary" } }
        : null,
    );
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", recordedCents: 8000, invoiceId: "inv_primary" });
  });

  it("classifies its rows where no link exists: decided and FAILED may be in Xero; resolved by hand is the officer's", async () => {
    mocks.operationFindMany.mockImplementation(async (args: { where: { queueType?: string } }) =>
      args.where.queueType === "ADDITIONAL_CAPTURE_RECEIPT" ? [receiptRow("FAILED", { requestPayload: { plan: { invoiceId: "inv_primary" } } })] : [],
    );
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({
      kind: "recorded",
      recordedCents: 8000,
      invoiceId: null,
      invoiceFailed: true,
      invoiceMayBeInXero: true,
    });
    mocks.operationFindMany.mockImplementation(async (args: { where: { queueType?: string } }) =>
      args.where.queueType === "ADDITIONAL_CAPTURE_RECEIPT" ? [receiptRow("FAILED", { manuallyResolvedAt: new Date("2026-06-20") })] : [],
    );
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "resolved-by-hand" });
  });

  it("is nothing while its only row is undecided or withdrawn", async () => {
    mocks.operationFindMany.mockImplementation(async (args: { where: { queueType?: string } }) =>
      args.where.queueType === "ADDITIONAL_CAPTURE_RECEIPT" ? [receiptRow("PENDING"), receiptRow("CANCELLED", { requestPayload: { plan: {} } })] : [],
    );
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "none" });
  });
});

/**
 * #4383 (`INV-PAY-110`, `INV-PAY-139`): the capture's own receipt is capped at
 * its invoices' room, so its verdict says how much of the capture Xero holds:
 * the gross capture less what its stored plan put on no invoice.
 */
describe("#4383: how much of the capture the receipt recorded", () => {
  const plan = (capturedCents: number, legs: number[]) => ({
    target: "PRIMARY_INVOICE",
    invoiceId: "inv_0",
    amountCents: legs[0],
    capturedCents,
    date: "2026-06-20",
    legs: legs.map((amountCents, index) => ({ target: index === 0 ? "PRIMARY_INVOICE" : "CHANGE_INVOICE", invoiceId: `inv_${index}`, amountCents })),
  });
  const queued = { queueType: "ADDITIONAL_CAPTURE_RECEIPT", bookingId: "b1", paymentId: "p1", paymentTransactionId: "ptx_change", paymentIntentId: "pi_late" };
  const receiptRows = (rows: Array<Record<string, unknown>>) =>
    mocks.operationFindMany.mockImplementation(async (args: { where: { queueType?: string } }) =>
      args.where.queueType === "ADDITIONAL_CAPTURE_RECEIPT"
        ? rows.map((row) => ({ localId: "ptx_change", manuallyResolvedAt: null, responsePayload: null, ...row }))
        : [],
    );
  const linked = () =>
    mocks.linkFindFirst.mockImplementation(async (args: { where: { role?: string } }) =>
      args.where.role === "ADDITIONAL_CAPTURE_PAYMENT" ? { metadata: { invoiceId: "inv_0" } } : null,
    );

  it("MUTATION: an 8000 capture its receipt recorded as 5000 is recorded for 5000, linked or decided and not yet linked", async () => {
    receiptRows([{ status: "SUCCEEDED", requestPayload: { ...queued, plan: plan(8000, [5000]) } }]);
    linked();
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_0", recordedCents: 5000 });
    await expect(readPaidAnotherWayLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_0", recordedCents: 5000 });
    mocks.linkFindFirst.mockResolvedValue(null);
    receiptRows([{ status: "RUNNING", requestPayload: { ...queued, plan: plan(8000, [5000]) } }]);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: null, recordedCents: 5000 });
    receiptRows([{ status: "FAILED", requestPayload: { ...queued, plan: plan(8000, [5000]) } }]);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({
      kind: "recorded",
      invoiceId: null,
      recordedCents: 5000,
      invoiceFailed: true,
      invoiceMayBeInXero: true,
    });
  });

  it("counts every planned leg, linked yet or not, and what another writer recorded of the capture", async () => {
    linked();
    receiptRows([{ status: "RUNNING", requestPayload: { ...queued, plan: plan(8000, [3000, 2000]) } }]);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toMatchObject({ recordedCents: 5000 });
    // 2000 of the 8000 another writer recorded: the receipt's plan captured 6000, and placed 4000.
    receiptRows([{ status: "SUCCEEDED", requestPayload: { ...queued, plan: plan(6000, [4000]) } }]);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toMatchObject({ recordedCents: 6000 });
    // Uncapped: the whole capture.
    receiptRows([{ status: "SUCCEEDED", requestPayload: { ...queued, plan: plan(8000, [8000]) } }]);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toMatchObject({ recordedCents: 8000 });
  });

  it("reads the plan its completion copied to the response when the request carries none, and the gross with no plan at all", async () => {
    linked();
    receiptRows([{ status: "SUCCEEDED", requestPayload: queued, responsePayload: { plan: plan(8000, [5000]) } }]);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toMatchObject({ recordedCents: 5000 });
    receiptRows([{ status: "SUCCEEDED", requestPayload: queued }]);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toMatchObject({ recordedCents: 8000 });
  });

  it("is the gross capture for a kept invoice or a released change invoice, and caps nothing where the capture's row is missing", async () => {
    mocks.operationFindMany.mockImplementation(async (args: { where: { queueType?: string } }) =>
      args.where.queueType === "SUPPLEMENTARY_INVOICE" ? [{ status: "SUCCEEDED", xeroObjectId: "inv_change", manuallyResolvedAt: null }] : [],
    );
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_change", recordedCents: 8000 });
    mocks.linkFindFirst.mockResolvedValue({ xeroObjectId: "inv_kept" });
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_kept", recordedCents: 8000 });
    mocks.captureFindUnique.mockResolvedValue(null);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_kept", recordedCents: null });
  });
});

describe("lateCaptureNotableRefundCents (#4383)", () => {
  it("is the refund capped at what the receipt recorded, and nothing without a recorded receipt", () => {
    const capped = { kind: "recorded", invoiceId: "inv_0", recordedCents: 5000 } as const;
    expect(lateCaptureNotableRefundCents(capped, 8000)).toBe(5000);
    expect(lateCaptureNotableRefundCents(capped, 3000)).toBe(3000);
    expect(lateCaptureNotableRefundCents({ ...capped, recordedCents: null }, 8000)).toBe(8000);
    expect(lateCaptureNotableRefundCents({ kind: "resolved-by-hand" }, 8000)).toBe(0);
    expect(lateCaptureNotableRefundCents({ kind: "none" }, 8000)).toBe(0);
  });
});

describe("findLateCapturePaymentIntents (round-3 R1)", () => {
  it("finds an intent an approval task owns and one the webhook refunded automatically, and nothing else", async () => {
    mocks.taskFindMany.mockResolvedValue([
      { lateCaptureApprovalIntentId: "pi_owned", reason: null },
      { lateCaptureApprovalIntentId: null, reason: cancelledBookingPrimaryPaymentRefundReason("pi_auto") },
    ]);
    const found = await findLateCapturePaymentIntents(["pi_owned", "pi_auto", "pi_ordinary"]);
    expect([...found].sort()).toEqual(["pi_auto", "pi_owned"]);
  });

  it("asks nothing for no intents", async () => {
    await expect(findLateCapturePaymentIntents([])).resolves.toEqual(new Set());
    expect(mocks.taskFindMany).not.toHaveBeenCalled();
  });
});

describe("findClosedLateCaptureRecords (#4149)", () => {
  it("never reads a treasurer-approved row as a hand completion: the approval marker on the confirm route's own #2700 row wins", async () => {
    mocks.taskFindMany.mockResolvedValue([
      // #3639: the hold put the marker on the confirm route's OPEN row, and the approval completed it.
      { lateCaptureApprovalIntentId: "pi_held", reason: cancelledBookingModificationRefundReason("pi_held"), status: "COMPLETED" },
    ]);
    expect(Object.fromEntries(await findClosedLateCaptureRecords(["pi_held"]))).toEqual({ pi_held: "record" });
  });

  it("still reads a SEPARATE unmarked hand-COMPLETED #2700 row on an approved capture as a hand completion: two payments", async () => {
    mocks.taskFindMany.mockResolvedValue([
      { lateCaptureApprovalIntentId: "pi_held", reason: null, status: "DISMISSED" },
      { lateCaptureApprovalIntentId: null, reason: cancelledBookingModificationRefundReason("pi_held"), status: "COMPLETED" },
    ]);
    expect(Object.fromEntries(await findClosedLateCaptureRecords(["pi_held"]))).toEqual({ pi_held: "hand-completed" });
    // In either order.
    mocks.taskFindMany.mockResolvedValue([
      { lateCaptureApprovalIntentId: null, reason: cancelledBookingModificationRefundReason("pi_held"), status: "COMPLETED" },
      { lateCaptureApprovalIntentId: "pi_held", reason: null, status: "DISMISSED" },
    ]);
    expect(Object.fromEntries(await findClosedLateCaptureRecords(["pi_held"]))).toEqual({ pi_held: "hand-completed" });
  });


  it("counts an approval task in any status and a closed automatic-refund row, not an OPEN #2700 row the refund never closed, and tells a hand completion apart", async () => {
    mocks.taskFindMany.mockResolvedValue([
      { lateCaptureApprovalIntentId: "pi_owned", reason: null, status: "OPEN" },
      { lateCaptureApprovalIntentId: null, reason: cancelledBookingPrimaryPaymentRefundReason("pi_recorded"), status: "DISMISSED" },
      { lateCaptureApprovalIntentId: null, reason: cancelledBookingModificationRefundReason("pi_by_hand"), status: "COMPLETED" },
      { lateCaptureApprovalIntentId: null, reason: cancelledBookingModificationRefundReason("pi_open"), status: "OPEN" },
    ]);
    const ids = ["pi_owned", "pi_recorded", "pi_by_hand", "pi_open"];

    expect(Object.fromEntries(await findClosedLateCaptureRecords(ids))).toEqual({
      pi_owned: "record",
      pi_recorded: "record",
      pi_by_hand: "hand-completed",
    });
    // The OPEN row still marks a known late capture everywhere else (the note-eligible cash).
    expect([...(await findLateCapturePaymentIntents(ids))].sort()).toEqual([...ids].sort());
  });
});

describe("findKeptLateCaptureInvoiceIdForPayment", () => {
  it("names the payment's kept invoice, for the refund note to answer", async () => {
    mocks.linkFindFirst.mockResolvedValue({ xeroObjectId: "inv_kept" });
    await expect(findKeptLateCaptureInvoiceIdForPayment("payment-1")).resolves.toBe("inv_kept");
    mocks.taskFindMany.mockResolvedValue([]);
    await expect(findKeptLateCaptureInvoiceIdForPayment("payment-1")).resolves.toBeNull();
  });
});

/**
 * #4380 (`INV-ADDPAY-046`, `INV-PAY-110`): the credit-release sweep's payment
 * on the booking invoice is the capture's receipt, after every receipt the
 * capture has of its own, so a refund of it gets its note.
 */
describe("#4380: the credit-release sweep's payment as the receipt", () => {
  /** A sweep link; `notesRefunds` false is one written before the cut-over (A4). */
  const sweep = (amountCents: number | undefined, invoiceId = "inv_booking", active = true, notesRefunds = true) => ({
    active,
    metadata: {
      invoiceId, paymentIntentId: "pi_late", ...(amountCents === undefined ? {} : { amountCents }),
      ...(notesRefunds ? { notesRefunds: true } : {}),
    },
  });

  it("MUTATION: a link alone is recorded against its invoice, for the cents it records, capped at the capture", async () => {
    mocks.sweepLinks = [sweep(8000)];
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_booking", recordedCents: 8000 });
    mocks.sweepLinks = [sweep(3000)];
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_booking", recordedCents: 3000 });
    // MUTATION A5: no figure on the link sizes no note - nothing is credited on a figure nobody recorded.
    mocks.sweepLinks = [sweep(undefined)];
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_booking", recordedCents: 0 });
    // Two links, newest first: the newest invoice, both figures, never above the capture.
    mocks.sweepLinks = [sweep(5000, "inv_newest"), sweep(4000, "inv_older")];
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_newest", recordedCents: 8000 });
  });

  it("MUTATION A4: a payment the sweep recorded before the cut-over is resolved by hand in both verdicts, so no note credits a refund recorded by hand", async () => {
    mocks.sweepLinks = [sweep(8000, "inv_booking", true, false)];
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "resolved-by-hand", sweptBeforeCutover: true });
    await expect(readPaidAnotherWayLateCaptureXeroReceipt("pi_late")).resolves.toEqual({
      kind: "resolved-by-hand", sweptBeforeCutover: true,
    });
    // A newer link from the cut-over on is the receipt, for its own figure only.
    mocks.sweepLinks = [sweep(3000, "inv_newest"), sweep(5000, "inv_older", true, false)];
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_newest", recordedCents: 3000 });
  });

  it("answers with or without an approval task, and not for an inactive link", async () => {
    mocks.taskFindUnique.mockResolvedValue(null);
    mocks.sweepLinks = [sweep(8000)];
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toMatchObject({ kind: "recorded", invoiceId: "inv_booking" });
    mocks.sweepLinks = [sweep(8000, "inv_booking", false)];
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "none" });
  });

  it("leaves the capture's own records first: a kept invoice, and a receipt an officer resolved by hand", async () => {
    mocks.sweepLinks = [sweep(3000)];
    mocks.linkFindFirst.mockResolvedValue({ xeroObjectId: "inv_kept" });
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_kept", recordedCents: 8000 });
    mocks.linkFindFirst.mockResolvedValue(null);
    mocks.keptResolvedFindMany.mockResolvedValue([{ xeroObjectId: null }]);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "resolved-by-hand" });
  });

  it("MUTATION: beside the capture's capped own receipt, counts the sweep's share only once the sweep has recorded it", async () => {
    // 80.00 captured, 30.00 the sweep's: the receipt planned the other 50.00 and placed 20.00.
    // The share is asked as the capture landed: the refund being sized has zeroed the live one.
    mocks.sweepShare = { ownCents: 3000, held: false };
    mocks.operationFindMany.mockImplementation(async (args: { where: { queueType?: string } }) =>
      args.where.queueType === "ADDITIONAL_CAPTURE_RECEIPT"
        ? [{
            localId: "ptx_change", status: "SUCCEEDED", manuallyResolvedAt: null, responsePayload: null,
            requestPayload: {
              queueType: "ADDITIONAL_CAPTURE_RECEIPT", bookingId: "b1", paymentId: "p1", paymentTransactionId: "ptx_change", paymentIntentId: "pi_late",
              plan: { target: "PRIMARY_INVOICE", invoiceId: "inv_0", amountCents: 2000, capturedCents: 5000, date: "2026-06-20" },
            },
          }]
        : [],
    );
    mocks.linkFindFirst.mockImplementation(async (args: { where: { role?: string } }) =>
      args.where.role === "ADDITIONAL_CAPTURE_PAYMENT" ? { metadata: { invoiceId: "inv_0" } } : null,
    );
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_0", recordedCents: 2000 });
    mocks.sweepLinks = [sweep(3000)];
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_0", recordedCents: 5000 });
    // MUTATION (delta review, M1): a link from before the cut-over is in Xero too, so it counts
    // beside the capture's own receipt; the cut-over decides only whether the sweep's payment is a receipt.
    mocks.sweepLinks = [sweep(3000, "inv_booking", true, false)];
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_0", recordedCents: 5000 });
  });

  it("MUTATION (delta review, M1): a refund of a capture the sweep part-recorded before this release gets a note for all 100.00, not 60.00", async () => {
    // 100.00 captured: the sweep recorded its 40.00 before the cut-over, the receipt the other 60.00.
    mocks.captureFindUnique.mockResolvedValue({ amountCents: 10000 });
    mocks.sweepShare = { ownCents: 4000, held: false };
    ownReceipt(6000, 6000, 4000);
    mocks.sweepLinks = [sweep(4000, "inv_booking", true, false)];
    const receipt = await readLateCaptureXeroReceipt("pi_late");
    expect(receipt).toEqual({ kind: "recorded", invoiceId: "inv_0", recordedCents: 10000 });
    expect(lateCaptureNotableRefundCents(receipt, 10000)).toBe(10000);
  });

  /** The capture's own receipt, planned for `capturedCents` of the 80.00 and placing `placed`. */
  function ownReceipt(capturedCents: number, placed: number, creditReleaseCents?: number) {
    mocks.operationFindMany.mockImplementation(async (args: { where: { queueType?: string } }) =>
      args.where.queueType === "ADDITIONAL_CAPTURE_RECEIPT"
        ? [{
            localId: "ptx_change", status: "SUCCEEDED", manuallyResolvedAt: null, responsePayload: null,
            requestPayload: {
              queueType: "ADDITIONAL_CAPTURE_RECEIPT", bookingId: "b1", paymentId: "p1", paymentTransactionId: "ptx_change", paymentIntentId: "pi_late",
              plan: {
                target: "PRIMARY_INVOICE", invoiceId: "inv_0", amountCents: placed, capturedCents, date: "2026-06-20",
                ...(creditReleaseCents === undefined ? {} : { creditReleaseCents }),
              },
            },
          }]
        : [],
    );
    mocks.linkFindFirst.mockImplementation(async (args: { where: { role?: string } }) =>
      args.where.role === "ADDITIONAL_CAPTURE_PAYMENT" ? { metadata: { invoiceId: "inv_0" } } : null,
    );
  }

  it("MUTATION: takes out only the share the receipt's plan stored - none where it was planned after a refund dropped it", async () => {
    // A paid-another-way close turned the capture REFUNDED before the receipt planned: it
    // recorded the sweep's 30.00 itself (50.00 placed of 80.00), and the sweep never will.
    mocks.sweepShare = { ownCents: 3000, held: false };
    ownReceipt(8000, 5000, 0);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_0", recordedCents: 5000 });
    // Planned before: the stored 30.00 counts only once the sweep's links record it.
    ownReceipt(5000, 2000, 3000);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_0", recordedCents: 2000 });
    // Planned after the refund, with 30.00 another writer's: the 30.00 the plan left out is that
    // writer's, not the sweep's, so all 80.00 is in Xero.
    ownReceipt(5000, 5000, 0);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_0", recordedCents: 8000 });
  });

  it("MUTATION: beside a kept-capture invoice billed net of the sweep's share, counts that share only once the sweep has recorded it", async () => {
    // 80.00 captured, 30.00 the sweep's: the keep billed the other 50.00.
    mocks.sweepShare = { ownCents: 3000, held: false };
    mocks.linkFindFirst.mockResolvedValue({ xeroObjectId: "inv_kept", metadata: { amountCents: 5000, paymentIntentId: "pi_late" } });
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_kept", recordedCents: 5000 });
    mocks.sweepLinks = [sweep(3000)];
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_kept", recordedCents: 8000 });
    // Billed whole (no share was left out): all of it, whatever the share was.
    mocks.sweepLinks = [];
    mocks.linkFindFirst.mockResolvedValue({ xeroObjectId: "inv_kept", metadata: { amountCents: 8000, paymentIntentId: "pi_late" } });
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_kept", recordedCents: 8000 });
  });

  it("MUTATION: a kept invoice resolved by hand after the app sent it is sized the same way, from its queued payload's own parser", async () => {
    // Paid another way only. 80.00 captured, 30.00 the sweep's: the keep billed the other 50.00.
    mocks.sweepShare = { ownCents: 3000, held: false };
    const queued = {
      queueType: "KEPT_LATE_CAPTURE_INVOICE", bookingId: "b1", manualRefundTaskId: "task_kept", paymentIntentId: "pi_late",
      capturedCents: 5000, capturedOn: "2026-06-20",
    };
    mocks.keptResolvedFindMany.mockResolvedValue([{ xeroObjectId: "inv_kept", requestPayload: queued }]);
    await expect(readPaidAnotherWayLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_kept", recordedCents: 5000 });
    mocks.sweepLinks = [sweep(3000)];
    await expect(readPaidAnotherWayLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_kept", recordedCents: 8000 });
    // A payload that does not read as the kept invoice's sizes nothing: the gross, as before #4380.
    mocks.sweepLinks = [];
    mocks.keptResolvedFindMany.mockResolvedValue([{ xeroObjectId: "inv_kept", requestPayload: { capturedCents: 5000 } }]);
    await expect(readPaidAnotherWayLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_kept", recordedCents: 8000 });
  });

  it("MUTATION (delta review, L4): a document with no stored share takes out the share as the sweep reads it, never as captured", async () => {
    // 80.00 captured; the keep billed 50.00, another writer the other 30.00. The cancel cleared the
    // booking invoice, so the sweep has no share (as swept: none), though the ledger once gave it 30.00.
    mocks.sweepShare = { ownCents: 0, held: false };
    mocks.asCapturedShare = { ownCents: 3000, held: false };
    mocks.linkFindFirst.mockResolvedValue({ xeroObjectId: "inv_kept", metadata: { amountCents: 5000, paymentIntentId: "pi_late" } });
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_kept", recordedCents: 8000 });
    // The as-swept share is what is taken out: 30.00 of it waits for the sweep's links.
    mocks.sweepShare = { ownCents: 3000, held: false };
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_kept", recordedCents: 5000 });
  });

  it("a plan from before the share was stored takes out no more than the plan left out of the gross", async () => {
    mocks.sweepShare = { ownCents: 3000, held: false };
    ownReceipt(8000, 5000);
    await expect(readLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_0", recordedCents: 5000 });
  });

  it("MUTATION: the paid-another-way verdict takes the sweep's invoice only where its links record the whole capture", async () => {
    mocks.sweepLinks = [sweep(8000)];
    await expect(readPaidAnotherWayLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "recorded", invoiceId: "inv_booking", recordedCents: 8000 });
    // Part of it: the rest still needs its own receipt, so the verdict reads on as before #4380.
    mocks.sweepLinks = [sweep(3000)];
    await expect(readPaidAnotherWayLateCaptureXeroReceipt("pi_late")).resolves.toEqual({ kind: "none" });
  });
});
