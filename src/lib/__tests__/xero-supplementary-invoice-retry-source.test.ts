/**
 * ALP-1119 (`INV-PAY-183`): what a retry of a supplementary
 * invoice replays, and when it is refused. The rows are the ones the enqueue
 * and an officer's Retry write, and every `where` is applied to them. The same
 * retries driven through the real queue, worker and sender are in
 * `xero-supplementary-invoice-retry.realdb.test.ts`.
 */
import type { XeroSyncOperation } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  operations: [] as Record<string, unknown>[],
  links: [] as Record<string, unknown>[],
  changes: [] as Record<string, unknown>[],
  lateCaptureTask: null as { id: string; reviewContext?: unknown } | null,
  /** The settled shares of the booking's changes. */
  shares: [] as { id: string; reviewContext: unknown }[],
}));
vi.mock("@/lib/prisma", async () => {
  const { matchesWhere } = await import("./support/prisma-where");
  const many = (table: "operations" | "links") => async ({ where }: { where: Record<string, unknown> }) => db[table].filter((row) => matchesWhere(row, where));
  return {
    prisma: {
      xeroSyncOperation: {
        findMany: many("operations"),
        findFirst: async (query: { where: Record<string, unknown> }) => (await many("operations")(query))[0] ?? null,
      },
      xeroObjectLink: { findMany: many("links") },
      bookingModification: {
        findUnique: async ({ where }: { where: { id: string } }) => db.changes.find((row) => row.id === where.id) ?? null,
        // Every change of the booking, whichever of them was asked about: all of these are one booking's.
        findMany: async ({ where }: { where: { booking: { modifications: { some: { id: { in: string[] } } } } } }) =>
          db.changes.some((row) => where.booking.modifications.some.id.in.includes(row.id as string)) ? db.changes : [],
      },
      manualRefundTask: { findUnique: async () => db.lateCaptureTask, findMany: async () => db.shares },
      paymentTransaction: { findMany: async () => [] },
    },
  };
});

import { primaryInvoiceGapPayload } from "@/lib/additional-capture-receipt-payload";
import { buildXeroSupplementaryInvoiceKey } from "@/lib/xero-supplementary-invoice-key";
import { XERO_ORPHANED_STALE_RUNNING_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { SECOND_ASK_AMOUNTS_LOST_REASON } from "@/lib/xero-supplementary-invoice-refusals";
import { SUPPLEMENTARY_INVOICE_CREATE_WHERE } from "@/lib/xero-supplementary-invoice-statuses";
import {
  findSupplementaryRetrySource,
  planSupplementaryInvoiceRetry,
  secondAskMayBeRetried,
  sourceLeavesCardPaymentOut,
  supplementaryInvoiceRetryRefusal,
} from "@/lib/xero-supplementary-invoice-retry-source";

const BOOKING = "booking-1";
const CARD = "If the member has already paid this charge by card and has not been refunded, do not ask them to pay it again.";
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
    // ALP-1154: Xero refused it. One left unanswered is asked about on its own.
    responsePayload: { response: { statusCode: 400 } },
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

/** What a settled share's review says of the change it belongs to. */
const shareContext = (bookingModificationId: string) => ({
  version: 1, guestMemberId: null, bookingCheckIn: "2026-08-01", bookingCheckOut: "2026-08-03", bookingModificationId,
  occurrence: { bookingId: BOOKING, bookingGuestId: "guest-1", cause: "NO_STORED_NIGHT_PRICES", surrenderedNightDates: [], addedNightDates: ["2026-08-02"], storedEvidence: { guestTotalCents: null, nightPrices: [] } },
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
  db.shares = [];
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
    await expect(planSupplementaryInvoiceRetry(attempt("legacy", FIRST, 5_000))).resolves.toEqual({ kind: "rebuild", repeats: null });
    db.operations = [];
    await expect(planSupplementaryInvoiceRetry(attempt("unkeyed", FIRST, 5_000, { correlationKey: null }))).resolves.toEqual({ kind: "rebuild", repeats: null });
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

  it("MUTATION: once a combined invoice for the change, or one of a combined invoice's own changes, was made by hand (ALP-1179)", async () => {
    const byHand = { manuallyResolvedAt: new Date("2026-06-25T00:00:00.000Z") };
    combined(byHand);
    const forty = queued("other", SECOND, 4_000);
    await expect(refusal(forty)).resolves.toContain("already marked as made by hand in Xero (operation queued)");
    db.operations = [];
    const ninety = combined();
    queued("other", SECOND, 4_000, byHand);
    const reason = await refusal(ninety);
    expect(reason).toContain("already marked as made by hand in Xero (operation other)");
    expect(reason).toContain("may cover only part of it");
  });

  it("MUTATION: but not once another change of the booking, which this one does not bill, was (ALP-1179)", async () => {
    queued("first", FIRST, 5_000, { manuallyResolvedAt: new Date("2026-06-25T00:00:00.000Z") });
    await expect(replayedCents(queued("other", SECOND, 4_000))).resolves.toBe(4_000);
  });

  it("MUTATION: once the queued row itself was, and an invoice made by hand before this one's request is an earlier part of it (ALP-1258)", async () => {
    combined({ manuallyResolvedAt: new Date("2026-06-19T00:00:00.000Z") });
    await expect(refusal(attempt("retried", FIRST, 9_000))).resolves.toContain("(operation queued)");
    db.operations = [];
    queued("earlier", FIRST, 2_000, { manuallyResolvedAt: new Date("2026-06-19T00:00:00.000Z") });
    combined();
    const reason = await refusal(attempt("retried", FIRST, 9_000));
    expect(reason).toMatch(/^An officer marked an earlier Xero invoice .*\(operation earlier\)/);
    expect(reason).toContain("may cover only part of it");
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
    attempt("closed", FIRST, 9_000, { status: "SKIPPED" });
    await expect(refusal(attempt("fifty", FIRST, 5_000))).resolves.toContain("Retry operation queued instead");
  });

  it("names a cancelled attempt that holds the invoice it built: nothing on it says that was never sent (ALP-1154, item 4)", async () => {
    combined();
    attempt("closed", FIRST, 9_000, { status: "CANCELLED" });
    await expect(refusal(attempt("fifty", FIRST, 5_000))).resolves.toMatch(/never answered.*\(operation closed\)/);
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
      expect(reason).toContain(`Operation ${marked.id}, which bills more, was marked non-replayable`);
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

// A share that settles later queues the change's new, larger total under its own key.
describe("a larger request for the same change", () => {
  const fifty = (over: Partial<Row> = {}, extra: Record<string, unknown> = {}) => queued("fifty", FIRST, 5_000, over, extra);
  const ninety = (over: Partial<Row> = {}, extra: Record<string, unknown> = {}) => queued("ninety", FIRST, 9_000, over, extra);
  const SENT = { status: "SUCCEEDED", xeroObjectId: "invoice-90" } as Partial<Row>;

  it.each([
    ["sent on its queued row", () => ninety(SENT), "ninety"],
    ["left PARTIAL on its queued row", () => ninety({ status: "PARTIAL" }), "ninety"],
    ["sent on a retry, its queued row still FAILED", () => [ninety(), attempt("ninety-again", FIRST, 9_000, SENT)], "ninety-again"],
    ["sent on a retry, a later retry FAILED", () => [ninety(), attempt("ninety-again", FIRST, 9_000, SENT), attempt("ninety-last", FIRST, 9_000)], "ninety-again"],
  ])("MUTATION: %s and then voided: the $50.00 is never sent in its place", async (_how, larger, id) => {
    const retried = fifty();
    larger();
    link(FIRST, { status: "VOIDED" });
    await expect(refusal(retried)).resolves.toContain(`A larger Xero invoice for this booking change was already sent (operation ${id})`);
  });

  it("MUTATION: the larger request wins over a stale smaller one that failed after it", async () => {
    const retried = queued("thirty", FIRST, 3_000);
    ninety();
    fifty();
    const reason = await refusal(retried);
    expect(reason).toContain("Retry operation ninety instead, which bills more.");
    expect(reason).toMatch(/^This attempt bills less than another request for this booking change/);
  });

  it("MUTATION: the $90.00 itself goes out in full after the $50.00 was sent and voided", async () => {
    fifty({ status: "SUCCEEDED", xeroObjectId: "invoice-50" });
    link(FIRST, { status: "VOIDED" });
    await expect(replayedCents(ninety())).resolves.toBe(9_000);
  });

  it.each([
    ["sent", { status: "SUCCEEDED", xeroObjectId: "invoice-50" }],
    ["failed", {}],
  ] as [string, Partial<Row>][])("MUTATION: an equal total under another price and fee split stops nothing (%s)", async (_how, over) => {
    const retried = fifty();
    const key = buildXeroSupplementaryInvoiceKey({ localModel: "BookingModification", localId: FIRST, priceDiffCents: 4_000, changeFeeCents: 1_000 });
    queued("other-split", FIRST, 5_000, { correlationKey: key, ...over }, { priceDiffCents: 4_000, changeFeeCents: 1_000 });
    await expect(replayedCents(retried)).resolves.toBe(5_000);
  });

  it("MUTATION: one made by hand answers first, however long ago it was marked, and whatever became of its other attempts", async () => {
    ninety({ manuallyResolvedAt: new Date("2026-06-19T00:00:00.000Z") });
    attempt("ninety-again", FIRST, 9_000, SENT);
    await expect(refusal(fifty())).resolves.toContain("already marked as made by hand in Xero (operation ninety)");
  });

  it.each(["CANCELLED", "SKIPPED"])("MUTATION: one withdrawn whole (%s) stops nothing, and the next larger still does", async (status) => {
    const retried = fifty();
    ninety({ status: status as never });
    await expect(replayedCents(retried)).resolves.toBe(5_000);
    queued("seventy", FIRST, 7_000, { status: "SUCCEEDED", xeroObjectId: "invoice-70" });
    await expect(refusal(retried)).resolves.toContain("already sent (operation seventy)");
  });

  it("MUTATION: one that finished without raising an invoice is refused in its own words", async () => {
    const retried = fifty();
    ninety({ status: "SUCCEEDED" });
    await expect(refusal(retried)).resolves.toContain("A larger request for this booking change (operation ninety) finished without raising an invoice");
  });

  it("MUTATION: one whose amount cannot be read is never called larger", async () => {
    const retried = fifty();
    attempt("unread", FIRST, 9_000, SENT);
    await expect(replayedCents(retried)).resolves.toBe(5_000);
  });

  it("MUTATION: an attempt whose own amount is not known is sent to the largest request still stored, and never told it bills more", async () => {
    ninety();
    queued("seventy", FIRST, 7_000);
    const reason = await refusal(attempt("orphan", FIRST, 6_000));
    expect(reason).toContain("Retry operation ninety instead, which bills an amount that is still stored.");
    expect(reason).not.toMatch(/larger|bills more|bills less/);
  });

  it("MUTATION: a rebuild from the change is refused, too, once a larger request was sent", async () => {
    ninety(SENT);
    await expect(refusal(attempt("legacy", FIRST, 5_000))).resolves.toContain("already sent (operation ninety)");
  });
});

// The $90.00 was refused, a $30.00 settled, and the $120.00 that holds both was refused too.
describe("beside an attempt for another amount that an officer marked (ALP-1258)", () => {
  const MARKED = /^An officer marked an earlier Xero invoice for this booking change resolved or non-replayable \(operation ninety\), so that part is theirs to bill and retrying this one could bill it twice\. Look in Xero first/;
  const ninety = (over: Partial<Row> = {}) => queued("ninety", FIRST, 9_000, { replayable: false, ...over });
  const full = (over: Partial<Row> = {}) => queued("full", FIRST, 12_000, over);

  it("MUTATION: the $120.00 is not sent, from its queued row or a later attempt at it", async () => {
    const mark = ninety();
    const attempts = [full(), attempt("full-again", FIRST, 12_000)];
    for (const retried of attempts) {
      const reason = await refusal(retried);
      expect(reason).toMatch(MARKED);
      expect(reason).toContain("If nothing was raised for that part, it is still to be billed by hand too.");
      expect(reason).toContain(CARD);
    }
    Object.assign(mark, { replayable: true });
    for (const retried of attempts) await expect(replayedCents(retried)).resolves.toBe(12_000);
  });

  it("MUTATION: nor where the mark is on a later attempt at the $90.00, or its amount cannot be read", async () => {
    queued("first-ninety", FIRST, 9_000);
    const marked = attempt("ninety", FIRST, 9_000, { replayable: false });
    const retried = full();
    await expect(refusal(retried)).resolves.toMatch(MARKED);
    db.operations = db.operations.filter((row) => row === marked || row === retried);
    await expect(refusal(retried)).resolves.toMatch(MARKED);
  });

  it("MUTATION: nor an equal total under another price and fee split", async () => {
    const key = buildXeroSupplementaryInvoiceKey({ localModel: "BookingModification", localId: FIRST, priceDiffCents: 8_000, changeFeeCents: 1_000 });
    ninety({ correlationKey: key });
    await expect(refusal(queued("same-total", FIRST, 9_000))).resolves.toMatch(MARKED);
  });

  it("MUTATION: nor an invoice rebuilt from the change", async () => {
    db.changes = [{ id: FIRST, priceDiffCents: 12_000, changeFeeCents: 0 }];
    attempt("ninety", FIRST, 9_000, { replayable: false });
    await expect(refusal(attempt("legacy", FIRST, 12_000))).resolves.toMatch(MARKED);
  });

  it("MUTATION: nobody is sent on to a larger Retry that the mark would stop", async () => {
    ninety();
    const between = queued("between", FIRST, 10_000);
    const orphan = attempt("orphan", FIRST, 11_000);
    full();
    for (const retried of [between, orphan]) await expect(refusal(retried)).resolves.toMatch(MARKED);
  });

  it("MUTATION: nor on to one that also bills another change, where the mark is on that change", async () => {
    combined();
    const marked = queued("other-change", SECOND, 4_000, { replayable: false });
    const fifty = queued("fifty", FIRST, 5_000);
    const reason = await refusal(fifty);
    expect(reason).toMatch(/Operation queued, which bills more, cannot be retried either: .* \(operation other-change\)/);
    expect(reason).not.toContain("Retry operation queued instead");
    Object.assign(marked, { replayable: true });
    await expect(refusal(fifty)).resolves.toContain("Retry operation queued instead");
  });

  it("MUTATION: a mark on a share's own invoice counts too", async () => {
    db.shares = [{ id: "share-1", reviewContext: shareContext(FIRST) }];
    row("ninety", "share-1", 3_000, { localModel: "ManualRefundTask", replayable: false });
    await expect(refusal(full())).resolves.toMatch(MARKED);
  });

  it("a mark on another change of the booking stops nothing", async () => {
    queued("other-change", SECOND, 4_000, { replayable: false });
    await expect(replayedCents(full())).resolves.toBe(12_000);
  });
});

describe("a send Xero never answered (ALP-1125)", () => {
  const SENT_AT = new Date("2026-06-21T00:00:00.000Z");
  /** A failed attempt that went to Xero and got no answer, `minutes` after its claim. */
  const unanswered = (cents: number, minutes: number, over: Partial<Row> = {}): Partial<Row> => ({
    startedAt: SENT_AT,
    completedAt: new Date(SENT_AT.getTime() + minutes * 60_000),
    responsePayload: null,
    requestPayload: {
      invoices: [{ type: "ACCREC" }],
      invoicesStoredAsSent: true,
      createSending: { claimStartedAt: SENT_AT.toISOString(), sentAt: SENT_AT.toISOString(), firstSentAt: SENT_AT.toISOString(), earlierSendUnanswered: false, key: "k", cents, billedChangeIds: [FIRST] },
    } as never,
    ...over,
  });

  afterEach(() => { vi.useRealTimers(); });

  it("MUTATION: from 5 minutes after it was sent its own retry is refused, with the way out; under them it is replayed under the same key (ALP-1154)", async () => {
    vi.useFakeTimers({ now: SENT_AT.getTime() + 5 * 60_000 });
    queued("queued", FIRST, 5_000);
    const slow = attempt("slow", FIRST, 5_000, unanswered(5_000, 1));
    const reason = await refusal(slow);
    expect(reason).toContain("operation slow");
    expect(reason).toContain("Then check Xero and raise by hand only what is missing for this booking change. Once the full amount is billed, mark every failed operation for this booking change resolved.");
    expect(reason).toContain(CARD);
    db.operations = [];
    queued("queued", FIRST, 5_000);
    vi.setSystemTime(SENT_AT.getTime() + 5 * 60_000 - 1);
    const quick = attempt("quick", FIRST, 5_000, unanswered(5_000, 1));
    expect(await replayedCents(quick)).toBe(5_000);
    // Said to the officer on the retry's own row, which starts with no send of its own.
    expect(await planSupplementaryInvoiceRetry(quick)).toMatchObject({ kind: "replay", repeats: { operationId: "quick", invoices: [{ type: "ACCREC" }], firstUsedAt: SENT_AT.toISOString() } });
    quick.responsePayload = JSON.stringify({ response: { statusCode: 400 } });
    expect(await planSupplementaryInvoiceRetry(quick)).toMatchObject({ kind: "replay", repeats: null });
  });

  /** One more send of the $50.00 under its key, `seconds` after the first, holding `invoices`. */
  const sentAfter = (id: string, seconds: number, invoices: unknown) => {
    const at = new Date(SENT_AT.getTime() + seconds * 1_000);
    const over = unanswered(5_000, 1, { startedAt: at });
    const payloadOf = over.requestPayload as unknown as Record<string, unknown>;
    payloadOf.invoices = invoices;
    payloadOf.priceLines = { sentBy: id };
    Object.assign(payloadOf.createSending as object, { claimStartedAt: at.toISOString(), sentAt: at.toISOString(), firstSentAt: at.toISOString() });
    const sent = attempt(id, FIRST, 5_000, over);
    Object.assign(payloadOf.createSending as object, { key: sent.correlationKey });
    return sent;
  };

  it("MUTATION: repeats the earliest body sent under the key, whichever row is clicked (ALP-1179)", async () => {
    vi.useFakeTimers({ now: SENT_AT.getTime() + 2 * 60_000 });
    const asked = queued("queued", FIRST, 5_000);
    const later = sentAfter("later", 30, [{ type: "ACCREC", date: "2026-06-22" }]);
    const first = sentAfter("first", 10, [{ type: "ACCREC", date: "2026-06-21" }]);
    for (const clicked of [asked, later, first]) {
      expect(await planSupplementaryInvoiceRetry(clicked)).toMatchObject({
        kind: "replay",
        repeats: { operationId: "first", invoices: [{ type: "ACCREC", date: "2026-06-21" }], priceLines: { sentBy: "first" }, itemisedShareTaskIds: [], firstUsedAt: new Date(SENT_AT.getTime() + 10_000).toISOString() },
      });
    }
  });

  it.each([
    ["the shares its lines itemise, as stored", { itemisedShareTaskIds: ["share-1"], priceLines: { shareCount: 1 } }, ["share-1"]],
    ["none, where its lines itemise none", { priceLines: { shareCount: 0 } }, []],
    ["that it cannot say, where the row counts them and does not name them", { priceLines: { shareCount: 1 } }, null],
  ])("MUTATION: a repeat says %s (ALP-1179)", async (_which, stored, itemisedShareTaskIds) => {
    vi.useFakeTimers({ now: SENT_AT.getTime() + 2 * 60_000 });
    queued("queued", FIRST, 5_000);
    const sent = sentAfter("sent", 0, [{ type: "ACCREC" }]);
    Object.assign(sent.requestPayload as object, stored);
    expect(await planSupplementaryInvoiceRetry(sent)).toMatchObject({ kind: "replay", repeats: { itemisedShareTaskIds } });
  });

  it.each([
    ["is missing", undefined, true],
    ["holds no invoice", [], true],
    ["holds two", [{ type: "ACCREC" }, { type: "ACCREC" }], true],
    ["is not word for word what was sent", [{ type: "ACCREC", reference: "Room [1]" }], false],
    ["is not said to be what was sent", [{ type: "ACCREC" }], undefined],
  ])("MUTATION: refuses to repeat a send whose stored body %s (ALP-1179)", async (_which, invoices, invoicesStoredAsSent) => {
    vi.useFakeTimers({ now: SENT_AT.getTime() + 60_000 });
    queued("queued", FIRST, 5_000);
    const sent = sentAfter("sent", 0, invoices);
    Object.assign(sent.requestPayload as object, { invoicesStoredAsSent });
    expect(await refusal(sent)).toContain("operation sent");
  });

  it("MUTATION: the 5 minutes run from the key's first use, though Xero refused that one (ALP-1179)", async () => {
    vi.useFakeTimers({ now: SENT_AT.getTime() + 5 * 60_000 - 1 });
    const sent = sentAfter("sent", 60, [{ type: "ACCREC" }]);
    queued("queued", FIRST, 5_000);
    const refusedTry = sentAfter("refused", 0, [{ type: "ACCREC" }]);
    refusedTry.responsePayload = JSON.stringify({ response: { statusCode: 400 } });
    expect(await planSupplementaryInvoiceRetry(sent)).toMatchObject({ kind: "replay", repeats: { operationId: "sent", firstUsedAt: SENT_AT.toISOString() } });
    vi.setSystemTime(SENT_AT.getTime() + 5 * 60_000);
    expect(await refusal(sent)).toContain("operation sent");
  });

  it("MUTATION: a mark on any row with the key stops every one of them, and no other change's (ALP-1179)", async () => {
    vi.useFakeTimers({ now: SENT_AT.getTime() + 60_000 });
    const asked = queued("queued", FIRST, 5_000);
    const marked = sentAfter("marked", 0, [{ type: "ACCREC" }]);
    const third = attempt("third", FIRST, 5_000);
    const other = queued("other", SECOND, 4_000);
    expect(await replayedCents(asked)).toBe(5_000);
    marked.replayable = false;
    // Xero may hold what the marked row sent, so that is what the officer is told.
    for (const clicked of [asked, third, marked]) expect(await refusal(clicked)).toContain("operation marked");
    marked.responsePayload = JSON.stringify({ response: { statusCode: 400 } });
    for (const clicked of [asked, third, marked]) expect(await refusal(clicked)).toContain("marked non-replayable, so there is nothing to retry");
    expect(await replayedCents(other)).toBe(4_000);
  });

  it("MUTATION: a mark on an old attempt with no key stops the later tries of it, and a keyed one's mark stops it (ALP-1179)", async () => {
    const noKey = row("no-key", FIRST, 5_000, { correlationKey: null });
    const later = attempt("later", FIRST, 5_000);
    expect(await planSupplementaryInvoiceRetry(later)).toMatchObject({ kind: "rebuild" });
    noKey.replayable = false;
    expect(await refusal(later)).toContain("marked non-replayable, so there is nothing to retry");
    Object.assign(noKey, { replayable: true });
    later.replayable = false;
    expect(await refusal(noKey)).toContain("marked non-replayable, so there is nothing to retry");
  });

  it("MUTATION: its own retry is refused at any age where the previous version stored no send time on it (ALP-1154)", async () => {
    vi.useFakeTimers({ now: SENT_AT.getTime() + 60_000 });
    queued("queued", FIRST, 5_000);
    expect(await refusal(attempt("old", FIRST, 5_000, unanswered(5_000, 1, { requestPayload: { invoices: [{ type: "ACCREC" }] } as never })))).toContain("operation old");
  });

  it("MUTATION: a stale reset counts at any length, and an officer's resolve does not end it", async () => {
    const resolved = unanswered(5_000, 1, { lastErrorCode: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, manuallyResolvedAt: new Date(QUEUED_AT.getTime() - 1) });
    attempt("reset", FIRST, 5_000, resolved);
    expect(await refusal(queued("later", FIRST, 7_000))).toContain("operation reset");
  });

  it("MUTATION: another request's retry is not sent beside it, however quick it was, unless Xero refused it", async () => {
    vi.useFakeTimers({ now: SENT_AT.getTime() + 60_000 });
    attempt("other", FIRST, 5_000, unanswered(5_000, 1));
    const larger = queued("larger", FIRST, 7_000);
    expect(await refusal(larger)).toContain("operation other");
    db.operations[0]!.responsePayload = JSON.stringify({ response: { statusCode: 400 } });
    expect(await replayedCents(larger)).toBe(7_000);
  });

  it("MUTATION: Xero's no to the last send says nothing about an earlier one it never answered", async () => {
    const over = unanswered(5_000, 1, { responsePayload: JSON.stringify({ response: { statusCode: 400 } }) as never });
    (over.requestPayload as unknown as { createSending: { earlierSendUnanswered: boolean } }).createSending.earlierSendUnanswered = true;
    attempt("other", FIRST, 5_000, over);
    expect(await refusal(queued("larger", FIRST, 7_000))).toContain("operation other");
  });

  it("MUTATION: a smaller retry is not sent on to a larger request the same send would stop", async () => {
    const smaller = queued("smaller", FIRST, 5_000, unanswered(5_000, 1));
    smaller.requestPayload = { ...payload(FIRST, 5_000), ...(smaller.requestPayload as object) } as never;
    queued("larger", FIRST, 9_000);
    const reason = await refusal(smaller);
    expect(reason).toContain("Xero never answered");
    expect(reason).not.toContain("Retry operation larger instead");
  });

  it("MUTATION: beside another attempt an officer marked, one that would repeat a lost send is refused for that send first (ALP-1258)", async () => {
    vi.useFakeTimers({ now: SENT_AT.getTime() + 2 * 60_000 });
    queued("ninety", FIRST, 9_000, { replayable: false });
    const full = queued("full", FIRST, 12_000, unanswered(12_000, 1));
    full.requestPayload = { ...payload(FIRST, 12_000), ...(full.requestPayload as object) } as never;
    await expect(refusal(full)).resolves.toContain("Xero never answered an earlier attempt to send an invoice for this booking change (operation full)");
    // It is the mark that stops it: without one, the lost send is repeated.
    db.operations = db.operations.filter((stored) => stored === (full as never));
    await expect(replayedCents(full)).resolves.toBe(12_000);
  });

  it("MUTATION: a combined invoice's own slow send stops a retry of the other change it bills", async () => {
    combined({ startedAt: SENT_AT, completedAt: SENT_AT, responsePayload: null, lastErrorCode: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE }, { invoices: [{}] });
    expect(await refusal(queued("other", SECOND, 4_000))).toContain("operation queued");
  });

  it("MUTATION: a combined invoice stopped by one change's invoice says the rest may still be owed; a single one does not", async () => {
    link(SECOND);
    expect(await refusal(combined())).toContain("may cover only part of it");
    expect(await refusal(queued("other", SECOND, 4_000))).not.toContain("may cover only part of it");
  });

  it("MUTATION: a combined invoice on its way stops a retry of the other change it bills", async () => {
    combined({ status: "RUNNING" });
    expect(await refusal(queued("other", SECOND, 4_000))).toContain("already on its way (operation queued)");
  });
});

describe("a card payment already taken", () => {
  const unpaid = { recordPayment: false };
  const larger = { status: "SUCCEEDED", xeroObjectId: "invoice-90" } as Partial<Row>;
  const retried = (extra: Record<string, unknown>) => queued("fifty", FIRST, 5_000, {}, extra);
  const cases: [string, (extra: Record<string, unknown>) => Row][] = [
    ["made by hand", (extra) => (attempt("by-hand", FIRST, 5_000, { manuallyResolvedAt: new Date("2026-06-25T00:00:00.000Z") }), retried(extra))],
    ["already in Xero", (extra) => (link(FIRST), retried(extra))],
    ["sent before", (extra) => (attempt("sent", FIRST, 5_000, larger), retried(extra))],
    ["the other is not replayable", (extra) => (queued("ninety", FIRST, 9_000, { replayable: false }, extra), retried(extra))],
    ["a larger one was sent", (extra) => (queued("ninety", FIRST, 9_000, larger, extra), retried(extra))],
    ["a larger one raised nothing", (extra) => (queued("ninety", FIRST, 9_000, { status: "SUCCEEDED" }, extra), retried(extra))],
  ];

  it.each(cases)("MUTATION: %s: named, unless the requests concerned record no payment", async (_which, arrange) => {
    await expect(refusal(arrange({}))).resolves.toContain(CARD);
    db.operations = [];
    db.links = [];
    await expect(refusal(arrange(unpaid))).resolves.not.toContain("by card");
  });

  it("MUTATION: named where only one of the two requests records no payment, and where none survives", async () => {
    queued("ninety", FIRST, 9_000, larger, unpaid);
    await expect(refusal(retried({}))).resolves.toContain(CARD);
    db.operations = [];
    link(FIRST);
    await expect(refusal(attempt("legacy", FIRST, 5_000))).resolves.toContain(CARD);
  });

  it("MUTATION: named where this request records no payment and the other one's request does not survive", async () => {
    const reason = refusal((attempt("by-hand", FIRST, 9_000, { manuallyResolvedAt: new Date("2026-06-25T00:00:00.000Z") }), retried(unpaid)));
    await expect(reason).resolves.toContain("already marked as made by hand in Xero (operation by-hand)");
    await expect(reason).resolves.toContain(CARD);
  });

  it("MUTATION: always named where the request was withdrawn or its amount is lost, never on a second ask's lost amounts", async () => {
    queued("queued-fifty", FIRST, 5_000, { status: "SKIPPED" }, unpaid);
    await expect(refusal(attempt("retried", FIRST, 5_000))).resolves.toContain(CARD);
    db.operations = [];
    queued("cancelled", FIRST, 5_000, { status: "CANCELLED" }, unpaid);
    await expect(refusal(attempt("retried", FIRST, 5_000))).resolves.toContain(CARD);
    db.operations = [];
    combined({ status: "CANCELLED" }, unpaid);
    await expect(refusal(attempt("fifty", FIRST, 5_000))).resolves.toContain(CARD);
    db.operations = [];
    await expect(refusal(attempt("orphan", FIRST, 9_000))).resolves.toContain(CARD);
    expect(SECOND_ASK_AMOUNTS_LOST_REASON).not.toContain("card");
  });

  it("MUTATION: an invoice in Xero is to be voided only where no payment is recorded on it", async () => {
    link(FIRST);
    const reason = await refusal(retried({}));
    expect(reason).toContain("If it bills less and a payment is recorded on it, leave it, invoice the rest by hand in Xero");
    expect(reason).toContain("If it bills less and no payment is recorded on it, you can instead void it in Xero");
  });

  it("MUTATION: a request that names one but records none is told apart from a bank transfer's", async () => {
    const leavesOut = async (operation: Row) => sourceLeavesCardPaymentOut((await findSupplementaryRetrySource(operation))!);
    await expect(leavesOut(retried({ paymentIntentId: "pi_50", ...unpaid }))).resolves.toBe(true);
    await expect(leavesOut(combined({}, unpaid))).resolves.toBe(true);
    await expect(leavesOut(combined())).resolves.toBe(false);
    await expect(leavesOut(retried(unpaid))).resolves.toBe(false);
  });
});

it("MUTATION: a row waiting for the member's card payment says so, instead of asking the officer to wait for a send", async () => {
  const operation = queued("fifty", FIRST, 5_000);
  queued("waiting", FIRST, 9_000, { status: "WAITING_PAYMENT" });
  await expect(refusal(operation)).resolves.toBe(
    "Another Xero invoice for this booking change is waiting for the member's card payment (operation waiting), so retrying this one could bill the member twice. It can go to Xero only once that payment is made.",
  );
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

  describe("beside its own booking change (ALP-1225)", () => {
    const at = (minutes: number) => new Date(QUEUED_AT.getTime() + minutes * 60_000);
    beforeEach(() => { db.lateCaptureTask = { id: TASK, reviewContext: shareContext(FIRST) }; });

    it("MUTATION: one resolved since the share was queued says the change is billed in full: the share is not sent", async () => {
      queued("ninety", FIRST, 9_000, { replayable: false, manuallyResolvedAt: at(60) });
      share("queued-share");
      await expect(refusal(retriedShare("retried-share"))).resolves.toContain("already marked as made by hand in Xero (operation ninety)");
    });

    it("MUTATION: a mark the share was billed beside does not stop it", async () => {
      queued("resolved-before", FIRST, 5_000, { manuallyResolvedAt: at(0) });
      queued("set-aside", FIRST, 4_000, { replayable: false });
      const refused = share("queued-share", { createdAt: at(30) });
      await expect(planSupplementaryInvoiceRetry(refused)).resolves.toMatchObject({ kind: "replay" });
    });

    it("another change's resolve says nothing of this share", async () => {
      queued("other-change", SECOND, 4_000, { manuallyResolvedAt: at(60) });
      await expect(planSupplementaryInvoiceRetry(share("queued-share"))).resolves.toMatchObject({ kind: "replay" });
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
