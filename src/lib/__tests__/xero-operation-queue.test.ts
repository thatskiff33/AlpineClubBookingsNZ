import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUniqueOperation: vi.fn(),
  findFirstQueued: vi.fn(),
  findManyQueued: vi.fn(),
  updateManyOperation: vi.fn(),
  startXeroSyncOperation: vi.fn(),
  completeXeroSyncOperation: vi.fn(),
  failXeroSyncOperation: vi.fn(),
  getRetryMeta: vi.fn(),
  retryXeroSyncOperation: vi.fn(),
  retryAbandonedItsClaim: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    xeroSyncOperation: {
      findUnique: mocks.findUniqueOperation,
      findFirst: mocks.findFirstQueued,
      findMany: mocks.findManyQueued,
      updateMany: mocks.updateManyOperation,
    },
    xeroObjectLink: { findMany: vi.fn(async () => []) }, // #6010: no voided refund note holds the row back.
  },
}));

vi.mock("@/lib/logger", () => ({
  default: {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("@/lib/xero-sync", () => ({
  buildXeroIdempotencyKey: (...parts: Array<string | number | boolean | null | undefined>) =>
    parts.filter((part) => part !== null && part !== undefined && part !== "").join(":"),
  startXeroSyncOperation: mocks.startXeroSyncOperation,
  completeXeroSyncOperation: mocks.completeXeroSyncOperation,
  failXeroSyncOperation: mocks.failXeroSyncOperation,
}));

// Partial (#3635): the real error classes and the real resolved-in-Xero
// refusal, so the queue's handling of an officer's mark is what is tested.
vi.mock("@/lib/xero-operation-retry", async (importOriginal) => ({
  // The cast sits OUTSIDE the call, not in a type argument: Semgrep cannot
  // parse the latter and silently stops scanning the rest of the file (#3318).
  ...((await importOriginal()) as typeof import("@/lib/xero-operation-retry")),
  getXeroOperationRetryMeta: mocks.getRetryMeta,
  retryXeroSyncOperation: mocks.retryXeroSyncOperation,
  retryAbandonedItsClaim: mocks.retryAbandonedItsClaim,
}));

import {
  buildXeroOperationRequeueCorrelationKey,
  enqueueXeroSyncOperationRetry,
  parseXeroOperationRequeueOriginalId,
  processQueuedXeroOperationRetries,
} from "@/lib/xero-operation-queue";
import { XERO_REQUEUE_OPERATION_TYPE } from "@/lib/xero-hardening-shared";
import { XeroRefundCreditNoteCoverMovedError, XeroRefundCreditNoteInFlightError, XeroRefundCreditNoteUnrecordedError } from "@/lib/xero-applied-credit-operation-serialization";
import { RefundNoteNotRecordedError } from "@/lib/xero-refund-note-record";
import {
  XeroOperationNotReplayableError,
  XeroOperationResolvedInXeroError,
  XeroOperationRetryError,
} from "@/lib/xero-operation-retry";
import { SupplementaryInvoiceSendStoppedError } from "@/lib/xero-supplementary-invoice-send-gate";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { matchesWhere } from "./support/prisma-where";
import { XERO_REFUND_NOTE_AWAITING_RESOLVE_CODE, XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";

function makeOperation(overrides: Record<string, unknown> = {}) {
  return {
    id: "op_123",
    direction: "OUTBOUND",
    entityType: "INVOICE",
    operationType: "CREATE",
    localModel: "Payment",
    localId: "pay_123",
    status: "FAILED",
    createdByMemberId: null,
    requestPayload: null,
    manuallyResolvedAt: null,
    ...overrides,
  };
}

function makeQueuedOperation(overrides: Record<string, unknown> = {}) {
  return {
    id: "queue_1",
    createdByMemberId: "admin_1",
    requestPayload: {
      originalOperationId: "op_123",
    },
    ...overrides,
  };
}

describe("enqueueXeroSyncOperationRetry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getRetryMeta.mockReturnValue({ supported: true, reason: null });
    mocks.startXeroSyncOperation.mockResolvedValue({ id: "queue_1" });
  });

  it("creates a pending queue operation for a supported failed sync", async () => {
    mocks.findUniqueOperation.mockResolvedValue(makeOperation());
    mocks.findFirstQueued.mockResolvedValue(null);

    await expect(
      enqueueXeroSyncOperationRetry("op_123", { createdByMemberId: "admin_1" })
    ).resolves.toEqual({
      queueOperationId: "queue_1",
      message: "Xero operation queued for background retry.",
    });

    expect(mocks.startXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: "OUTBOUND",
        entityType: "INVOICE",
        operationType: XERO_REQUEUE_OPERATION_TYPE,
        localModel: "Payment",
        localId: "pay_123",
        status: "PENDING",
        replayable: false,
        createdByMemberId: "admin_1",
        requestPayload: {
          originalOperationId: "op_123",
          originalOperationType: "CREATE",
          originalStatus: "FAILED",
        },
      })
    );
  });

  describe("a create Xero never answered (ALP-1198, `INV-INT-058`)", () => {
    const unanswered = (over: Record<string, unknown> = {}) =>
      makeOperation({ queueType: "BOOKING_INVOICE", correlationKey: "booking-invoice:1", lastErrorCode: XERO_WRITE_UNANSWERED_ERROR_CODE, xeroObjectId: null, createdAt: AT, completedAt: AT, ...over });
    const refundNote = (id: string, over: Record<string, unknown> = {}) =>
      unanswered({ id, entityType: "CREDIT_NOTE", queueType: "REFUND_CREDIT_NOTE", correlationKey: `note:${id}`, requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5000 }, ...over });
    const AT = new Date("2026-06-10T00:00:00.000Z");
    /** The operation asked for is the first row; every other read is answered from `rows`. */
    function stage(...rows: Array<Record<string, unknown>>) {
      const matching = ({ where }: { where: Record<string, unknown> }) => rows.filter((row) => matchesWhere(row, where));
      mocks.findUniqueOperation.mockResolvedValue(rows[0]);
      mocks.findManyQueued.mockImplementation(async (args) => matching(args));
      mocks.findFirstQueued.mockImplementation(async (args) => matching(args)[0] ?? null);
    }

    it("MUTATION: Retry all leaves it for an officer to look at in Xero", async () => {
      stage(unanswered());
      await expect(enqueueXeroSyncOperationRetry("op_123", { unattended: true })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("Retry all never sends it again") });
      expect(mocks.startXeroSyncOperation).not.toHaveBeenCalled();
    });

    it("MUTATION: Retry all leaves a made document whose payment went unanswered, and an officer may still retry it", async () => {
      stage(unanswered({ status: "PARTIAL" }));
      await expect(enqueueXeroSyncOperationRetry("op_123", { unattended: true })).rejects.toMatchObject({ status: 409 });
      expect(mocks.startXeroSyncOperation).not.toHaveBeenCalled();
      await expect(enqueueXeroSyncOperationRetry("op_123")).resolves.toMatchObject({ queueOperationId: "queue_1" });
    });

    it("lets an officer retry that one operation, having looked", async () => {
      stage(unanswered());
      await expect(enqueueXeroSyncOperationRetry("op_123")).resolves.toMatchObject({ queueOperationId: "queue_1" });
    });

    it("MUTATION: refuses a retry of another refund note on the payment, naming the one to settle first", async () => {
      stage(refundNote("op_second", { lastErrorCode: "400" }), refundNote("op_first"));
      await expect(enqueueXeroSyncOperationRetry("op_second")).rejects.toMatchObject({ status: 409, message: expect.stringContaining("op_first") });
      expect(mocks.startXeroSyncOperation).not.toHaveBeenCalled();
    });

    it("MUTATION: refuses a retry of a group's later invoice while an earlier one is unanswered, and says to void it", async () => {
      const groupInvoice = (id: string, over: Record<string, unknown> = {}) =>
        unanswered({ id, entityType: "INVOICE", operationType: "CREATE", queueType: "GROUP_SETTLEMENT_INVOICE", localModel: "GroupBookingSettlement", localId: "settle_1", correlationKey: `group:${id}`, requestPayload: { invoices: [{}] }, ...over });
      stage(groupInvoice("op_second", { lastErrorCode: "400" }), groupInvoice("op_first"));
      await expect(enqueueXeroSyncOperationRetry("op_second")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/op_first, another invoice for this group.*void it/) });
      expect(mocks.startXeroSyncOperation).not.toHaveBeenCalled();
    });

    it("lets an officer retry the unanswered refund note itself", async () => {
      stage(refundNote("op_first"), refundNote("op_second", { lastErrorCode: "400" }));
      await expect(enqueueXeroSyncOperationRetry("op_first")).resolves.toMatchObject({ queueOperationId: "queue_1" });
    });
  });

  it("rejects duplicate queued retries while one is pending", async () => {
    mocks.findUniqueOperation.mockResolvedValue(makeOperation());
    mocks.findFirstQueued.mockResolvedValue({ id: "queue_existing" });

    await expect(
      enqueueXeroSyncOperationRetry("op_123", { createdByMemberId: "admin_1" })
    ).rejects.toMatchObject({
      name: "XeroOperationRetryError",
      status: 409,
    });

    expect(mocks.startXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("refuses with 409 an operation an officer resolved in Xero, and queues nothing (#3635)", async () => {
    // The retry meta is stubbed as supported, so only the resolved-in-Xero
    // refusal can stop this - it must not lean on the meta alone.
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({ manuallyResolvedAt: new Date("2026-06-20T00:00:00.000Z") })
    );
    mocks.findFirstQueued.mockResolvedValue(null);

    await expect(
      enqueueXeroSyncOperationRetry("op_123", { createdByMemberId: "admin_1" })
    ).rejects.toMatchObject({
      name: "XeroOperationResolvedInXeroError",
      status: 409,
    });

    expect(mocks.startXeroSyncOperation).not.toHaveBeenCalled();
  });

  describe("#4688: never while Xero holds an unrecorded refund note on the payment", () => {
    const refundNoteRow = (overrides: Record<string, unknown> = {}) =>
      makeOperation({
        entityType: "CREDIT_NOTE",
        queueType: "REFUND_CREDIT_NOTE",
        requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000, watermarkCents: 5_000 },
        xeroObjectId: null,
        ...overrides,
      });
    /** The fence's read answers the unrecorded row (its stamp naming no note); the duplicate-retry read answers none. */
    const unrecordedOn = (id: string) => {
      mocks.findFirstQueued.mockResolvedValue(null);
      mocks.findManyQueued.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
        where.lastErrorCode === "REFUND_NOTE_UNRECORDED" ? [{ id, responsePayload: null }] : [],
      );
    };

    it("MUTATION: refuses with 409 the original a retry ran for (Retry all skips it with this reason), and queues nothing", async () => {
      mocks.findUniqueOperation.mockResolvedValue(refundNoteRow());
      unrecordedOn("op_inline");
      await expect(enqueueXeroSyncOperationRetry("op_123", { createdByMemberId: "admin_1" })).rejects.toMatchObject({
        name: "XeroOperationRetryError",
        status: 409,
        message: expect.stringContaining("resolve operation op_inline by hand"),
      });
      expect(mocks.startXeroSyncOperation).not.toHaveBeenCalled();
    });

    it("MUTATION: refuses the row whose own note is unrecorded, never advising a retry", async () => {
      mocks.findUniqueOperation.mockResolvedValue(refundNoteRow({ id: "op_inline", queueType: null }));
      unrecordedOn("op_inline");
      await expect(enqueueXeroSyncOperationRetry("op_inline")).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining("Do not retry"),
      });
      expect(mocks.startXeroSyncOperation).not.toHaveBeenCalled();
    });

    it("queues the retry once the payment holds no unrecorded note (the officer resolved it)", async () => {
      mocks.findUniqueOperation.mockResolvedValue(refundNoteRow());
      mocks.findFirstQueued.mockResolvedValue(null);
      mocks.findManyQueued.mockResolvedValue([]);
      await expect(enqueueXeroSyncOperationRetry("op_123")).resolves.toMatchObject({ queueOperationId: "queue_1" });
    });
  });

  it("queues a retry of an applied-credit row resolved before this release (#3635 N2)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "ALLOCATION",
        operationType: "UPDATE",
        queueType: "APPLIED_CREDIT_DEALLOCATION",
        requestPayload: { queueType: "APPLIED_CREDIT_DEALLOCATION", bookingId: "b1", paymentId: "pay_123" },
        manuallyResolvedAt: new Date("2026-06-20T00:00:00.000Z"),
      })
    );
    mocks.findFirstQueued.mockResolvedValue(null);

    await expect(
      enqueueXeroSyncOperationRetry("op_123", { createdByMemberId: "admin_1" })
    ).resolves.toMatchObject({ queueOperationId: "queue_1" });
  });
});

describe("parseXeroOperationRequeueOriginalId", () => {
  it("round-trips the original operation id through the correlation key", () => {
    const originalOperationId = "cmqdxeu50002101n22w2ivcas";
    const correlationKey = buildXeroOperationRequeueCorrelationKey(originalOperationId);

    expect(parseXeroOperationRequeueOriginalId(correlationKey)).toBe(originalOperationId);
  });

  it("returns null for non-requeue or empty correlation keys", () => {
    expect(parseXeroOperationRequeueOriginalId(null)).toBeNull();
    expect(parseXeroOperationRequeueOriginalId(undefined)).toBeNull();
    expect(
      parseXeroOperationRequeueOriginalId(
        "member-subscription:sub_1:membership-cancellation-credit:part_1:v1"
      )
    ).toBeNull();
    expect(parseXeroOperationRequeueOriginalId("xero-operation:requeue:")).toBeNull();
  });
});

describe("processQueuedXeroOperationRetries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateManyOperation.mockResolvedValue({ count: 1 });
    mocks.retryAbandonedItsClaim.mockReturnValue(false);
  });

  it("claims and completes queued retry rows", async () => {
    mocks.findManyQueued.mockResolvedValue([makeQueuedOperation()]);
    mocks.retryXeroSyncOperation.mockResolvedValue({
      message: "Retried Xero booking invoice creation.",
    });

    await expect(processQueuedXeroOperationRetries({ limit: 5 }, CLUB_FORMAT_TEST)).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.updateManyOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "queue_1",
          status: "PENDING",
          operationType: XERO_REQUEUE_OPERATION_TYPE,
        },
      })
    );
    expect(mocks.retryXeroSyncOperation).toHaveBeenCalledWith("op_123", CLUB_FORMAT_TEST, {
      createdByMemberId: "admin_1",
      requeueOperationId: "queue_1",
    });
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "queue_1" }),
      expect.objectContaining({
        status: "SUCCEEDED",
        responsePayload: expect.objectContaining({
          originalOperationId: "op_123",
        }),
      })
    );
  });

  it("recovers the original operation id from the correlation key when the payload copy was redacted", async () => {
    // An operation id containing a phone-like run of digits gets rewritten to
    // "[REDACTED]" in the stored payload, but the correlation key is intact.
    const originalOperationId = "cmqdxeu50002101n22w2ivcas";
    mocks.findManyQueued.mockResolvedValue([
      makeQueuedOperation({
        correlationKey: buildXeroOperationRequeueCorrelationKey(originalOperationId),
        requestPayload: { originalOperationId: "[REDACTED]" },
      }),
    ]);
    mocks.retryXeroSyncOperation.mockResolvedValue({
      message: "Retried Xero membership cancellation credit note creation.",
    });

    await expect(processQueuedXeroOperationRetries({ limit: 5 }, CLUB_FORMAT_TEST)).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.retryXeroSyncOperation).toHaveBeenCalledWith(originalOperationId, CLUB_FORMAT_TEST, {
      createdByMemberId: "admin_1",
      requeueOperationId: "queue_1",
    });
  });

  it.each([
    ["(#3880): a refund note's retry that finds another note on its payment mid-raise", new XeroRefundCreditNoteInFlightError("payment_1", "op_running"), "op_running"],
    ["(#6010): a refund note's retry whose cover moved while it was sized", new XeroRefundCreditNoteCoverMovedError("payment_1"), "payment_1 changed"],
  ])("MUTATION %s waits in PENDING, nothing failed", async (_name, error, says) => {
    mocks.findManyQueued.mockResolvedValue([makeQueuedOperation()]);
    mocks.retryXeroSyncOperation.mockRejectedValue(error);

    await expect(processQueuedXeroOperationRetries({ limit: 5 }, CLUB_FORMAT_TEST)).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 0,
      failed: 0,
      skipped: 1,
    });

    expect(mocks.updateManyOperation).toHaveBeenLastCalledWith({
      // #4373: only this REQUEUE run's own claim goes back to PENDING.
      where: { id: "queue_1", status: "RUNNING", startedAt: expect.any(Date) },
      data: {
        status: "PENDING",
        startedAt: null,
        lastErrorCode: null,
        lastErrorMessage: expect.stringContaining(says),
      },
    });
    expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("MUTATION (#4688): a retry queued before its payment's note went unrecorded waits in PENDING at the create, nothing failed", async () => {
    mocks.findManyQueued.mockResolvedValue([makeQueuedOperation()]);
    mocks.retryXeroSyncOperation.mockRejectedValue(new XeroRefundCreditNoteUnrecordedError("payment_1", "op_unrecorded"));

    await expect(processQueuedXeroOperationRetries({ limit: 5 }, CLUB_FORMAT_TEST)).resolves.toMatchObject({ failed: 0, skipped: 1 });
    expect(mocks.updateManyOperation).toHaveBeenLastCalledWith({
      where: { id: "queue_1", status: "RUNNING", startedAt: expect.any(Date) },
      // #4692 review (finding 1): under the wait code the drain's scan spaces out.
      data: { status: "PENDING", startedAt: null, lastErrorCode: XERO_REFUND_NOTE_AWAITING_RESOLVE_CODE, lastErrorMessage: expect.stringContaining("resolves op_unrecorded by hand") },
    });
    expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("MUTATION (#4692 review, finding 1): ten retries held by an unrecorded note never take a limit-1 drain's slot from a retry queued after them", async () => {
    const now = Date.now();
    const held = Array.from({ length: 10 }, (_, i) => ({
      id: `queue_held_${i}`,
      status: "PENDING",
      operationType: "REQUEUE",
      lastErrorCode: XERO_REFUND_NOTE_AWAITING_RESOLVE_CODE,
      updatedAt: new Date(now - 1_000),
      createdAt: new Date(now - 86_400_000 + i),
    }));
    const fresh = { id: "queue_fresh", status: "PENDING", operationType: "REQUEUE", lastErrorCode: null, updatedAt: new Date(now), createdAt: new Date(now) };
    const scanned: string[][] = [];
    mocks.findManyQueued.mockImplementation(async (args: { where: Record<string, unknown>; take: number }) => {
      scanned.push([...held, fresh].filter((row) => matchesWhere(row, args.where)).slice(0, args.take).map((row) => row.id));
      return [];
    });

    await processQueuedXeroOperationRetries({ limit: 1 }, CLUB_FORMAT_TEST);
    expect(scanned).toEqual([["queue_fresh"]]);
  });

  it("fails queued retries with malformed payloads", async () => {
    mocks.findManyQueued.mockResolvedValue([
      makeQueuedOperation({
        requestPayload: {},
      }),
    ]);

    await expect(processQueuedXeroOperationRetries(undefined, CLUB_FORMAT_TEST)).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 0,
      failed: 1,
      skipped: 0,
    });

    expect(mocks.retryXeroSyncOperation).not.toHaveBeenCalled();
    expect(mocks.failXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "queue_1" }),
      expect.objectContaining({
        name: "XeroOperationRetryError",
      })
    );
  });

  it("fails the REQUEUE row naming the original and saying it is back to FAILED (#3462)", async () => {
    mocks.findManyQueued.mockResolvedValue([makeQueuedOperation()]);
    const refusal = new Error("Matched Xero contact is already linked to another member.");
    mocks.retryXeroSyncOperation.mockRejectedValue(refusal);
    // The original as the retry left it: its claim abandoned back to FAILED.
    mocks.retryAbandonedItsClaim.mockImplementation((error: unknown) => error === refusal);
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({ status: "FAILED" })
    );

    await expect(processQueuedXeroOperationRetries({ limit: 5 }, CLUB_FORMAT_TEST)).resolves.toMatchObject({
      failed: 1,
    });

    expect(mocks.findUniqueOperation).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "op_123" } })
    );
    expect(mocks.failXeroSyncOperation).toHaveBeenCalledWith(expect.objectContaining({ id: "queue_1" }), refusal, undefined, {
      lastErrorMessage:
        "Retry of Xero operation op_123 (INVOICE CREATE) failed: Matched Xero contact is already linked to another member. The original operation is back to FAILED — fix the cause and requeue it again.",
    });
  });

  it("says a FAILED original the retry never claimed is FAILED, not back to FAILED (#3462)", async () => {
    mocks.findManyQueued.mockResolvedValue([makeQueuedOperation()]);
    mocks.retryXeroSyncOperation.mockRejectedValue(
      new Error("Booking modification no longer has a billable Xero delta.")
    );
    mocks.retryAbandonedItsClaim.mockReturnValue(false);
    mocks.findUniqueOperation.mockResolvedValue(makeOperation({ status: "FAILED" }));

    await processQueuedXeroOperationRetries({ limit: 5 }, CLUB_FORMAT_TEST);

    expect(mocks.failXeroSyncOperation.mock.calls[0][3].lastErrorMessage).toBe(
      "Retry of Xero operation op_123 (INVOICE CREATE) failed: Booking modification no longer has a billable Xero delta. The original operation is FAILED; fix the cause, then requeue it.",
    );
  });

  it.each([
    ["a refused claim", () => new XeroOperationRetryError("Another invoice bills this change.", 409)],
    ["a send stopped at the last moment", () => new SupplementaryInvoiceSendStoppedError("Another invoice bills this change.")],
  ])("MUTATION ALP-1125: never tells the officer to requeue after %s", async (_case, failure) => {
    mocks.findManyQueued.mockResolvedValue([makeQueuedOperation()]);
    mocks.retryXeroSyncOperation.mockRejectedValue(failure());
    mocks.retryAbandonedItsClaim.mockReturnValue(false);
    mocks.findUniqueOperation.mockResolvedValue(makeOperation({ status: "FAILED" }));

    await processQueuedXeroOperationRetries({ limit: 5 }, CLUB_FORMAT_TEST);

    expect(mocks.failXeroSyncOperation.mock.calls[0][3].lastErrorMessage).toBe(
      "Retry of Xero operation op_123 (INVOICE CREATE) failed: Another invoice bills this change. The original operation is still FAILED.",
    );
  });

  it.each([
    ["RUNNING", "is still RUNNING; if it stays RUNNING past 15 minutes, use Mark failed on it"],
    ["SUCCEEDED", "is now SUCCEEDED."],
    ["PARTIAL", "is still PARTIAL — fix the cause and requeue it again."],
  ])("says where an original left %s actually stands (#3462)", async (status, expected) => {
    mocks.findManyQueued.mockResolvedValue([makeQueuedOperation()]);
    mocks.retryXeroSyncOperation.mockRejectedValue(new Error("boom"));
    mocks.findUniqueOperation.mockResolvedValue(makeOperation({ status }));

    await processQueuedXeroOperationRetries({ limit: 5 }, CLUB_FORMAT_TEST);

    const options = mocks.failXeroSyncOperation.mock.calls[0][3];
    expect(options.lastErrorMessage).toContain("Retry of Xero operation op_123");
    expect(options.lastErrorMessage).toContain(expected);
    expect(options.lastErrorMessage).not.toContain("back to FAILED");
  });

  it("still fails the REQUEUE row when the original cannot be read (#3462)", async () => {
    mocks.findManyQueued.mockResolvedValue([makeQueuedOperation()]);
    mocks.retryXeroSyncOperation.mockRejectedValue(new Error("boom"));
    mocks.findUniqueOperation.mockRejectedValue(new Error("database unavailable"));

    await processQueuedXeroOperationRetries({ limit: 5 }, CLUB_FORMAT_TEST);

    expect(mocks.failXeroSyncOperation.mock.calls[0][3].lastErrorMessage).toBe(
      "Retry of Xero operation op_123 failed: boom. The original operation could not be read; find it in the operations list before requeueing.",
    );
  });

  describe("#4656: a retry whose refund note Xero made but the app did not record", () => {
    const note = { operationId: "op_inline", creditNoteId: "cn-x", creditNoteNumber: "CN-X" };

    it("MUTATION: a record that could not get its locks fails the REQUEUE row naming the note, never SUCCEEDED and never advising a retry", async () => {
      mocks.findManyQueued.mockResolvedValue([makeQueuedOperation()]);
      mocks.retryXeroSyncOperation.mockRejectedValue(new RefundNoteNotRecordedError("record-wait-lost", note));

      await expect(processQueuedXeroOperationRetries({ limit: 5 }, CLUB_FORMAT_TEST)).resolves.toEqual({
        found: 1,
        processed: 1,
        succeeded: 0,
        failed: 1,
        skipped: 0,
      });

      expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
      expect(mocks.failXeroSyncOperation).toHaveBeenCalledTimes(1);
      const [claim, , , overrides] = mocks.failXeroSyncOperation.mock.calls[0]!;
      expect(claim).toMatchObject({ id: "queue_1" });
      const message = (overrides as { lastErrorMessage: string }).lastErrorMessage;
      expect(message).toContain("Retry of Xero operation op_123 ran, but did not finish");
      expect(message).toContain("refund credit note CN-X (Xero id cn-x)");
      expect(message).toContain("resolve operation op_inline by hand with this note's number");
      expect(message).toContain("Do not retry");
      // Never the generic requeue advice (`describeQueuedRetryFailure`): a retry could make a second note.
      expect(message).not.toMatch(/requeue|retry it again|fix the cause/i);
    });

    it("MUTATION: a note kept out by a resolve recording another note closes the REQUEUE row CANCELLED, saying the retry ran and naming the unrecorded note", async () => {
      mocks.findManyQueued.mockResolvedValue([makeQueuedOperation()]);
      mocks.retryXeroSyncOperation.mockRejectedValue(new RefundNoteNotRecordedError("resolved-by-hand", note));

      await expect(processQueuedXeroOperationRetries({ limit: 5 }, CLUB_FORMAT_TEST)).resolves.toMatchObject({
        succeeded: 0,
        failed: 0,
        skipped: 1,
      });

      expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledTimes(1);
      const [claim, completion] = mocks.completeXeroSyncOperation.mock.calls[0]!;
      expect(claim).toMatchObject({ id: "queue_1" });
      expect(completion).toEqual({
        status: "CANCELLED",
        responsePayload: expect.objectContaining({
          originalOperationId: "op_123",
          retriedOperationId: "op_inline",
          // Never "resolved-in-xero": that tag says nothing ran (#4656 re-lens N3).
          skipped: "resolved-in-xero-after-run",
          outcome: "resolved-by-hand",
          unrecordedCreditNoteId: "cn-x",
          reason: expect.stringContaining("Do not retry"),
          note: expect.stringContaining("The retry ran"),
        }),
      });
    });
  });

  it("skips a retry queued before an officer resolved the operation in Xero (#3635)", async () => {
    // Queued while FAILED; the officer then resolved it. The re-read inside
    // `retryXeroSyncOperation` refuses it, and the drain closes the queued row
    // as skipped - not failed, since nothing went wrong and nothing is left.
    mocks.findManyQueued.mockResolvedValue([makeQueuedOperation()]);
    mocks.retryXeroSyncOperation.mockRejectedValue(new XeroOperationResolvedInXeroError());

    await expect(processQueuedXeroOperationRetries({ limit: 5 }, CLUB_FORMAT_TEST)).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 0,
      failed: 0,
      skipped: 1,
    });

    expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "queue_1" }),
      expect.objectContaining({
        status: "CANCELLED",
        responsePayload: expect.objectContaining({
          originalOperationId: "op_123",
          skipped: "resolved-in-xero",
        }),
      })
    );
  });

  it.each([409, 400])(
    "MUTATION: skips a queued retry of an operation marked not replayable (%s), never telling anyone to requeue it (#4256)",
    async (status) => {
      mocks.findManyQueued.mockResolvedValue([makeQueuedOperation()]);
      mocks.retryXeroSyncOperation.mockRejectedValue(new XeroOperationNotReplayableError(status));

      await expect(processQueuedXeroOperationRetries({ limit: 5 }, CLUB_FORMAT_TEST)).resolves.toMatchObject({
        failed: 0,
        skipped: 1,
      });

      expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
        expect.objectContaining({ id: "queue_1" }),
        expect.objectContaining({
          status: "CANCELLED",
          responsePayload: expect.objectContaining({ originalOperationId: "op_123", skipped: "not-replayable" }),
        }),
      );
    },
  );

  it("skips a queued retry it loses the claim race for (updateMany matched zero PENDING rows)", async () => {
    // A concurrent worker already claimed the requeue row, so the conditional
    // claim matches nothing. The single-flight must skip it, never replaying the
    // original operation twice.
    mocks.findManyQueued.mockResolvedValue([makeQueuedOperation()]);
    mocks.updateManyOperation.mockResolvedValue({ count: 0 });

    await expect(processQueuedXeroOperationRetries({ limit: 5 }, CLUB_FORMAT_TEST)).resolves.toEqual({
      found: 1,
      processed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 1,
    });

    expect(mocks.retryXeroSyncOperation).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
  });
});
