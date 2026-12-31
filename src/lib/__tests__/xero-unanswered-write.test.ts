import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));
vi.mock("@/lib/prisma", async () => {
  const { matchesWhere } = await import("@/lib/__tests__/support/prisma-where");
  const matching = (where: Record<string, unknown>) => db.rows.filter((row) => matchesWhere(row, where));
  return {
    prisma: {
      xeroSyncOperation: {
        findFirst: async ({ where }: { where: Record<string, unknown> }) => matching(where)[0] ?? null,
        findUnique: async ({ where }: { where: Record<string, unknown> }) => matching(where)[0] ?? null,
        findMany: async ({ where }: { where: Record<string, unknown> }) => matching(where),
      },
    },
  };
});

import { isXeroAppliedCreditOperationBusyError } from "@/lib/xero-applied-credit-operation-serialization";
import { XERO_REQUEUE_OPERATION_TYPE } from "@/lib/xero-hardening-shared";
import { ENDED_WITHOUT_AN_ANSWER_CODES, XERO_REFUND_NOTE_AWAITING_RESOLVE_CODE, XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { XERO_OUTBOX_SUBSCRIPTION_INVOICE_TYPE, XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { buildXeroOperationRequeueCorrelationKey } from "@/lib/xero-requeue-key";
import { assertNoUnansweredRefundNote, findResolvedUnansweredCreate, findUnansweredCreateHolding, findUnansweredRefundNote, isUnansweredXeroCreate, unansweredCreateRetryRefusal, unansweredInvoiceResolveRefusal } from "@/lib/xero-unanswered-write";

type Row = Parameters<typeof findUnansweredCreateHolding>[0] & Parameters<typeof isUnansweredXeroCreate>[0];

/** ALP-1198 (`INV-INT-058`): what holds a document back after a create Xero never answered, and what lets it go. */
describe("a create Xero never answered (ALP-1198)", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 5, 10, 0, minute));
  const row = (id: string, over: Record<string, unknown> = {}) =>
    ({
      id, direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", queueType: "BOOKING_INVOICE", localModel: "Payment", localId: "payment_1",
      status: "PENDING", correlationKey: "booking-invoice:1", lastErrorCode: null, manuallyResolvedAt: null, xeroObjectId: null, requestPayload: null,
      createdAt: at(0), completedAt: null, ...over,
    }) as unknown as Row & Record<string, unknown>;
  const unanswered = (id: string, over: Record<string, unknown> = {}) =>
    row(id, { status: "FAILED", lastErrorCode: XERO_WRITE_UNANSWERED_ERROR_CODE, completedAt: at(1), ...over });
  const NOTE = { entityType: "CREDIT_NOTE", queueType: "REFUND_CREDIT_NOTE", requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5000 } };
  const requeueOf = (id: string, over: Record<string, unknown> = {}) =>
    row(`requeue_${id}`, { operationType: XERO_REQUEUE_OPERATION_TYPE, queueType: null, correlationKey: buildXeroOperationRequeueCorrelationKey(id), status: "SUCCEEDED", createdAt: at(5), completedAt: at(6), ...over });
  const copy = row("copy", { createdAt: at(10) });
  beforeEach(() => { db.rows = []; });

  it.each([
    ["a booking invoice", {}],
    ["a group invoice", { queueType: "GROUP_SETTLEMENT_INVOICE", localModel: "GroupBookingSettlement", localId: "settle_1", correlationKey: "group:1" }],
    ["an account credit note", { entityType: "CREDIT_NOTE", queueType: "ACCOUNT_CREDIT_NOTE", correlationKey: "note:1" }],
    ["an allocation", { entityType: "ALLOCATION", operationType: "ALLOCATE", queueType: "APPLIED_CREDIT_ALLOCATION", correlationKey: "allocation:1" }],
  ])("MUTATION: holds a later copy of %s", async (_which, over) => {
    const later = row("copy", { ...over, createdAt: at(10) });
    db.rows = [unanswered("first", over), later];
    expect(await findUnansweredCreateHolding(later)).toEqual({ id: "first", sameDocument: true, refundNoteOf: null });
  });

  it.each([
    ["an update, which makes nothing new", { operationType: "UPDATE" }],
    ["a joining fee invoice, which looks in Xero first", { queueType: "ENTRANCE_FEE_INVOICE", correlationKey: "fee:1" }],
    ["a subscription invoice, which looks in Xero first", { queueType: XERO_OUTBOX_SUBSCRIPTION_INVOICE_TYPE }],
    ["an extra invoice, which has its own gate", { queueType: XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE }],
  ])("MUTATION: does not hold %s", async (_which, over) => {
    db.rows = [unanswered("first", over)];
    expect(await findUnansweredCreateHolding(row("copy", over))).toBeNull();
    expect(isUnansweredXeroCreate(unanswered("first", over))).toBe(false);
  });

  it.each(ENDED_WITHOUT_AN_ANSWER_CODES)("MUTATION: %s holds a copy, keeps out of Retry all and, once resolved, stands for a later copy (ALP-1270)", async (lastErrorCode) => {
    const first = unanswered("first", { lastErrorCode });
    db.rows = [first];
    expect(isUnansweredXeroCreate(first)).toBe(true);
    expect(await findUnansweredCreateHolding(copy)).toMatchObject({ id: "first" });
    expect(await unansweredCreateRetryRefusal(first as never, { unattended: true })).toContain("Retry all never sends it again");
    const note = { entityType: "CREDIT_NOTE", queueType: "ACCOUNT_CREDIT_NOTE", correlationKey: "note:1" };
    db.rows = [unanswered("first", { ...note, lastErrorCode, manuallyResolvedAt: at(8) })];
    expect(await findResolvedUnansweredCreate(row("copy", { ...note, createdAt: at(10) }))).toMatchObject({ id: "first" });
  });

  it.each(["GroupBookingSettlement", "Member", "MembershipSubscriptionCharge"])("MUTATION: Resolve is refused on a %s invoice while Retry can settle it, and allowed once it is marked non-replayable (ALP-1270)", (localModel) => {
    const held = { ...unanswered("first", { localModel, queueType: null, lastErrorCode: "ORPHANED_STALE_RUNNING" }), localModel, entityType: "INVOICE", xeroObjectId: null };
    expect(unansweredInvoiceResolveRefusal({ ...held, replayable: true })).toContain("cannot be marked resolved");
    expect(unansweredInvoiceResolveRefusal({ ...held, replayable: false })).toBeNull();
  });

  it("MUTATION: a booking invoice whose row names what Xero made holds no copy and may go with Retry all, once the document itself is what failed (ALP-1270)", async () => {
    const named = { xeroObjectId: "inv-1", requestPayload: { invoiceNamedByApp: true } };
    const first = unanswered("first", named);
    db.rows = [first];
    expect(await findUnansweredCreateHolding(copy)).toBeNull();
    expect(await unansweredCreateRetryRefusal(first as never, { unattended: true })).toBeNull();
    // An id with no mark is another writer's, and a PARTIAL row's payment is still in doubt.
    db.rows = [unanswered("first", { xeroObjectId: "inv-1" })];
    expect(await findUnansweredCreateHolding(copy)).toMatchObject({ id: "first" });
    const partial = unanswered("first", { ...named, status: "PARTIAL" });
    db.rows = [partial];
    expect(await unansweredCreateRetryRefusal(partial as never, { unattended: true })).toContain("Retry all never sends it again");
  });

  it.each([
    ["the document is another one", unanswered("first", { correlationKey: "booking-invoice:2" })],
    ["Xero refused the earlier create", unanswered("first", { lastErrorCode: "400" })],
    ["an officer resolved the earlier create", unanswered("first", { manuallyResolvedAt: at(8) })],
    ["the earlier create is running again", unanswered("first", { status: "RUNNING" })],
  ])("holds nothing when %s", async (_which, first) => {
    db.rows = [first];
    expect(await findUnansweredCreateHolding(copy)).toBeNull();
  });

  it("MUTATION: is settled by a run of the same document that came later, never by one that came before", async () => {
    db.rows = [unanswered("first"), row("later", { status: "SUCCEEDED", createdAt: at(5), completedAt: at(6) })];
    expect(await findUnansweredCreateHolding(copy)).toBeNull();
    db.rows = [row("earlier", { status: "SUCCEEDED", completedAt: at(0) }), unanswered("first")];
    expect(await findUnansweredCreateHolding(copy)).toMatchObject({ id: "first" });
  });

  it("MUTATION: is settled by an officer's retry that succeeded since, not by one that is queued, failed, came before or was pressed before it was sent", async () => {
    db.rows = [unanswered("first"), requeueOf("first")];
    expect(await findUnansweredCreateHolding(copy)).toBeNull();
    for (const over of [{ status: "PENDING", completedAt: null }, { status: "FAILED" }, { completedAt: at(0) }, { createdAt: at(-1) }]) {
      db.rows = [unanswered("first"), requeueOf("first", over)];
      expect(await findUnansweredCreateHolding(copy)).toMatchObject({ id: "first" });
    }
  });

  it("MUTATION: a payment's refund notes hold each other, whatever their keys, and say whether it is the same note", async () => {
    db.rows = [unanswered("first", { ...NOTE, correlationKey: "note:1" })];
    expect(await findUnansweredCreateHolding(row("other", { ...NOTE, correlationKey: "note:2" }))).toEqual({ id: "first", sameDocument: false, refundNoteOf: "payment_1" });
    expect(await findUnansweredCreateHolding(db.rows[0] as Row)).toMatchObject({ sameDocument: true });
    expect(await findUnansweredCreateHolding(row("elsewhere", { ...NOTE, localId: "payment_2" }))).toBeNull();
  });

  it("MUTATION: a group settlement's invoices hold each other, whatever their keys, until the earlier one is settled", async () => {
    const GROUP = { queueType: "GROUP_SETTLEMENT_INVOICE", localModel: "GroupBookingSettlement", localId: "settle_1" };
    const next = row("next", { ...GROUP, correlationKey: "group:2", createdAt: at(10) });
    db.rows = [unanswered("first", { ...GROUP, correlationKey: "group:1" })];
    expect(await findUnansweredCreateHolding(next)).toEqual({ id: "first", sameDocument: false, refundNoteOf: null });
    expect(await findUnansweredCreateHolding(row("elsewhere", { ...GROUP, localId: "settle_2", correlationKey: "group:3" }))).toBeNull();
    // An officer found nothing in Xero and retried it: it finds itself replaced, raises nothing and ends SUCCEEDED.
    db.rows = [row("first", { ...GROUP, correlationKey: "group:1", status: "SUCCEEDED", completedAt: at(12) })];
    expect(await findUnansweredCreateHolding(next)).toBeNull();
  });

  it("MUTATION: a refund note Xero made, whose later step went unanswered, holds nothing; nor does an account credit note", async () => {
    db.rows = [unanswered("made", { ...NOTE, xeroObjectId: "note-in-xero" })];
    expect(await findUnansweredRefundNote("payment_1")).toBeNull();
    db.rows = [unanswered("credit", { ...NOTE, queueType: null, requestPayload: { queueType: "ACCOUNT_CREDIT_NOTE", refundAmountCents: 5000 } })];
    expect(await findUnansweredRefundNote("payment_1")).toBeNull();
  });

  it("MUTATION: a refund note about to be sized waits for the unanswered one, spaced out, but an officer's retry of that one goes on", async () => {
    const running = { status: "RUNNING", completedAt: null };
    db.rows = [unanswered("first", NOTE), row("second", { ...NOTE, status: "FAILED", correlationKey: "note:2" }), requeueOf("first", running), requeueOf("second", running)];
    for (const requeue of [undefined, "requeue_second"]) {
      const refused = await assertNoUnansweredRefundNote("payment_1", requeue).catch((error: unknown) => error);
      expect(isXeroAppliedCreditOperationBusyError(refused)).toBe(true);
      expect(refused).toMatchObject({ waitCode: XERO_REFUND_NOTE_AWAITING_RESOLVE_CODE, message: expect.stringContaining("first") });
    }
    await expect(assertNoUnansweredRefundNote("payment_1", "requeue_first")).resolves.toBeUndefined();
    await expect(assertNoUnansweredRefundNote("payment_2")).resolves.toBeUndefined();
  });
});
