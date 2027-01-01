import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    xeroSyncOperation: {
      findMany: vi.fn(),
    },
    member: {
      findMany: vi.fn(),
    },
    payment: {
      findMany: vi.fn(),
    },
    xeroObjectLink: {
      findMany: vi.fn(),
    },
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: mocks.prisma,
}));

import { getFailedXeroOperationOverview } from "@/lib/xero-admin-failures";

function makeOperation(overrides: Record<string, unknown>) {
  return {
    id: "op_default",
    direction: "OUTBOUND",
    entityType: "CONTACT",
    operationType: "CREATE",
    localModel: "Member",
    localId: "member_1",
    status: "FAILED",
    idempotencyKey: null,
    correlationKey: "member:member_1:contact:find-or-create:v1",
    attemptCount: 1,
    replayable: true,
    lastErrorCode: null,
    lastErrorMessage: null,
    requestPayload: null,
    responsePayload: null,
    xeroObjectType: null,
    xeroObjectId: null,
    xeroObjectNumber: null,
    xeroObjectUrl: null,
    createdByMemberId: null,
    startedAt: null,
    completedAt: null,
    createdAt: new Date("2026-04-26T00:00:00.000Z"),
    updatedAt: new Date("2026-04-26T00:00:00.000Z"),
    ...overrides,
  };
}

describe("getFailedXeroOperationOverview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prisma.member.findMany.mockResolvedValue([]);
    mocks.prisma.payment.findMany.mockResolvedValue([]);
    mocks.prisma.xeroObjectLink.findMany.mockResolvedValue([]);
  });

  it("MUTATION: counts a reversal resolved by hand that does not say whether its invoice was made, and not one that does or whose invoice is linked (ALP-1102)", async () => {
    const reversal = (id: string, over: Record<string, unknown> = {}) =>
      makeOperation({
        id, entityType: "INVOICE", localModel: "Payment", localId: "payment_1", queueType: "CARD_REFUND_REVERSAL_INVOICE", manuallyResolvedAt: new Date("2026-06-30T00:00:00.000Z"),
        requestPayload: { queueType: "CARD_REFUND_REVERSAL_INVOICE", bookingId: "booking_1", paymentId: "payment_1", closeTaskId: `close_${id}`, amountCents: 3_000, closedOn: "2026-06-29" }, ...over,
      });
    mocks.prisma.xeroSyncOperation.findMany.mockImplementation(async ({ where }: { where: { queueType?: string } }) =>
      where.queueType ? [reversal("unstated"), reversal("none", { responsePayload: { noReversalInvoiceMade: { at: "2026-06-30T00:00:00.000Z" } } }), reversal("linked")] : [],
    );
    mocks.prisma.xeroObjectLink.findMany.mockResolvedValue([{ metadata: { closeTaskId: "close_linked", amountCents: 3_000 } }]);
    expect(await getFailedXeroOperationOverview()).toMatchObject({ totalFailedRows: 0, activeFailedCount: 1, activeOperations: [] });
  });

  describe("a credit note an officer's Retry sent on a row of its own (ALP-1270)", () => {
    const at = (day: number) => new Date(Date.UTC(2026, 5, day));
    const note = (id: string, day: number, over: Record<string, unknown> = {}) =>
      makeOperation({ id, entityType: "CREDIT_NOTE", localModel: "Payment", localId: "payment_1", correlationKey: `note:${id}`, manuallyResolvedAt: null, createdAt: at(day), ...over });
    const first = note("first", 1, { lastErrorCode: "429" });
    const last = (over: Record<string, unknown> = {}) => note("last", 2, { lastErrorCode: "XERO_WRITE_UNANSWERED", requestPayload: { retryOfOperationId: "first" }, ...over });
    const linked = (metadata: object | null = null) => mocks.prisma.xeroObjectLink.findMany.mockImplementation(async ({ where }: { where: { xeroObjectType?: string } }) => (where.xeroObjectType === "CREDIT_NOTE" ? [{ xeroObjectId: "note-1", metadata }] : []));
    const active = async (...rows: Array<ReturnType<typeof makeOperation>>) => {
      const { matchesWhere } = await import("@/lib/__tests__/support/prisma-where");
      mocks.prisma.xeroSyncOperation.findMany.mockImplementation(async ({ where }: { where: { queueType?: string } }) => (where.queueType ? [] : rows.filter((row) => matchesWhere(row, where))));
      return (await getFailedXeroOperationOverview()).activeOperations.map((row) => row.id);
    };

    it("MUTATION: only its last send is to be dealt with", async () => {
      expect(await active(last(), first)).toEqual(["last"]);
    });
    it("MUTATION: once that is resolved, or a later one made the note, nothing is", async () => {
      expect(await active(last({ manuallyResolvedAt: at(3) }), first)).toEqual([]);
      linked();
      expect(await active(last({ status: "SUCCEEDED", lastErrorCode: null, xeroObjectId: "note-1" }), first)).toEqual([]);
      const third = note("third", 3, { status: "SUCCEEDED", xeroObjectId: "note-1", requestPayload: { retryOfOperationId: "last" } });
      expect(await active(third, last(), first)).toEqual([]);
    });
    it.each([["on a row of its own", {}], ["queued again under the same key", { correlationKey: "note:first", requestPayload: null }]])("MUTATION: a note a later send made %s settles the first only until Xero voids it", async (_which, over) => {
      const made = last({ status: "SUCCEEDED", lastErrorCode: null, xeroObjectId: "note-1", ...over });
      linked();
      expect(await active(made, first)).toEqual([]);
      linked({ status: "VOIDED" });
      expect(await active(made, first)).toEqual(["first"]);
    });
    it.each([["resolved", { manuallyResolvedAt: at(4) }], ["neither failed nor resolved", { status: "PARTIAL" }]])("MUTATION: another refund's Retry that made its note under this one's key settles nothing here, its own original being %s and so not in the list", async (_which, over) => {
      const other = note("other", 1, { lastErrorCode: "400", ...over });
      const othersRetry = note("others-retry", 2, { status: "SUCCEEDED", xeroObjectId: "note-1", correlationKey: "note:first", requestPayload: { retryOfOperationId: "other" } });
      linked();
      expect(await active(othersRetry, other, first)).toEqual(["first"]);
    });
    it("MUTATION: a first send that comes back with its note after its Retry was refused leaves nothing to deal with", async () => {
      linked();
      const back = note("first", 1, { status: "SUCCEEDED", xeroObjectId: "note-1", completedAt: at(3) });
      expect(await active(last({ lastErrorCode: "400" }), back)).toEqual([]);
    });
    it("MUTATION: a refund's note made earlier does not hide a refund that failed later and only shares its key; a change's own note, whose key is its alone, does", async () => {
      linked();
      const refund = { queueType: "REFUND_CREDIT_NOTE", requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000 }, correlationKey: "total:5000" };
      const made = { status: "SUCCEEDED", xeroObjectId: "note-1", completedAt: at(2) };
      const later = note("later", 3, { ...refund, lastErrorCode: "400" });
      expect(await active(later, note("earlier", 1, { ...refund, ...made }))).toEqual(["later"]);
      expect(await active(later, note("earlier", 1, { ...refund, ...made, completedAt: at(4) }))).toEqual([]);
      const change = { localModel: "BookingModification", localId: "edit_1", queueType: "MODIFICATION_CREDIT_NOTE", correlationKey: "edit:1" };
      expect(await active(note("later", 3, change), note("earlier", 1, { ...change, ...made }))).toEqual([]);
    });
    it("MUTATION: a Retry of a Retry whose rows are no longer in the list is traced back to the first, and a send under the first one's key settles it", async () => {
      linked();
      const gone = { status: "CANCELLED" };
      const second = note("second", 2, { ...gone, requestPayload: { retryOfOperationId: "first" } });
      const third = note("third", 3, { lastErrorCode: "400", requestPayload: { retryOfOperationId: "second" } });
      const again = note("again", 4, { status: "SUCCEEDED", xeroObjectId: "note-1", correlationKey: "note:first" });
      expect(await active(third, second, note("first", 1, gone))).toEqual(["third"]);
      expect(await active(again, third, second, note("first", 1, gone))).toEqual([]);
    });
    it("MUTATION: a change's account credit note and the old version's Retry of it are one failure, settled by either; a review task's share is another", async () => {
      const change = (id: string, day: number, name: string, over: Record<string, unknown> = {}, task = "") =>
        note(id, day, { localModel: "BookingModification", localId: "edit_1", queueType: null, requestPayload: { refundAmountCents: 3_000 }, correlationKey: `booking-mod:edit_1:${task}${name}:3000:v1`, lastErrorCode: "429", ...over });
      const queued = (over = {}) => change("queued", 1, "mod-account-credit-note", over);
      const retried = (over = {}) => change("retried", 2, "mod-unapplied-credit-note", over);
      expect(await active(retried(), queued())).toEqual(["retried"]);
      expect(await active(retried(), queued({ manuallyResolvedAt: at(4) }))).toEqual([]);
      linked();
      expect(await active(retried({ status: "SUCCEEDED", xeroObjectId: "note-1" }), queued())).toEqual([]);
      expect(await active(change("share", 3, "mod-unapplied-credit-note", {}, "review-task:t:"), retried(), queued({ manuallyResolvedAt: at(4) }))).toEqual(["share"]);
    });
    it("another refund's note on the same payment is still to be dealt with", async () => {
      expect(await active(note("other", 1, { lastErrorCode: "400" }), last({ manuallyResolvedAt: at(3) }), first)).toEqual(["other"]);
    });
  });

  it("counts only the latest unresolved root issue as active and marks repaired rows as legacy", async () => {
    const failedOperations = [
      makeOperation({
        id: "contact_failed",
        entityType: "CONTACT",
        operationType: "CREATE",
        localModel: "Member",
        localId: "member_contact",
        correlationKey: "member:member_contact:contact:find-or-create:v1",
        createdAt: new Date("2026-04-16T00:00:00.000Z"),
      }),
      makeOperation({
        id: "invoice_failed",
        entityType: "INVOICE",
        operationType: "WEBHOOK_RECONCILE",
        localModel: null,
        localId: null,
        correlationKey: "xero:webhook:INVOICE:UPDATE:invoice_1:2026-04-13T17:18:43.079",
        createdAt: new Date("2026-04-16T00:01:00.000Z"),
      }),
      makeOperation({
        id: "credit_failed_old",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "Payment",
        localId: "payment_1",
        correlationKey: "payment:payment_1:refund-credit-note:100:v1",
        createdAt: new Date("2026-04-16T00:02:00.000Z"),
      }),
      makeOperation({
        id: "credit_requeue_failed",
        entityType: "CREDIT_NOTE",
        operationType: "REQUEUE",
        localModel: "Payment",
        localId: "payment_1",
        correlationKey: "xero-operation:requeue:credit_failed_old",
        requestPayload: { originalOperationId: "credit_failed_old" },
        createdAt: new Date("2026-04-16T00:03:00.000Z"),
      }),
      makeOperation({
        id: "credit_failed_latest",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "Payment",
        localId: "payment_1",
        correlationKey: "payment:payment_1:refund-credit-note:100:v1",
        createdAt: new Date("2026-04-16T00:04:00.000Z"),
      }),
    ];

    mocks.prisma.xeroSyncOperation.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.status === "FAILED") {
        return failedOperations;
      }

      if (where?.status === "SUCCEEDED") {
        return [
          makeOperation({
            id: "contact_success",
            status: "SUCCEEDED",
            correlationKey: "member:member_contact:contact:find-or-create:v1",
            createdAt: new Date("2026-04-16T00:05:00.000Z"),
          }),
          makeOperation({
            id: "invoice_success",
            status: "SUCCEEDED",
            correlationKey: "xero:webhook:INVOICE:UPDATE:invoice_1:2026-04-13T17:18:43.079",
            createdAt: new Date("2026-04-16T00:06:00.000Z"),
          }),
        ];
      }

      if (where?.id?.in) {
        return failedOperations.filter((operation) => where.id.in.includes(operation.id));
      }

      return [];
    });

    mocks.prisma.member.findMany.mockResolvedValue([
      { id: "member_contact", xeroContactId: "xero_contact_1" },
    ]);

    const overview = await getFailedXeroOperationOverview();

    expect(overview.totalFailedRows).toBe(5);
    expect(overview.activeFailedCount).toBe(1);
    expect(overview.legacyFailedCount).toBe(4);
    expect(overview.activeOperations.map((operation) => operation.id)).toEqual([
      "credit_failed_latest",
    ]);
    expect(overview.resolutions.get("contact_failed")).toMatchObject({
      state: "REPAIRED",
    });
    expect(overview.resolutions.get("invoice_failed")).toMatchObject({
      state: "REPAIRED",
    });
    expect(overview.resolutions.get("credit_failed_old")).toMatchObject({
      state: "SUPERSEDED",
      representativeOperationId: "credit_failed_latest",
    });
    expect(overview.resolutions.get("credit_requeue_failed")).toMatchObject({
      state: "SUPERSEDED",
      representativeOperationId: "credit_failed_latest",
    });
    expect(overview.resolutions.get("credit_failed_latest")).toMatchObject({
      state: "ACTIVE",
    });
  });

  it("treats refund-credit-note failures as repaired once the local payment has the durable links", async () => {
    const failedOperations = [
      makeOperation({
        id: "credit_failed",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "Payment",
        localId: "payment_2",
        correlationKey: "payment:payment_2:refund-credit-note:2500:v1",
      }),
      makeOperation({
        id: "credit_failed_other_amount",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "Payment",
        localId: "payment_2",
        correlationKey: "payment:payment_2:refund-credit-note:100:v1",
        createdAt: new Date("2026-04-26T00:05:00.000Z"),
      }),
    ];

    mocks.prisma.xeroSyncOperation.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.status === "FAILED") {
        return failedOperations;
      }

      return [];
    });
    mocks.prisma.payment.findMany.mockResolvedValue([
      { id: "payment_2", xeroRefundCreditNoteId: "cn_123" },
    ]);
    mocks.prisma.xeroObjectLink.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.role === "REFUND_PAYMENT") {
        return [{ localId: "payment_2" }];
      }

      return [];
    });

    const overview = await getFailedXeroOperationOverview();

    expect(overview.activeFailedCount).toBe(0);
    expect(overview.legacyFailedCount).toBe(2);
    expect(overview.resolutions.get("credit_failed")).toMatchObject({
      state: "REPAIRED",
    });
    expect(overview.resolutions.get("credit_failed_other_amount")).toMatchObject({
      state: "REPAIRED",
    });
  });

  // #3827 review F2 (`INV-PAY-118`): the payment's pointer and refund payment
  // belong to its ONE refund note. A refund request's own note is a separate
  // document; its failure stays ACTIVE so the operations panel offers Retry.
  it.each([
    ["its payload", { requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundRequestId: "rr_1" } }],
    ["its key alone", { requestPayload: null }],
  ])("keeps a failed refund request's note active, named by %s", async (_label, overrides) => {
    mocks.prisma.xeroSyncOperation.findMany.mockImplementation(async ({ where }: any) =>
      where?.status === "FAILED"
        ? [
            makeOperation({
              id: "request_note_failed",
              entityType: "CREDIT_NOTE",
              operationType: "CREATE",
              localModel: "Payment",
              localId: "payment_3",
              correlationKey: "payment:payment_3:refund-request-credit-note:rr_1:v1",
              ...overrides,
            }),
          ]
        : []
    );
    mocks.prisma.payment.findMany.mockResolvedValue([
      { id: "payment_3", xeroRefundCreditNoteId: "cn_cancel" },
    ]);
    mocks.prisma.xeroObjectLink.findMany.mockImplementation(async ({ where }: any) =>
      where?.role === "REFUND_PAYMENT" ? [{ localId: "payment_3" }] : []
    );

    const overview = await getFailedXeroOperationOverview();

    expect(overview.activeFailedCount).toBe(1);
    expect(overview.resolutions.get("request_note_failed")).toMatchObject({ state: "ACTIVE" });
  });
});
