/**
 * ALP-1179 (`INV-PAY-183`): when a settling share may be billed beside an
 * invoice whose reply was lost. Xero took $90.00, its answer never arrived, and
 * a $30.00 share settles: the repeat is stood in for, and each way what it left
 * can differ from what was stored is changed in turn. The same sequence through
 * the real queue, worker and sender is in
 * `xero-supplementary-invoice-races.realdb.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Stored = Record<string, unknown>;
const db = vi.hoisted(() => ({
  operations: [] as Stored[],
  links: [] as Stored[],
  changes: [] as Stored[],
  task: null as { completedAt: Date | null } | null,
  retry: vi.fn(),
}));
vi.mock("@/lib/prisma", async () => {
  const { matchesWhere } = await import("./support/prisma-where");
  const find = (rows: () => Stored[]) => ({
    findMany: async ({ where }: { where: Stored }) => structuredClone(rows().filter((row) => matchesWhere(row, where))),
    findUnique: async ({ where }: { where: { id: string } }) => rows().find((row) => row.id === where.id) ?? null,
  });
  return {
    prisma: {
      xeroSyncOperation: find(() => db.operations),
      xeroObjectLink: find(() => db.links),
      bookingModification: { ...find(() => db.changes), findMany: async () => db.changes },
      manualRefundTask: { findUnique: async () => db.task, findMany: async () => [] },
    },
  };
});
vi.mock("@/lib/xero-operation-retry", () => ({ retryXeroSyncOperation: db.retry }));

import { CREATE_SENDING_KEY, type CreateSendingStamp } from "@/lib/xero-supplementary-invoice-attempts";
import { buildXeroSupplementaryInvoiceKey } from "@/lib/xero-supplementary-invoice-key";
import { repeatUnansweredInvoiceForShare } from "@/lib/xero-supplementary-invoice-share-repeat";
import { SUPPLEMENTARY_INVOICE_CREATE_WHERE } from "@/lib/xero-supplementary-invoice-statuses";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const CHANGE = "edit-1";
const SENT_AT = new Date("2026-07-01T00:00:00.000Z");
const at = (seconds: number) => new Date(SENT_AT.getTime() + seconds * 1_000);
const KEY = buildXeroSupplementaryInvoiceKey({ localModel: "BookingModification", localId: CHANGE, priceDiffCents: 9_000, changeFeeCents: 0 });
const BODY = [{ type: "ACCREC", date: "2026-07-01", contact: { contactID: "contact-1" }, lineItems: [{ quantity: 1, unitAmount: 90 }] }];

const stamp = (over: Partial<CreateSendingStamp> = {}): CreateSendingStamp => ({
  claimStartedAt: null, sentAt: SENT_AT.toISOString(), firstSentAt: SENT_AT.toISOString(), keyFirstUsedAt: SENT_AT.toISOString(),
  earlierSendUnanswered: false, key: KEY, cents: 9_000, billedChangeIds: [CHANGE], ...over,
});
const base = {
  direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", queueType: null, localModel: "BookingModification", localId: CHANGE,
  correlationKey: KEY, xeroObjectId: null, responsePayload: null, lastErrorCode: null, replayable: true, manuallyResolvedAt: null, startedAt: SENT_AT, completedAt: at(30), createdAt: SENT_AT,
};
/** The queued $90.00 row whose send Xero never answered. */
function lostNinety(request: Stored = {}, over: Stored = {}): Stored {
  const row = {
    ...base, id: "queued", status: "FAILED", queueType: SUPPLEMENTARY_INVOICE_CREATE_WHERE.queueType, ...over,
    requestPayload: { queueType: SUPPLEMENTARY_INVOICE_CREATE_WHERE.queueType, bookingId: "booking-1", priceDiffCents: 9_000, changeFeeCents: 0, bookingModificationId: CHANGE, recordPayment: false, paymentIntentId: null,
      [CREATE_SENDING_KEY]: stamp(), invoices: BODY, invoicesStoredAsSent: true, priceLines: null, ...request },
  };
  db.operations.push(row);
  return row;
}

type Finished = Stored & { requestPayload: Stored; responsePayload: Stored };
/** What a repeat Xero answered leaves: its own finished row and the invoice's link, and the payment where one was asked for. */
function answered(paid: boolean) {
  const finished: Finished = {
    ...base, id: "retry", status: "SUCCEEDED", xeroObjectId: "invoice-90", completedAt: at(61), createdAt: at(60),
    requestPayload: { supplementaryRetry: { sourceId: "queued", cents: 9_000, billedChangeIds: [CHANGE], repeatsUnansweredSend: true }, [CREATE_SENDING_KEY]: stamp({ sentAt: at(60).toISOString() }), invoices: structuredClone(BODY) },
    responsePayload: { invoice: { invoices: [{ invoiceID: "invoice-90", total: 90, status: "AUTHORISED", contact: { contactID: "contact-1" } }] }, payment: paid ? { paymentID: "payment-90" } : null, paymentError: null, paymentSkipped: !paid },
  };
  const link: Stored = { localModel: "BookingModification", localId: CHANGE, xeroObjectType: "INVOICE", xeroObjectId: "invoice-90", role: "SUPPLEMENTARY_INVOICE", active: true, metadata: null };
  const payment: Stored = { ...link, xeroObjectType: "PAYMENT", xeroObjectId: "payment-90", role: "SUPPLEMENTARY_INVOICE_PAYMENT", metadata: { invoiceId: "invoice-90", amountCents: 9_000 } };
  db.operations.push(finished);
  db.links.push(link, ...(paid ? [payment] : []));
  return { finished, link, payment, queued: db.operations.find((row) => row.id === "queued") as Finished };
}
/** Xero answers the repeat, and `change` moves one thing before the comparison reads it. */
const answers = (paid = false, change: (left: ReturnType<typeof answered>) => void = () => {}) =>
  db.retry.mockImplementation(async () => {
    change(answered(paid));
    return { message: "Retried", retryRowId: "retry" };
  });

const settle = (totalCents = 12_000, shareCents = 3_000) =>
  repeatUnansweredInvoiceForShare({ bookingModificationId: CHANGE, reviewTaskId: "task-1", totalCents, shareCents, createdByMemberId: "officer", format: CLUB_FORMAT_TEST });

beforeEach(() => {
  vi.setSystemTime(at(60));
  db.operations = [];
  db.links = [];
  db.changes = [{ id: CHANGE, priceDiffCents: 0, changeFeeCents: 0 }];
  db.task = { completedAt: at(59) };
  db.retry.mockReset();
});
afterEach(() => {
  vi.setSystemTime(SENT_AT);
});

describe("asking Xero once more before a share is billed", () => {
  it("asks for the lost invoice again, once, and the share may be billed beside it", async () => {
    lostNinety();
    answers();
    expect(await settle()).toBe(true);
    expect(db.retry.mock.calls).toEqual([["queued", CLUB_FORMAT_TEST, { createdByMemberId: "officer", repeatForShare: { reviewTaskId: "task-1", cents: 3_000 } }]]);
  });

  it("clicks the newest failed attempt of the key", async () => {
    lostNinety();
    db.operations.push({ ...base, id: "earlier-retry", status: "FAILED", createdAt: at(40), requestPayload: { supplementaryRetry: { sourceId: "queued", cents: 9_000, billedChangeIds: [CHANGE], repeatsUnansweredSend: true } } });
    answers();
    expect(await settle()).toBe(true);
    expect(db.retry.mock.calls[0]![0]).toBe("earlier-retry");
  });

  it.each([
    ["Xero may have forgotten the key", () => (lostNinety(), vi.setSystemTime(at(301)))],
    ["the row is queued again", () => lostNinety({}, { status: "PENDING" })],
    ["the row is running", () => lostNinety({}, { status: "RUNNING" })],
    ["another attempt waits for a card payment", () => (lostNinety(), db.operations.push({ ...base, id: "other", status: "WAITING_PAYMENT", requestPayload: null }))],
    ["an officer resolved it", () => lostNinety({}, { manuallyResolvedAt: at(40) })],
    ["an officer marked it non-replayable", () => lostNinety({}, { replayable: false })],
    ["the row does not say its body is word for word what was sent", () => lostNinety({ invoicesStoredAsSent: undefined })],
    ["storing changed the body", () => lostNinety({ invoicesStoredAsSent: false })],
    ["Xero answered every send", () => lostNinety({ [CREATE_SENDING_KEY]: undefined, invoices: undefined }, { responsePayload: { response: { statusCode: 400 } } })],
    ["no queued request survives", () => db.operations.push({ ...base, id: "old", status: "FAILED", requestPayload: { [CREATE_SENDING_KEY]: stamp(), invoices: BODY, invoicesStoredAsSent: true } })],
  ] as Array<[string, () => unknown]>)("asks nothing where %s", async (_why, seed) => {
    seed();
    expect(await settle()).toBe(false);
    expect(db.retry).not.toHaveBeenCalled();
  });

  it.each([
    ["no review task", { reviewTaskId: null, shareCents: 3_000 }],
    ["no one share", { reviewTaskId: "task-1", shareCents: null }],
    ["a share of nothing", { reviewTaskId: "task-1", shareCents: 0 }],
  ])("MUTATION: asks nothing for a caller holding %s", async (_which, share) => {
    lostNinety();
    answers();
    expect(await repeatUnansweredInvoiceForShare({ bookingModificationId: CHANGE, totalCents: 12_000, format: CLUB_FORMAT_TEST, ...share })).toBe(false);
    expect(db.retry).not.toHaveBeenCalled();
  });

  it("leaves the share to an officer where the repeat is refused or fails, and never throws", async () => {
    lostNinety();
    db.retry.mockRejectedValue(new Error("socket hang up"));
    expect(await settle()).toBe(false);
    db.retry.mockResolvedValue({ message: "Queued" });
    expect(await settle()).toBe(false);
  });
});

describe("what came back is held to what was stored", () => {
  it.each([
    [12_000, 3_000, true],
    [14_000, 2_000, true],
    [11_999, 3_000, false],
    [12_000, 12_000, false],
  ])("settled total %i with a share of %i: billed %s", async (total, share, billed) => {
    lostNinety();
    answers();
    expect(await settle(total, share)).toBe(billed);
  });

  it("an invoice paid meanwhile is still that invoice", async () => {
    lostNinety();
    answers(false, (left) => (invoiceIn(left)[0]!.status = "PAID"));
    expect(await settle()).toBe(true);
  });

  it("a request that records its card payment is matched by that payment", async () => {
    lostNinety({ recordPayment: true, paymentIntentId: "pi_1" });
    answers(true);
    expect(await settle()).toBe(true);
  });

  type Left = ReturnType<typeof answered>;
  const invoiceIn = (left: Left) => (left.finished.responsePayload.invoice as { invoices: Stored[] }).invoices;
  const stampOf = (row: Finished) => row.requestPayload[CREATE_SENDING_KEY] as Stored;
  it.each([
    ["the retry's invoice is in Xero with its payment left", (left) => (left.finished.status = "PARTIAL")],
    ["the retry's row holds no invoice", (left) => (left.finished.xeroObjectId = null)],
    ["the retry's row holds no send of its own", (left) => (stampOf(left.finished).sentAt = null)],
    ["the retry's row is on another change", (left) => (left.finished.localId = "edit-2")],
    ["the lost send billed another change too", (left) => (stampOf(left.queued).billedChangeIds = [CHANGE, "edit-2"])],
    ["the retry billed another change too", (left) => (stampOf(left.finished).billedChangeIds = [CHANGE, "edit-2"])],
    ["the invoice's link is gone", (left) => (left.link.active = false)],
    ["the invoice's link is another invoice's", (left) => (left.link.xeroObjectId = "invoice-other")],
    ["the invoice was voided", (left) => (left.link.metadata = { status: "VOIDED" })],
    ["it went under another key", (left) => (stampOf(left.finished).key = `${KEY}-other`)],
    ["the retry's body is not the stored one", (left) => ((left.finished.requestPayload.invoices as Stored[])[0]!.date = "2026-07-02")],
    ["Xero answered with two invoices", (left) => invoiceIn(left).push({ invoiceID: "invoice-2", total: 90 })],
    ["Xero's answer names another invoice", (left) => (invoiceIn(left)[0]!.invoiceID = "invoice-other")],
    ["Xero's total is another", (left) => (invoiceIn(left)[0]!.total = 90.01)],
    ["Xero gave no total", (left) => delete invoiceIn(left)[0]!.total],
    ["the invoice was voided in Xero, which nothing here has heard of", (left) => (invoiceIn(left)[0]!.status = "VOIDED")],
    ["the invoice is a draft in Xero", (left) => (invoiceIn(left)[0]!.status = "DRAFT")],
    ["Xero's answer gives no status", (left) => delete invoiceIn(left)[0]!.status],
    ["the invoice is on another contact", (left) => (invoiceIn(left)[0]!.contact = { contactID: "contact-2" })],
    ["Xero's answer names no contact", (left) => delete invoiceIn(left)[0]!.contact],
    ["the stored request names no contact", (left) => [left.queued, left.finished].forEach((row) => delete (row.requestPayload.invoices as Stored[])[0]!.contact) as never],
    ["the stored lines come to another amount", (left) => [left.queued, left.finished].forEach((row) => (row.requestPayload.invoices = [{ ...BODY[0], lineItems: [{ quantity: 1, unitAmount: 89 }] }]))],
    ["the lost send's stamp holds another amount", (left) => (stampOf(left.queued).cents = 8_900)],
    ["the retry's stamp holds another amount", (left) => (stampOf(left.finished).cents = 8_900)],
    ["the queued amount changed", (left) => (left.queued.requestPayload = { ...left.queued.requestPayload, priceDiffCents: 12_000 })],
    ["the lost send went after this share was settled", () => (db.task = { completedAt: SENT_AT })],
    ["this share's task is gone", () => (db.task = null)],
    ["a payment was recorded that was not asked for", (left) => (left.finished.responsePayload.payment = { paymentID: "payment-90" })],
    ["the answer does not say the payment was left out", (left) => delete left.finished.responsePayload.paymentSkipped],
  ] as Array<[string, (left: Left) => unknown]>)("not billed where %s", async (_why, change) => {
    lostNinety();
    answers(false, change);
    expect(await settle()).toBe(false);
    expect(db.retry).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the invoice was raised unpaid", (left) => Object.assign(left.finished.responsePayload, { payment: null, paymentSkipped: true })],
    ["its payment failed", (left) => (left.finished.responsePayload.paymentError = { message: "refused" })],
    ["its payment is not linked", (left) => (left.payment.active = false)],
    ["the linked payment is of another amount", (left) => (left.payment.metadata = { invoiceId: "invoice-90", amountCents: 8_900 })],
    ["the linked payment is on another invoice", (left) => (left.payment.metadata = { invoiceId: "invoice-other", amountCents: 9_000 })],
    ["the linked payment is another one", (left) => (left.payment.xeroObjectId = "payment-other")],
    ["the request now names another card payment", (left) => (left.queued.requestPayload = { ...left.queued.requestPayload, paymentIntentId: "pi_2" })],
    ["the request was set unpaid meanwhile", (left) => (left.queued.requestPayload = { ...left.queued.requestPayload, recordPayment: false })],
  ] as Array<[string, (left: Left) => unknown]>)("not billed, where the request records its card payment, and %s", async (_why, change) => {
    lostNinety({ recordPayment: true, paymentIntentId: "pi_1" });
    answers(true, change);
    expect(await settle()).toBe(false);
  });

  it("MUTATION: not billed where the queued request's own figures come to another amount than was sent", async () => {
    lostNinety({ priceDiffCents: 8_900 });
    answers();
    expect(await settle()).toBe(false);
    expect(db.retry).toHaveBeenCalledTimes(1);
  });

  it("not billed where a sibling request set the invoice unpaid, though the lost send asked to record its payment", async () => {
    lostNinety({ recordPayment: true, paymentIntentId: "pi_1" });
    lostNinety({ [CREATE_SENDING_KEY]: undefined, invoices: undefined }, { id: "sibling", createdAt: at(-10), responsePayload: { response: { statusCode: 400 } } });
    answers(false);
    expect(await settle()).toBe(false);
  });
});
