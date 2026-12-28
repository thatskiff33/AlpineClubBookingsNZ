/**
 * ALP-1225 (`INV-PAY-183`): what may be billed beside money an officer marked,
 * with every way the sum can be uncertain. The same rule through the real
 * buttons, keys and sends is in `xero-supplementary-invoice-races.realdb.test.ts`.
 */
import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { matchesWhere } from "@/lib/__tests__/support/prisma-where";

type Row = Record<string, unknown>;
type Read = { where: Row };
const world = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  links: [] as Record<string, unknown>[],
  shares: [] as Array<{ id: string; change: string }>,
  keptChanges: [] as string[],
  keys: [] as unknown[],
  transactions: 0,
}));
vi.mock("@/lib/prisma", () => {
  const from = (rows: () => Row[]) => async ({ where }: Read) => rows().filter((row) => matchesWhere(row, where)).map((row) => ({ ...row }));
  const reviewContext = (task: { id: string; change: string }) => ({
    version: 1, guestMemberId: null, bookingCheckIn: "2026-08-01", bookingCheckOut: "2026-08-03", bookingModificationId: task.change,
    occurrence: { bookingId: "booking-1", bookingGuestId: `${task.id}-guest`, cause: "NO_STORED_NIGHT_PRICES", surrenderedNightDates: [], addedNightDates: ["2026-08-02"], storedEvidence: { guestTotalCents: null, nightPrices: [] } },
  });
  const tx = {
    $executeRaw: async (_sql: TemplateStringsArray, _namespace: string, key: unknown) => { world.keys.push(key); return 0; },
    booking: { findUnique: async () => ({ id: "booking-1", organiserSettled: false, parentBookingId: null, payment: { xeroInvoiceId: "primary", source: "STRIPE" } }) },
    bookingModification: { findMany: async () => ["edit-1", "edit-2"].map((id) => ({ id, priceDiffCents: 0, changeFeeCents: 0 })) },
    manualRefundTask: {
      findMany: async () => world.shares.map((task) => ({ id: task.id, amountCents: 3_000, reviewContext: reviewContext(task) })),
      findUnique: async ({ where }: { where: { id: string } }) => world.shares.filter((task) => task.id === where.id).map((task) => ({ reviewContext: reviewContext(task) }))[0] ?? null,
    },
    xeroObjectLink: { findMany: from(() => world.links) },
    xeroSyncOperation: {
      findMany: from(() => world.rows),
      updateMany: async ({ where, data }: Read & { data: Row }) => {
        const hit = world.rows.filter((row) => row.id === where.id);
        hit.forEach((row) => Object.assign(row, data));
        return { count: hit.length };
      },
    },
  };
  return { prisma: { ...tx, $transaction: async (run: (client: typeof tx) => unknown) => { world.transactions += 1; return run(tx); } } };
});
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/additional-capture-receipt-link", () => ({
  anchorCaptureHasReceipt: async () => false,
  bookingHasUnattributedCaptures: async () => false,
  keptInvoiceBillsChangeCapture: async (_tx: unknown, change: string) => world.keptChanges.includes(change),
}));
vi.mock("@/lib/organiser-extra-state", () => ({ organiserExtraWaivedBeforeRaised: async () => false }));
vi.mock("@/lib/xero-sync", () => ({
  buildXeroIdempotencyKey: (...parts: unknown[]) => parts.filter((part) => part !== null && part !== undefined && part !== "").join(":"),
  startXeroSyncOperation: async ({ localModel, localId, status, correlationKey, requestPayload }: Row) => {
    attempt("queued-now", { localModel, localId, status, correlationKey, requestPayload });
    return { id: "queued-now" };
  },
}));

import { prisma } from "@/lib/prisma";
import {
  enqueueXeroSecondSupplementaryInvoiceOperation,
  enqueueXeroSupplementaryInvoiceOperation,
  restatePendingSupplementaryInvoiceAmount,
} from "@/lib/xero-supplementary-invoice-enqueue";
import { changeOfShareTask, readOfficerMarkedMoney } from "@/lib/xero-supplementary-invoice-officer-marks";

const AT = new Date("2026-06-30T00:00:00.000Z");
const billing = (cents: number, over: Row = {}): Row => ({ queueType: "SUPPLEMENTARY_INVOICE", bookingId: "booking-1", priceDiffCents: cents, changeFeeCents: 0, recordPayment: false, ...over });
/** A create Xero refused, unless `over` says otherwise. */
function attempt(id: string, over: Row = {}): Row {
  const row = {
    id, direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", queueType: "SUPPLEMENTARY_INVOICE", localModel: "BookingModification", localId: "edit-1", status: "FAILED",
    correlationKey: `request-${id}`, startedAt: AT, completedAt: AT, lastErrorCode: "400", manuallyResolvedAt: null, replayable: true, xeroObjectId: null, requestPayload: billing(9_000), responsePayload: null, ...over,
  };
  world.rows.push(row);
  return row;
}
const byHand = { manuallyResolvedAt: AT };
const notAgain = { replayable: false };
const marks = [["made by hand", byHand], ["non-replayable", notAgain]] as const;
/** An invoice in Xero, for the row that raised it. */
const sent = (id: string, cents: number, over: Row = {}) => {
  const row = attempt(id, { status: "SUCCEEDED", lastErrorCode: null, xeroObjectId: `invoice-${id}`, requestPayload: billing(cents), ...over });
  world.links.push({ localModel: row.localModel, localId: row.localId, xeroObjectType: "INVOICE", xeroObjectId: `invoice-${id}`, role: "SUPPLEMENTARY_INVOICE", active: true, metadata: null });
  return row;
};
/** One settled share of the change that was billed, or tried, on an invoice of its own. */
const onItsOwn = (task: string, over: Row = {}): Row => {
  world.shares.push({ id: task, change: "edit-1" });
  return { localModel: "ManualRefundTask", localId: task, requestPayload: billing(3_000), ...over };
};

const read = (changeIds = ["edit-1"], localModel: "BookingModification" | "ManualRefundTask" | "Booking" = "BookingModification") =>
  readOfficerMarkedMoney(prisma as unknown as Prisma.TransactionClient, { localModel, changeIds });
const askForAll = (cents: number) => enqueueXeroSupplementaryInvoiceOperation({ bookingId: "booking-1", priceDiffCents: cents, changeFeeCents: 0, bookingModificationId: "edit-1" }, { recordPayment: false });
const askAlone = (shareCents: number, settledTotalCents: number | null, reviewTaskId = "share-now") =>
  enqueueXeroSecondSupplementaryInvoiceOperation({ bookingId: "booking-1", bookingModificationId: "edit-1", reviewTaskId, shareCents, settledTotalCents });
const queuedNow = () => world.rows.filter((row) => row.id === "queued-now");
const heldBack = (operationId: string) => ({ queueOperationId: null, outcome: "officer-marked", message: expect.stringMatching(new RegExp(`An officer marked an earlier Xero invoice .*operation ${operationId}.*Look in Xero first`)) });

beforeEach(() => {
  for (const list of [world.rows, world.links, world.shares, world.keptChanges, world.keys]) list.length = 0;
  world.transactions = 0;
});

describe("the money an officer marked, and what was billed beside it", () => {
  it.each(marks)("MUTATION: a refused $90.00 marked %s is $90.00 of the change's money", async (_which, mark) => {
    attempt("ninety", mark);
    await expect(read()).resolves.toEqual({ operationId: "ninety", accountedCents: 9_000 });
  });

  it("nothing marked is nothing to account for, whatever else was tried", async () => {
    attempt("ninety");
    sent("sent", 9_000);
    await expect(read()).resolves.toBeNull();
  });

  it("MUTATION: a mark on a request whose own invoice stands in Xero marks no money: the app billed it", async () => {
    attempt("first", { ...byHand, correlationKey: "one-request" });
    sent("retry", 9_000, { correlationKey: "one-request" });
    await expect(read()).resolves.toBeNull();
  });

  it("MUTATION: two attempts at one request are one amount, and two requests are two", async () => {
    attempt("first", { ...notAgain, correlationKey: "one-request" });
    attempt("retry", { correlationKey: "one-request" });
    await expect(read()).resolves.toMatchObject({ accountedCents: 9_000 });
    attempt("other", { ...byHand, requestPayload: billing(12_000) });
    await expect(read()).resolves.toMatchObject({ accountedCents: 21_000 });
  });

  it("MUTATION: an invoice the app billed counts beside the mark, the shares billed on their own included", async () => {
    sent("ninety", 9_000);
    attempt("thirty", { ...onItsOwn("share-1"), ...byHand });
    await expect(read(), "a mark on a share's own invoice is the change's").resolves.toEqual({ operationId: "thirty", accountedCents: 12_000 });
    sent("twenty", 2_000, onItsOwn("share-2", { requestPayload: billing(2_000) }));
    await expect(read()).resolves.toMatchObject({ accountedCents: 14_000 });
    attempt("ten", onItsOwn("share-3", { status: "PENDING", lastErrorCode: null, requestPayload: billing(1_000) }));
    await expect(read(), "a share's own invoice on its way bills a fixed amount").resolves.toMatchObject({ accountedCents: 15_000 });
  });

  it("MUTATION: another change's share is not this one's", async () => {
    attempt("ninety", byHand);
    attempt("theirs", { ...onItsOwn("share-1"), ...byHand });
    world.shares[0]!.change = "edit-2";
    await expect(read()).resolves.toEqual({ operationId: "ninety", accountedCents: 9_000 });
  });

  it.each([
    ["withdrawn", { status: "CANCELLED", lastErrorCode: null }],
    ["finished with nothing to bill", { status: "SUCCEEDED", lastErrorCode: null }],
  ])("a request that was %s bills nothing", async (_which, over) => {
    attempt("ninety", byHand);
    attempt("other", { ...over, requestPayload: billing(5_000) });
    await expect(read()).resolves.toMatchObject({ accountedCents: 9_000 });
  });

  const uncertain: Array<[string, () => void]> = [
    ["its amount is not known", () => (world.rows[0]!.requestPayload = { queueType: "SUPPLEMENTARY_INVOICE", bookingId: "booking-1" })],
    ["two rows of its request say different amounts", () => attempt("retry", { correlationKey: "request-ninety", requestPayload: billing(8_000) })],
    ["it bills another change as well", () => (world.rows[0]!.requestPayload = billing(9_000, { bookingModificationId: "edit-1", primaryInvoiceGap: true, coveredPaymentIntents: [], billedChangeIds: ["edit-1", "edit-2"] }))],
    ["Xero never answered its send", () => (world.rows[0]!.requestPayload = billing(9_000, { invoices: [{}] })) && Object.assign(world.rows[0]!, { lastErrorCode: "ORPHANED_STALE_RUNNING" })],
    ["another refused request is not marked", () => attempt("other", { requestPayload: billing(5_000) })],
    ["a share's own refused invoice is not marked", () => attempt("other", onItsOwn("share-1"))],
    ["the change's own invoice is on its way and may be raised", () => attempt("other", { status: "PENDING", lastErrorCode: null })],
    ["an invoice was voided since", () => { sent("other", 5_000); world.links[0]!.metadata = { status: "VOIDED" }; }],
    ["an invoice's link is gone", () => { sent("other", 5_000); world.links.length = 0; }],
    ["an invoice linked to the change is not one the app raised for it", () => { sent("other", 5_000); world.rows.pop(); }],
    ["a kept late payment's own invoice bills the change too", () => world.keptChanges.push("edit-1")],
  ];
  it.each(uncertain)("MUTATION: %s: marked, but the sum is not certain", async (_why, stage) => {
    attempt("ninety", byHand);
    stage();
    await expect(read()).resolves.toEqual({ operationId: "ninety", accountedCents: null });
  });

  it("MUTATION: asked of several changes, or of one share's own invoice, it says only that one is marked", async () => {
    attempt("ninety", notAgain);
    await expect(read(["edit-1", "edit-2"])).resolves.toEqual({ operationId: "ninety", accountedCents: null });
    attempt("thirty", { ...onItsOwn("share-1"), ...notAgain });
    await expect(read(["share-1"], "ManualRefundTask")).resolves.toEqual({ operationId: "thirty", accountedCents: null });
  });

  it("names the change a share belongs to, and none for a task that is gone", async () => {
    world.shares.push({ id: "share-1", change: "edit-1" });
    await expect(changeOfShareTask(prisma as unknown as Prisma.TransactionClient, "share-1")).resolves.toBe("edit-1");
    await expect(changeOfShareTask(prisma as unknown as Prisma.TransactionClient, "gone")).resolves.toBeNull();
  });
});

describe("the change's full total beside a mark", () => {
  it.each(marks)("MUTATION: the refused $90.00 was marked %s: $120.00 is not queued", async (_which, mark) => {
    attempt("ninety", mark);
    await expect(askForAll(12_000)).resolves.toEqual(heldBack("ninety"));
    expect(queuedNow()).toEqual([]);
  });

  it("with no mark the $120.00 is queued, as before", async () => {
    attempt("ninety");
    await expect(askForAll(12_000)).resolves.toMatchObject({ queueOperationId: "queued-now", outcome: "covers-total" });
  });

  it("MUTATION: a queued invoice beside a mark is not raised to the total", async () => {
    attempt("ninety", notAgain);
    const queued = attempt("hundred", { status: "PENDING", lastErrorCode: null, requestPayload: billing(10_000) });
    await expect(askForAll(13_000)).resolves.toEqual(heldBack("ninety"));
    expect(queued.requestPayload).toEqual(billing(10_000));
  });

  it("a queued invoice that already bills all of it still covers it: nothing is short", async () => {
    attempt("ninety", notAgain);
    attempt("hundred-twenty", { status: "PENDING", lastErrorCode: null, requestPayload: billing(12_000) });
    await expect(askForAll(12_000)).resolves.toMatchObject({ queueOperationId: "hundred-twenty", outcome: "covers-total" });
  });

  it("MUTATION: an invoice already in Xero beside a marked share answers with the mark, not as sent", async () => {
    sent("ninety", 9_000);
    attempt("thirty", { ...onItsOwn("share-1"), ...byHand });
    await expect(askForAll(14_000)).resolves.toEqual(heldBack("thirty"));
  });
});

describe("a share alone beside a mark", () => {
  it.each(marks)("MUTATION: the $90.00 marked %s and this $30.00 are all of the $120.00: the $30.00 is queued, under both keys", async (_which, mark) => {
    attempt("ninety", mark);
    await expect(askAlone(3_000, 12_000)).resolves.toMatchObject({ queueOperationId: "queued-now", outcome: "covers-total" });
    expect(queuedNow()).toEqual([expect.objectContaining({ localModel: "ManualRefundTask", localId: "share-now", requestPayload: expect.objectContaining({ priceDiffCents: 3_000 }) })]);
    expect(world.keys).toEqual(["edit-1", "share-now"]);
  });

  it.each([
    ["one cent too little was accounted for", 12_001],
    ["one cent too much was accounted for", 11_999],
    ["a card request already asks for it", null],
  ])("MUTATION: %s: nothing is queued", async (_why, settledTotalCents) => {
    attempt("ninety", byHand);
    await expect(askAlone(3_000, settledTotalCents)).resolves.toEqual(heldBack("ninety"));
    expect(queuedNow()).toEqual([]);
  });

  it("MUTATION: the marked sum is not certain: nothing is queued", async () => {
    attempt("ninety", byHand);
    attempt("other", { requestPayload: billing(5_000) });
    await expect(askAlone(3_000, 12_000)).resolves.toEqual(heldBack("ninety"));
    expect(queuedNow()).toEqual([]);
  });

  it("MUTATION: this share's own invoice was marked: it is not queued again", async () => {
    sent("ninety", 9_000);
    attempt("thirty", { ...onItsOwn("share-now"), ...byHand });
    await expect(askAlone(3_000, 12_000)).resolves.toEqual(heldBack("thirty"));
    expect(queuedNow()).toEqual([]);
  });

  it("with no mark it goes beside the invoice already sent, whatever the total", async () => {
    sent("ninety", 9_000);
    await expect(askAlone(3_000, null)).resolves.toMatchObject({ queueOperationId: "queued-now", outcome: "covers-total" });
  });
});

describe("a queued invoice raised in place", () => {
  const raise = () => restatePendingSupplementaryInvoiceAmount({ bookingModificationId: "edit-1", priceDiffCents: 13_000, changeFeeCents: 0 });
  const queued = () => attempt("hundred", { status: "PENDING", lastErrorCode: null, requestPayload: billing(10_000) });

  it("MUTATION: takes the change's key in a transaction of its own before it reads", async () => {
    queued();
    await expect(raise()).resolves.toEqual({ restated: 1, alreadyCovering: 0 });
    expect(world.transactions).toBe(1);
    expect(world.keys).toEqual(["edit-1"]);
  });

  it.each(marks)("MUTATION: is left as it is beside a $90.00 marked %s", async (_which, mark) => {
    const row = queued();
    attempt("ninety", mark);
    await expect(raise()).resolves.toEqual({ restated: 0, alreadyCovering: 0 });
    expect(row.requestPayload).toEqual(billing(10_000));
  });
});
