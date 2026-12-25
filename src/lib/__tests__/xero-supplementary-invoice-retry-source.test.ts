/**
 * ALP-1119 (`INV-PAY-183`): what a retry of a supplementary
 * invoice replays, and when it is refused. The rows are the ones the enqueue
 * and an officer's Retry write, and every `where` is applied to them. The same
 * retries driven through the real queue, worker and sender are in
 * `xero-supplementary-invoice-retry.realdb.test.ts`.
 */
import type { XeroSyncOperation } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  operations: [] as Record<string, unknown>[],
  links: [] as Record<string, unknown>[],
  changes: [] as Record<string, unknown>[],
  lateCaptureTask: null as { id: string } | null,
}));
vi.mock("@/lib/prisma", async () => {
  const { matchesWhere } = await import("./support/prisma-where");
  const many = (table: "operations" | "links") => async ({ where }: { where: Record<string, unknown> }) => db[table].filter((row) => matchesWhere(row, where));
  return {
    prisma: {
      xeroSyncOperation: { findMany: many("operations") },
      xeroObjectLink: { findMany: many("links") },
      bookingModification: { findUnique: async ({ where }: { where: { id: string } }) => db.changes.find((row) => row.id === where.id) ?? null },
      manualRefundTask: { findUnique: async () => db.lateCaptureTask },
    },
  };
});

import { primaryInvoiceGapPayload } from "@/lib/additional-capture-receipt-payload";
import { buildXeroSupplementaryInvoiceKey } from "@/lib/xero-supplementary-invoice-key";
import { SUPPLEMENTARY_INVOICE_CREATE_WHERE } from "@/lib/xero-supplementary-invoice-statuses";
import {
  findSupplementaryRetrySource,
  planSupplementaryInvoiceRetry,
  SECOND_ASK_AMOUNTS_LOST_REASON,
  secondAskMayBeRetried,
  supplementaryInvoiceRetryRefusal,
} from "@/lib/xero-supplementary-invoice-retry-source";

const BOOKING = "booking-1";
/** The change the combined invoice is anchored on ($50), and the other one it bills ($40). */
const FIRST = "edit-first";
const SECOND = "edit-second";
const QUEUED_AT = new Date("2026-06-20T00:00:00.000Z");

let minute = 0;
type Row = XeroSyncOperation;

function row(id: string, localId: string, cents: number, over: Partial<Row> = {}): Row {
  const localModel = over.localModel ?? "BookingModification";
  const stored = {
    id,
    direction: "OUTBOUND",
    entityType: "INVOICE",
    operationType: "CREATE",
    queueType: null,
    localModel,
    localId,
    status: "FAILED",
    correlationKey: buildXeroSupplementaryInvoiceKey({ localModel: localModel as "BookingModification", localId, priceDiffCents: cents, changeFeeCents: 0 }),
    requestPayload: null,
    xeroObjectId: null,
    replayable: true,
    manuallyResolvedAt: null,
    createdAt: new Date(QUEUED_AT.getTime() + ++minute * 60_000),
    ...over,
  } as unknown as Row;
  db.operations.push(stored as never);
  return stored;
}

const payload = (anchorId: string, cents: number, extra: Record<string, unknown> = {}) => ({
  queueType: SUPPLEMENTARY_INVOICE_CREATE_WHERE.queueType,
  bookingId: BOOKING,
  priceDiffCents: cents,
  changeFeeCents: 0,
  bookingModificationId: anchorId,
  recordPayment: true,
  ...extra,
});

/** The row the enqueue wrote for one change's own invoice. */
const queued = (id: string, anchorId: string, cents: number, over: Partial<Row> = {}, extra: Record<string, unknown> = {}) =>
  row(id, anchorId, cents, { queueType: SUPPLEMENTARY_INVOICE_CREATE_WHERE.queueType, requestPayload: payload(anchorId, cents, extra) as never, ...over });
/** The row the enqueue wrote for the combined $90.00 invoice. */
const combined = (over: Partial<Row> = {}, extra: Record<string, unknown> = {}) =>
  queued("queued", FIRST, 9_000, over, { ...primaryInvoiceGapPayload({ coveredCaptures: [{ paymentIntentId: "pi_90", cents: 9_000 }], billedChangeIds: [FIRST, SECOND] }), ...extra });
/** The new row an officer's Retry ran on: its key, and only the body it sent. */
const attempt = (id: string, anchorId: string, cents: number, over: Partial<Row> = {}) =>
  row(id, anchorId, cents, { requestPayload: { invoices: [{ type: "ACCREC" }] } as never, ...over });

const link = (localId: string, metadata: unknown = null, over: Record<string, unknown> = {}) =>
  db.links.push({ localModel: "BookingModification", localId, xeroObjectType: "INVOICE", role: "SUPPLEMENTARY_INVOICE", active: true, metadata, ...over });

async function refusal(operation: Row): Promise<string> {
  const plan = await planSupplementaryInvoiceRetry(operation);
  expect(plan?.kind).toBe("refused");
  return plan?.kind === "refused" ? plan.reason : "";
}
async function replayedCents(operation: Row): Promise<number> {
  const plan = await planSupplementaryInvoiceRetry(operation);
  expect(plan?.kind).toBe("replay");
  return plan?.kind === "replay" ? plan.source.payload.priceDiffCents + plan.source.payload.changeFeeCents : 0;
}

beforeEach(() => {
  minute = 0;
  db.operations = [];
  db.links = [];
  db.changes = [
    { id: FIRST, priceDiffCents: 5_000, changeFeeCents: 0 },
    { id: SECOND, priceDiffCents: 4_000, changeFeeCents: 0 },
  ];
  db.lateCaptureTask = null;
});

describe("the request a retry replays", () => {
  it("MUTATION: the third, fourth and fifth attempts all bill the $90.00 first queued, and its card payment", async () => {
    const queuedRow = combined();
    const attempts = ["second", "third", "fourth"].map((id) => attempt(id, FIRST, 9_000));
    for (const failed of [queuedRow, ...attempts]) {
      const plan = await planSupplementaryInvoiceRetry(failed);
      expect(plan).toMatchObject({ kind: "replay", source: { row: { id: "queued" }, recordPayment: true, payload: { priceDiffCents: 9_000 } } });
    }
  });

  it("rebuilds only a legacy row: its own change's key and no queued request, or no key at all", async () => {
    await expect(planSupplementaryInvoiceRetry(attempt("legacy", FIRST, 5_000))).resolves.toEqual({ kind: "rebuild" });
    db.operations = [];
    await expect(planSupplementaryInvoiceRetry(attempt("unkeyed", FIRST, 5_000, { correlationKey: null }))).resolves.toEqual({ kind: "rebuild" });
  });

  it("MUTATION: refuses a key for another amount than its change's when the request is gone, instead of billing the change's $50.00", async () => {
    await expect(refusal(attempt("orphan", FIRST, 9_000))).resolves.toContain("different amount from the booking change");
  });

  it("MUTATION: two queued rows sharing a key replay the newest, and record no payment once either was set unpaid", async () => {
    combined({ id: "older" }, { recordPayment: false });
    combined({ id: "newer" });
    const plan = await planSupplementaryInvoiceRetry(attempt("retried", FIRST, 9_000));
    expect(plan).toMatchObject({ kind: "replay", source: { row: { id: "newer" }, recordPayment: false } });
  });

  it("MUTATION: a combined invoice set unpaid at its send stays unpaid on every later attempt", async () => {
    combined({}, { recordPayment: false });
    await expect(findSupplementaryRetrySource(attempt("retried", FIRST, 9_000))).resolves.toMatchObject({ recordPayment: false });
  });

  it("MUTATION: a cancelled row sharing the key is passed over for the one that stands", async () => {
    combined({ id: "stands" });
    combined({ id: "cancelled", status: "CANCELLED" }, { recordPayment: false });
    await expect(findSupplementaryRetrySource(attempt("retried", FIRST, 9_000))).resolves.toMatchObject({ row: { id: "stands" }, recordPayment: true });
  });

  it("is not asked of another document", async () => {
    for (const over of [{ entityType: "CREDIT_NOTE" }, { operationType: "UPDATE" }, { localModel: "Payment" }, { queueType: "KEPT_LATE_CAPTURE_INVOICE" }] as Partial<Row>[]) {
      const other = attempt("other", FIRST, 5_000, over);
      await expect(planSupplementaryInvoiceRetry(other)).resolves.toBeNull();
      await expect(findSupplementaryRetrySource(other)).resolves.toBeNull();
      await expect(supplementaryInvoiceRetryRefusal(other)).resolves.toBeNull();
    }
  });
});

describe("a retry that could bill part of the money, or bill it twice, is refused in plain words", () => {
  it.each([
    ["the booking change it is recorded against", FIRST],
    ["another change the combined invoice bills", SECOND],
  ])("MUTATION: while another invoice for %s is on its way", async (_which, changeId) => {
    const operation = combined();
    queued("sending", changeId, 4_000, { status: "RUNNING" });
    await expect(refusal(operation)).resolves.toContain("already on its way (operation sending)");
  });

  it.each([
    ["the booking change it is recorded against", FIRST],
    ["another change the combined invoice bills", SECOND],
  ])("MUTATION: while an invoice for %s is live in Xero, and not once it is voided", async (_which, changeId) => {
    combined();
    const retried = attempt("retried", FIRST, 9_000);
    link(changeId);
    await expect(refusal(retried)).resolves.toContain("already in Xero");
    db.links = [];
    link(changeId, { status: "VOIDED" });
    await expect(replayedCents(retried)).resolves.toBe(9_000);
  });

  it("MUTATION: once another attempt was marked as made by hand", async () => {
    combined();
    const retried = attempt("retried", FIRST, 9_000);
    attempt("by-hand", FIRST, 9_000, { manuallyResolvedAt: new Date("2026-06-25T00:00:00.000Z") });
    await expect(refusal(retried)).resolves.toContain("already marked as made by hand in Xero (operation by-hand)");
  });

  it("MUTATION: once the queued row itself was, but not for a hand-made invoice older than this one's request", async () => {
    combined({ manuallyResolvedAt: new Date("2026-06-19T00:00:00.000Z") });
    await expect(refusal(attempt("retried", FIRST, 9_000))).resolves.toContain("(operation queued)");
    db.operations = [];
    queued("earlier", FIRST, 2_000, { manuallyResolvedAt: new Date("2026-06-19T00:00:00.000Z") });
    combined();
    await expect(replayedCents(attempt("retried", FIRST, 9_000))).resolves.toBe(9_000);
  });

  it.each([
    ["went PARTIAL", { status: "PARTIAL" }],
    ["succeeded", { status: "SUCCEEDED", xeroObjectId: "invoice-90" }],
  ] as [string, Partial<Row>][])("MUTATION: once an attempt with the same key %s, though its link is gone", async (_how, over) => {
    combined();
    attempt("sent", FIRST, 9_000, over);
    await expect(refusal(attempt("retried", FIRST, 9_000))).resolves.toContain("already reached Xero on an earlier attempt (operation sent)");
  });

  it("not for a row that succeeded by raising nothing", async () => {
    combined();
    attempt("nothing", FIRST, 9_000, { status: "SUCCEEDED" });
    await expect(replayedCents(attempt("retried", FIRST, 9_000))).resolves.toBe(9_000);
  });

  it.each(["CANCELLED", "SKIPPED", "SUCCEEDED"])("MUTATION: once its queued request was withdrawn (%s)", async (status) => {
    combined({ status: status as never });
    await expect(refusal(attempt("retried", FIRST, 9_000))).resolves.toContain("was withdrawn");
  });

  it("MUTATION: the $50.00 attempt the fault left behind names the attempt that bills $90.00, the one the list still offers", async () => {
    combined();
    attempt("offered", FIRST, 9_000);
    await expect(refusal(attempt("fifty", FIRST, 5_000))).resolves.toContain("Retry operation offered instead");
  });

  it("MUTATION: names the queued row where no later attempt is open", async () => {
    combined();
    attempt("closed", FIRST, 9_000, { status: "CANCELLED" });
    await expect(refusal(attempt("fifty", FIRST, 5_000))).resolves.toContain("Retry operation queued instead");
  });

  // #4274: a later share queues the change's new total beside a failed request for the first one.
  it("MUTATION: a $30.00 request is refused, naming the newer one for the change's new $50.00 total, which is replayed", async () => {
    const thirty = queued("thirty", FIRST, 3_000);
    const retriedThirty = attempt("retried-thirty", FIRST, 3_000);
    const fifty = queued("fifty", FIRST, 5_000);
    await expect(refusal(thirty)).resolves.toContain("Retry operation fifty instead");
    await expect(refusal(retriedThirty)).resolves.toContain("Retry operation fifty instead");
    await expect(replayedCents(fifty)).resolves.toBe(5_000);
  });

  it("MUTATION: never sends the officer to a row marked non-replayable", async () => {
    const thirty = queued("thirty", FIRST, 3_000);
    const fifty = queued("fifty", FIRST, 5_000);
    const retriedFifty = attempt("retried-fifty", FIRST, 5_000);
    await expect(refusal(thirty)).resolves.toContain("Retry operation retried-fifty instead");
    // The list offers only the newest attempt, so an older one is never named in its place.
    for (const marked of [retriedFifty, fifty]) {
      Object.assign(marked, { replayable: false });
      const reason = await refusal(thirty);
      expect(reason).toContain(`operation ${marked.id}, which does, was marked non-replayable`);
      expect(reason).toContain("raise the invoice by hand in Xero");
      Object.assign(marked, { replayable: true });
    }
  });

  it("MUTATION: a later attempt is refused once the $90.00 request it leads back to was marked non-replayable", async () => {
    const queuedRow = combined();
    const retried = attempt("retried", FIRST, 9_000);
    await expect(replayedCents(retried)).resolves.toBe(9_000);
    Object.assign(queuedRow, { replayable: false });
    await expect(refusal(retried)).resolves.toContain("marked non-replayable, so there is nothing to retry");
  });

  it.each([
    ["the queued row", "queued"],
    ["a later attempt at it", "ninety-again"],
  ])("MUTATION: never sends the officer to a $90.00 request made by hand before this attempt, marked on %s", async (_which, markedId) => {
    const rows = [combined(), attempt("ninety-again", FIRST, 9_000)];
    const markedAt = new Date(QUEUED_AT.getTime() + 10 * 60_000);
    Object.assign(rows.find(({ id }) => id === markedId)!, { manuallyResolvedAt: markedAt });
    const fifty = attempt("fifty", FIRST, 5_000, { createdAt: new Date(markedAt.getTime() + 60_000) });
    await expect(refusal(fifty)).resolves.toContain(`already marked as made by hand in Xero (operation ${markedId})`);
  });

  it("MUTATION: that $50.00 attempt is refused, too, once the $90.00 request was withdrawn", async () => {
    combined({ status: "CANCELLED" });
    await expect(refusal(attempt("fifty", FIRST, 5_000))).resolves.toContain("was withdrawn");
  });

  it("MUTATION: one change's own invoice is not rebuilt from the change once every queued request for it was withdrawn", async () => {
    queued("cancelled", FIRST, 5_000, { status: "CANCELLED" });
    await expect(refusal(attempt("retried", FIRST, 5_000))).resolves.toContain("was withdrawn");
  });
});

describe("a second ask for one review share", () => {
  const TASK = "task-1";
  const share = (id: string, over: Partial<Row> = {}) =>
    row(id, TASK, 3_000, { localModel: "ManualRefundTask", queueType: SUPPLEMENTARY_INVOICE_CREATE_WHERE.queueType, requestPayload: payload(FIRST, 3_000, { shortfallReviewTaskId: TASK }) as never, ...over });
  const retriedShare = (id: string, over: Partial<Row> = {}) => attempt(id, TASK, 3_000, { localModel: "ManualRefundTask", ...over });

  it("MUTATION: a later attempt is offered, and replays the share's own $30.00", async () => {
    share("queued-share");
    const retried = retriedShare("retried-share");
    expect(secondAskMayBeRetried(retried)).toBe(true);
    await expect(planSupplementaryInvoiceRetry(retried)).resolves.toMatchObject({
      kind: "replay",
      source: { row: { id: "queued-share" }, payload: { priceDiffCents: 3_000, shortfallReviewTaskId: TASK, bookingModificationId: FIRST } },
    });
  });

  it("MUTATION: is never rebuilt where its request is gone or incomplete", async () => {
    await expect(refusal(retriedShare("orphan-share"))).resolves.toBe(SECOND_ASK_AMOUNTS_LOST_REASON);
    const incomplete = share("incomplete", { requestPayload: payload(FIRST, 3_000) as never });
    expect(secondAskMayBeRetried(incomplete)).toBe(false);
    await expect(refusal(incomplete)).resolves.toBe(SECOND_ASK_AMOUNTS_LOST_REASON);
  });

  it("MUTATION: a row whose key does not name its share is not offered", () => {
    expect(secondAskMayBeRetried(retriedShare("unkeyed", { correlationKey: null }))).toBe(false);
    expect(secondAskMayBeRetried(retriedShare("foreign", { correlationKey: "supplementary-invoice:other" }))).toBe(false);
  });
});

describe("what the Retry button answers at once", () => {
  it("the refusal, and nothing for a retry that may run", async () => {
    const operation = combined();
    await expect(supplementaryInvoiceRetryRefusal(operation)).resolves.toBeNull();
    link(SECOND);
    await expect(supplementaryInvoiceRetryRefusal(operation)).resolves.toContain("already in Xero");
  });

  it("MUTATION: never refuses a PARTIAL row, which only records its invoice's payment", async () => {
    combined();
    link(FIRST);
    await expect(supplementaryInvoiceRetryRefusal(attempt("partial", FIRST, 9_000, { status: "PARTIAL" }))).resolves.toBeNull();
  });

  it("MUTATION: leaves a late card payment's own change invoice to its own refusal, which says what to record by hand", async () => {
    const operation = queued("late", FIRST, 5_000, {}, { paymentIntentId: "pi_late" });
    link(FIRST);
    db.lateCaptureTask = { id: "task-late" };
    await expect(supplementaryInvoiceRetryRefusal(operation)).resolves.toBeNull();
  });

  it("MUTATION: refuses a late card payment's change invoice for every other reason, such as another invoice on its way", async () => {
    const operation = queued("late", FIRST, 5_000, {}, { paymentIntentId: "pi_late" });
    queued("seventy", FIRST, 7_000, { status: "RUNNING" });
    db.lateCaptureTask = { id: "task-late" };
    await expect(supplementaryInvoiceRetryRefusal(operation)).resolves.toContain("already on its way (operation seventy)");
  });
});
