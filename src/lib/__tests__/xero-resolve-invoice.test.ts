/**
 * ALP-1198 (`INV-INT-058`): what Resolve asks of an officer about a booking's own
 * invoice, or a change's extra invoice, that Xero never answered for: the number
 * is asked for and checked before anything is written, and a refusal writes
 * nothing. The database half is `xero-unanswered-answers.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { XeroSyncOperation } from "@prisma/client";

const m = vi.hoisted(() => ({
  prisma: {
    payment: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), findFirst: vi.fn() },
    booking: { findUnique: vi.fn(), findFirst: vi.fn() },
    xeroSyncOperation: { findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    xeroObjectLink: { findFirst: vi.fn() },
    paymentTransaction: { findFirst: vi.fn() },
    memberSubscription: { findFirst: vi.fn() },
    membershipSubscriptionCharge: { findMany: vi.fn() },
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  },
  getInvoices: vi.fn(),
  order: [] as string[],
  owner: vi.fn(),
  enqueueRetry: vi.fn(),
  processRetries: vi.fn(),
  after: [] as Array<() => Promise<void>>,
  precheck: vi.fn(),
  retrySince: vi.fn(),
  claimMark: vi.fn(),
  markAttempt: vi.fn(),
  source: vi.fn(),
  organiser: vi.fn(),
  upsertLink: vi.fn(),
  reconcile: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: m.prisma }));
vi.mock("@/lib/xero-api-client", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-client")),
  getAuthenticatedXeroClient: async () => ({ xero: { accountingApi: { getInvoices: m.getInvoices } }, tenantId: "tenant" }),
  callXeroApi: async (call: () => Promise<unknown>) => call(),
}));
vi.mock("@/lib/bank-refund-void-answer", () => ({ readPaymentHandMadeNoteExpectation: m.owner }));
vi.mock("@/lib/payment-transactions", () => ({ lockPaymentForRefundedTotal: async () => void m.order.push("payment row") }));
vi.mock("@/lib/schedule-after-response", () => ({ scheduleAfterResponse: (run: () => Promise<void>) => void m.after.push(run) }));
vi.mock("@/lib/xero-operation-queue", () => ({ enqueueXeroSyncOperationRetry: m.enqueueRetry, processQueuedXeroOperationRetries: m.processRetries }));
vi.mock("@/lib/xero-operation-resolve-guards", () => ({
  resolvePrecheckRefusal: m.precheck, findRetryRunningOrSince: m.retrySince, claimResolvedInXeroMark: m.claimMark,
  overtakenMarkRefusal: () => "Another attempt is on its way.",
}));
vi.mock("@/lib/xero-supplementary-invoice-mark", () => ({ markSupplementaryInvoiceAttempt: m.markAttempt }));
vi.mock("@/lib/xero-supplementary-invoice-retry-source", () => ({
  findSupplementaryRetrySource: m.source, isRetriedCreate: (row: { queueType: string | null }) => row.queueType === "SUPPLEMENTARY_INVOICE",
}));
vi.mock("@/lib/organiser-billing", () => ({ resolveOrganiserBilling: m.organiser }));
vi.mock("@/lib/xero-sync", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/xero-sync")), upsertXeroObjectLink: m.upsertLink }));
vi.mock("@/lib/xero-inbound/invoice", () => ({ reconcileXeroInvoice: m.reconcile }));

import { buildXeroBookingInvoiceCorrelationKey } from "@/lib/xero-booking-invoice-key";
import { namesItsInvoice, requestNamingInvoice } from "@/lib/xero-booking-invoice-mark";
import { answerInvoiceResolve, resolveInvoicePrompt } from "@/lib/xero-resolve-invoice";
import {
  RESOLVE_BOOKING_INVOICE_NOT_OWED_MESSAGE, RESOLVE_BOOKING_INVOICE_NUMBER_REQUIRED_MESSAGE, RESOLVE_EXTRA_INVOICE_ANSWER_REQUIRED_MESSAGE,
  RESOLVE_EXTRA_INVOICE_ONE_ANSWER_MESSAGE, RESOLVE_EXTRA_INVOICE_OTHER_WAY_MESSAGE, RESOLVE_INVOICE_BUSY_MESSAGE, RESOLVE_INVOICE_CHANGED_MESSAGE,
  RESOLVE_INVOICE_NOT_ASKED_MESSAGE, RESOLVE_INVOICE_NO_REQUEST_MESSAGE, bookingInvoiceAlreadyLinkedMessage, bookingInvoiceAlreadyNamedMessage,
  bookingInvoiceBeingLinkedMessage, bookingInvoiceLinkWaitsMessage, extraInvoiceLinkedMessage, extraInvoiceLinkedUnreadMessage, invoiceUsedElsewhereMessage,
} from "@/lib/xero-resolve-invoice-copy";

/** The stored request of a row an officer named an invoice on. */
const requestPayloadNamingInvoice = (request: unknown) => requestNamingInvoice(request, "officer");

const READ_AT = new Date("2026-07-01T00:00:00.000Z");
/** A request for $200.00, in two lines, to the member's contact. */
const REQUEST = { invoices: [{ contact: { contactID: "contact-1" }, lineItems: [{ quantity: 2, unitAmount: 90 }, { quantity: 1, unitAmount: 20 }] }] };

const row = (over: Partial<XeroSyncOperation> = {}) =>
  ({
    id: "op_1", direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "Payment", localId: "pay_1",
    correlationKey: buildXeroBookingInvoiceCorrelationKey("booking_1"), queueType: "BOOKING_INVOICE", status: "FAILED",
    lastErrorCode: "XERO_WRITE_UNANSWERED", manuallyResolvedAt: null, xeroObjectId: null, xeroObjectNumber: null, requestPayload: REQUEST,
    createdAt: READ_AT, updatedAt: READ_AT, ...over,
  }) as unknown as XeroSyncOperation;
const extra = (over: Partial<XeroSyncOperation> = {}) =>
  row({ queueType: "SUPPLEMENTARY_INVOICE", localModel: "BookingModification", localId: "edit_1", correlationKey: "extra-key", ...over });
const payment = (over: object = {}) => ({
  id: "pay_1", bookingId: "clxaaaaa1111", xeroInvoiceId: null, xeroInvoiceNumber: null, source: "INTERNET_BANKING", manuallyMarkedPaidAt: null,
  booking: { organiserSettled: false, parentBookingId: null, importRow: null }, ...over,
});
/** The invoice as Xero answers for its number. */
const found = (over: object = {}) => ({ invoiceID: "inv-1", invoiceNumber: "INV-0042", type: "ACCREC", status: "AUTHORISED", total: 200, currencyCode: "NZD", contact: { contactID: "contact-1" }, date: "2026-07-01", ...over });
const inXero = (...invoices: object[]) => m.getInvoices.mockResolvedValue({ body: { invoices } });

const audit = { audit: vi.fn(async () => undefined), auditFailure: vi.fn(async () => undefined) };
const answer = (operation: XeroSyncOperation, offered: { invoiceNumber?: string; billedAnotherWay?: true } = {}) =>
  answerInvoiceResolve({ operation, offered, readAt: READ_AT, reason: "Found it in Xero", resolvedById: "officer", beside: [] as never }, audit);
const refused = (status: number, message: string | RegExp) => ({ refused: { status, message: typeof message === "string" ? message : expect.stringMatching(message) } });
/** Nothing was recorded, and the refusal was audited. */
const nothingWritten = () => {
  expect(m.prisma.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
  expect(m.upsertLink).not.toHaveBeenCalled();
  expect(m.enqueueRetry).not.toHaveBeenCalled();
  expect(audit.audit).not.toHaveBeenCalled();
  expect(audit.auditFailure).toHaveBeenCalledTimes(1);
};

beforeEach(() => {
  vi.resetAllMocks();
  m.order.length = 0;
  m.after.length = 0;
  m.prisma.$transaction.mockImplementation(async (run: (tx: typeof m.prisma) => unknown) => run(m.prisma));
  m.prisma.$executeRaw.mockImplementation(async () => m.order.push("lock(1)"));
  m.prisma.payment.findUnique.mockResolvedValue(payment());
  m.prisma.payment.findUniqueOrThrow.mockResolvedValue(payment());
  m.prisma.xeroSyncOperation.findUnique.mockImplementation(async () => row());
  m.prisma.xeroSyncOperation.updateMany.mockImplementation(async () => (m.order.push("claim"), { count: 1 }));
  for (const table of [m.prisma.payment, m.prisma.xeroSyncOperation, m.prisma.xeroObjectLink, m.prisma.paymentTransaction, m.prisma.memberSubscription]) table.findFirst.mockResolvedValue(null);
  m.prisma.membershipSubscriptionCharge.findMany.mockResolvedValue([]);
  m.owner.mockResolvedValue({ xeroInvoiceId: null, ownerXeroContactId: "contact-1" });
  m.precheck.mockResolvedValue(null);
  m.retrySince.mockResolvedValue(null);
  inXero(found());
});

describe("a booking's own invoice", () => {
  it("names the checked invoice on the row, under lock(1) and the payment's row, then queues the row's own Retry", async () => {
    expect(await answer(row(), { invoiceNumber: "INV-0042" })).toEqual({
      message: bookingInvoiceBeingLinkedMessage("INV-0042"),
      metadata: { paymentId: "pay_1", invoiceId: "inv-1", invoiceNumber: "INV-0042", amountCents: 20_000, linkingQueued: true },
    });
    expect(m.order).toEqual(["lock(1)", "payment row", "claim"]);
    const claim = m.prisma.xeroSyncOperation.updateMany.mock.calls[0]![0];
    expect(claim.where).toEqual({ id: "op_1", status: "FAILED", updatedAt: READ_AT, manuallyResolvedAt: null });
    expect(claim.data).toMatchObject({ xeroObjectType: "INVOICE", xeroObjectId: "inv-1", xeroObjectNumber: "INV-0042", requestPayload: requestPayloadNamingInvoice(REQUEST) });
    expect(claim.data).not.toHaveProperty("manuallyResolvedAt");
    expect(m.enqueueRetry).toHaveBeenCalledWith("op_1", { createdByMemberId: "officer" });
    expect(m.processRetries).not.toHaveBeenCalled();
    await m.after[0]!();
    expect(m.processRetries).toHaveBeenCalledWith({ limit: 1 }, expect.anything());
    expect(audit.audit).toHaveBeenCalledTimes(1);
  });

  it("says to press Retry where the linking could not be queued, and a failure to start it later is only logged", async () => {
    m.enqueueRetry.mockRejectedValueOnce(new Error("queue down"));
    expect(await answer(row(), { invoiceNumber: "INV-0042" })).toMatchObject({ message: bookingInvoiceLinkWaitsMessage("INV-0042"), metadata: { linkingQueued: false } });
    expect(m.after).toHaveLength(0);
    await answer(row(), { invoiceNumber: "INV-0042" });
    m.processRetries.mockRejectedValueOnce(new Error("Xero down"));
    await expect(m.after[0]!()).resolves.toBeUndefined();
  });

  it.each<[string, () => void, XeroSyncOperation, string | undefined, number, string | RegExp]>([
    ["no number", () => undefined, row(), undefined, 400, RESOLVE_BOOKING_INVOICE_NUMBER_REQUIRED_MESSAGE],
    ["a payment that has gone", () => m.prisma.payment.findUnique.mockResolvedValue(null), row(), "INV-0042", 409, RESOLVE_INVOICE_CHANGED_MESSAGE],
    ["a booking with another invoice on record", () => m.prisma.payment.findUnique.mockResolvedValue(payment({ xeroInvoiceId: "inv-9", xeroInvoiceNumber: "INV-0009" })), row(), "INV-0042", 409, bookingInvoiceAlreadyLinkedMessage("INV-0009")],
    ["a row already named", () => undefined, row({ xeroObjectId: "inv-1", xeroObjectNumber: "INV-0042", requestPayload: requestPayloadNamingInvoice(REQUEST) as never }), "INV-0042", 409, bookingInvoiceAlreadyNamedMessage("INV-0042")],
    ["a booking marked paid by hand", () => m.prisma.payment.findUnique.mockResolvedValue(payment({ manuallyMarkedPaidAt: READ_AT })), row(), "INV-0042", 409, RESOLVE_BOOKING_INVOICE_NOT_OWED_MESSAGE],
    ["a joiner whose organiser pays", () => m.prisma.payment.findUnique.mockResolvedValue(payment({ booking: { organiserSettled: true, parentBookingId: "parent", importRow: null } })), row(), "INV-0042", 409, RESOLVE_BOOKING_INVOICE_NOT_OWED_MESSAGE],
    ["a row that stored no request", () => undefined, row({ requestPayload: null }), "INV-0042", 409, RESOLVE_INVOICE_NO_REQUEST_MESSAGE],
    ["a run still going", () => m.precheck.mockResolvedValue("A retry is running."), row(), "INV-0042", 409, "A retry is running."],
    ["an invoice that is not there", () => inXero(), row(), "INV-0042", 409, /INV-0042/],
    ["a voided invoice", () => inXero(found({ status: "VOIDED" })), row(), "INV-0042", 409, /INV-0042/],
    ["a supplier's bill", () => inXero(found({ type: "ACCPAY" })), row(), "INV-0042", 409, "Invoice INV-0042 is not a sales invoice in Xero, so it does not match this request."],
    ["another member's invoice", () => inXero(found({ contact: { contactID: "contact-2" } })), row(), "INV-0042", 409, /is for a different contact in Xero/],
    ["an invoice of one cent less", () => inXero(found({ total: 199.99 })), row(), "INV-0042", 409, /199\.99.*200\.00/],
    ["an invoice recorded for something else", () => m.prisma.xeroObjectLink.findFirst.mockResolvedValue({ id: "link" }), row(), "INV-0042", 409, invoiceUsedElsewhereMessage("INV-0042")],
    ["an invoice that bills another payment", () => m.prisma.payment.findFirst.mockResolvedValue({ id: "pay_2" }), row(), "INV-0042", 409, invoiceUsedElsewhereMessage("INV-0042")],
    ["a row that moved while Xero was read", () => m.prisma.xeroSyncOperation.findUnique.mockResolvedValue(row({ updatedAt: new Date(READ_AT.getTime() + 1) })), row(), "INV-0042", 409, RESOLVE_INVOICE_CHANGED_MESSAGE],
    ["a retry that ran beside it", () => m.retrySince.mockResolvedValue({ id: "retry" }), row(), "INV-0042", 409, RESOLVE_INVOICE_CHANGED_MESSAGE],
    ["a booking linked beside it", () => m.prisma.payment.findUniqueOrThrow.mockResolvedValue(payment({ xeroInvoiceId: "inv-9" })), row(), "INV-0042", 409, RESOLVE_INVOICE_CHANGED_MESSAGE],
    // MUTATION: `settledAnotherWay` no longer asked again under the lock.
    ["a booking marked paid by hand while Xero was read", () => m.prisma.payment.findUniqueOrThrow.mockResolvedValue(payment({ manuallyMarkedPaidAt: READ_AT })), row(), "INV-0042", 409, RESOLVE_BOOKING_INVOICE_NOT_OWED_MESSAGE],
  ])("refuses %s, and writes nothing", async (_name, arrange, operation, invoiceNumber, status, message) => {
    arrange();
    expect(await answer(operation, { invoiceNumber })).toEqual(refused(status, message));
    nothingWritten();
  });

  it("refuses when the claim is lost, and starts no linking", async () => {
    m.prisma.xeroSyncOperation.updateMany.mockResolvedValue({ count: 0 });
    expect(await answer(row(), { invoiceNumber: "INV-0042" })).toEqual(refused(409, RESOLVE_INVOICE_CHANGED_MESSAGE));
    expect(m.enqueueRetry).not.toHaveBeenCalled();
  });

  it("asks nothing where the booking's invoice is linked already, or the row failed with an answer", async () => {
    m.prisma.payment.findUnique.mockResolvedValue(payment({ xeroInvoiceId: "inv-1", xeroInvoiceNumber: "INV-0042" }));
    expect(await answer(row())).toBeNull();
    expect(await answer(row(), { invoiceNumber: "INV-0042" })).toBeNull();
    expect(await answer(row({ lastErrorCode: "400" }))).toBeNull();
    expect(await answer(row({ lastErrorCode: "400" }), { invoiceNumber: "INV-0042" })).toEqual(refused(409, RESOLVE_INVOICE_NOT_ASKED_MESSAGE));
    expect(await answer(row({ lastErrorCode: "400" }), { billedAnotherWay: true })).toEqual(refused(409, RESOLVE_INVOICE_NOT_ASKED_MESSAGE));
  });
});

describe("an invoice whose reference names another booking", () => {
  const anothers = (number: string, reference: string, purpose: string) => `Invoice ${number} is for another booking: its reference in Xero is "${reference}". So it does not ${purpose}. Check the number. If it is the right invoice, correct its reference in Xero first.`;
  beforeEach(() => {
    m.prisma.booking.findFirst.mockResolvedValue({ id: "clxbbbbb2222" });
    m.source.mockResolvedValue({ payload: { bookingId: "clxaaaaa1111", priceDiffCents: 20_000, changeFeeCents: 0 } });
    m.prisma.booking.findUnique.mockResolvedValue({ id: "clxaaaaa1111", payment: null });
    m.organiser.mockResolvedValue(null);
  });

  it.each([
    ["a booking's own", row(), "match this request"],
    ["an extra", extra(), "bill this change"],
  ])("is refused for %s invoice, and nothing is recorded", async (_name, operation, purpose) => {
    inXero(found({ reference: "Booking clxbbbbb" }));
    expect(await answer(operation, { invoiceNumber: "INV-0042" })).toEqual(refused(409, anothers("INV-0042", "Booking clxbbbbb", purpose)));
    nothingWritten();
  });

  it.each([
    ["a booking's own", row(), "match this request"],
    ["an extra", extra(), "bill this change"],
  ])("MUTATION: nor is a membership fee's taken for %s invoice", async (_name, operation, purpose) => {
    m.prisma.booking.findFirst.mockResolvedValue(null);
    m.prisma.membershipSubscriptionCharge.findMany.mockResolvedValue([{ xeroInvoiceId: null, invoiceReference: "MEMSUB-charge-1" }]);
    inXero(found({ reference: "MEMSUB-charge-1" }));
    expect(await answer(operation, { invoiceNumber: "INV-0042" })).toEqual(refused(409, anothers("INV-0042", "MEMSUB-charge-1", purpose).replace("another booking", "a membership fee")));
    nothingWritten();
  });

  it.each(["Booking clxaaaaa", undefined, "", "Winter stay"])("%j is this booking's, or a person's own words, and is taken", async (reference) => {
    inXero(found({ reference }));
    expect(await answer(row(), { invoiceNumber: "INV-0042" })).toMatchObject({ message: bookingInvoiceBeingLinkedMessage("INV-0042") });
  });
});

describe("a booking change's extra invoice", () => {
  beforeEach(() => {
    m.source.mockResolvedValue({ payload: { bookingId: "booking_1", priceDiffCents: 20_000, changeFeeCents: 0 } });
    m.prisma.booking.findUnique.mockResolvedValue({ id: "booking_1", payment: null });
    m.organiser.mockResolvedValue(null);
    m.claimMark.mockResolvedValue(true);
    m.markAttempt.mockImplementation(async (_operation: unknown, _beside: unknown, { write }: { write: (tx: unknown) => Promise<boolean> }) => ({ outcome: (await write(m.prisma)) ? "marked" : "lost" }));
  });

  it("links the checked invoice with the mark, and takes up what is paid on it", async () => {
    expect(await answer(extra(), { invoiceNumber: "INV-0042" })).toEqual({
      message: extraInvoiceLinkedMessage("INV-0042"), metadata: { invoiceId: "inv-1", invoiceNumber: "INV-0042", amountCents: 20_000, paymentsRead: true },
    });
    expect(m.upsertLink).toHaveBeenCalledWith(
      expect.objectContaining({ localModel: "BookingModification", localId: "edit_1", xeroObjectId: "inv-1", role: "SUPPLEMENTARY_INVOICE", metadata: undefined }), { store: m.prisma });
    expect(m.reconcile).toHaveBeenCalledWith("inv-1", expect.anything());
  });

  it("carries an organiser's billing on the link, and says when the payment could not be read", async () => {
    m.organiser.mockResolvedValue({ combinedInvoiceId: "combined-1" });
    m.reconcile.mockRejectedValue(new Error("Xero down"));
    expect(await answer(extra(), { invoiceNumber: "INV-0042" })).toMatchObject({ message: extraInvoiceLinkedUnreadMessage("INV-0042"), metadata: { paymentsRead: false } });
    expect(m.upsertLink.mock.calls[0]![0].metadata).toEqual({ organiserBilling: true, priceDiffCents: 20_000, changeFeeCents: 0, combinedInvoiceId: "combined-1", bookingId: "booking_1" });
  });

  it("billed another way: the mark alone, and nothing is read from Xero", async () => {
    expect(await answer(extra(), { billedAnotherWay: true })).toEqual({ message: RESOLVE_EXTRA_INVOICE_OTHER_WAY_MESSAGE, metadata: { billedAnotherWay: true } });
    expect(m.claimMark).toHaveBeenCalledWith(expect.objectContaining({ id: "op_1", reason: "Found it in Xero", resolvedById: "officer" }), m.prisma);
    expect(m.getInvoices).not.toHaveBeenCalled();
    expect(m.upsertLink).not.toHaveBeenCalled();
  });

  it.each<[string, () => void, XeroSyncOperation, { invoiceNumber?: string; billedAnotherWay?: true }, number, string]>([
    ["no answer", () => undefined, extra(), {}, 400, RESOLVE_EXTRA_INVOICE_ANSWER_REQUIRED_MESSAGE],
    ["both answers", () => undefined, extra(), { invoiceNumber: "INV-0042", billedAnotherWay: true }, 400, RESOLVE_EXTRA_INVOICE_ONE_ANSWER_MESSAGE],
    ["a run still going", () => m.precheck.mockResolvedValue("A retry is running."), extra(), { billedAnotherWay: true }, 409, "A retry is running."],
    ["a row that stored no request", () => undefined, extra({ requestPayload: null }), { invoiceNumber: "INV-0042" }, 409, RESOLVE_INVOICE_NO_REQUEST_MESSAGE],
    ["a change that has gone", () => m.source.mockResolvedValue(null), extra(), { invoiceNumber: "INV-0042" }, 409, RESOLVE_INVOICE_NO_REQUEST_MESSAGE],
    ["an invoice recorded for something else", () => m.prisma.xeroSyncOperation.findFirst.mockResolvedValue({ id: "op_2" }), extra(), { invoiceNumber: "INV-0042" }, 409, invoiceUsedElsewhereMessage("INV-0042")],
    ["a mark that is lost", () => m.claimMark.mockResolvedValue(false), extra(), { invoiceNumber: "INV-0042" }, 409, RESOLVE_INVOICE_CHANGED_MESSAGE],
    ["another attempt on its way", () => m.markAttempt.mockResolvedValue({ outcome: "overtaken", beside: {} }), extra(), { invoiceNumber: "INV-0042" }, 409, "Another attempt is on its way."],
    ["a payment held by another run", () => m.markAttempt.mockRejectedValue(Object.assign(new Error("lock"), { code: "P2010", meta: { code: "55P03" } })), extra(), { invoiceNumber: "INV-0042" }, 409, RESOLVE_INVOICE_BUSY_MESSAGE],
  ])("refuses %s, and links nothing", async (_name, arrange, operation, offered, status, message) => {
    arrange();
    expect(await answer(operation, offered)).toEqual(refused(status, message));
    nothingWritten();
  });

  it("only an answer that names an invoice says so to the mark, which then takes the lock every such answer holds", async () => {
    await answer(extra(), { invoiceNumber: "INV-0042" });
    await answer(extra(), { billedAnotherWay: true });
    expect(m.markAttempt.mock.calls.map(([, , mark]) => mark.namesAnInvoice)).toEqual([true, false]);
  });

  it("an error nobody expected is thrown on, not told as a refusal", async () => {
    m.markAttempt.mockRejectedValue(new Error("database gone"));
    await expect(answer(extra(), { billedAnotherWay: true })).rejects.toThrow("database gone");
  });
});

describe("what the operations list says before anything is typed", () => {
  const none = { resolveInvoiceAsk: null, resolveInvoiceAmountCents: null };
  it.each<[string, XeroSyncOperation, object]>([
    ["a booking's invoice, for its own cents", row(), { resolveInvoiceAsk: "booking", resolveInvoiceAmountCents: 20_000 }],
    ["an extra invoice", extra(), { resolveInvoiceAsk: "extra", resolveInvoiceAmountCents: 20_000 }],
    ["an extra invoice that stored no request, which may be billed another way", extra({ requestPayload: null }), { resolveInvoiceAsk: "extra", resolveInvoiceAmountCents: null }],
    ["a booking's invoice that stored none", row({ requestPayload: null }), { ...none, resolveRefusal: RESOLVE_INVOICE_NO_REQUEST_MESSAGE }],
    ["one already named", row({ xeroObjectId: "inv-1", xeroObjectNumber: null, requestPayload: requestPayloadNamingInvoice(REQUEST) as never }), { ...none, resolveRefusal: bookingInvoiceAlreadyNamedMessage(null) }],
    ["one marked non-replayable, whose Retry would never link it (ALP-1270)", row({ replayable: false }), none],
    ["one resolved already", row({ manuallyResolvedAt: READ_AT }), none],
    ["another invoice of the same payment", row({ correlationKey: "payment:pay_1:reversal:v1" }), none],
    ["a failure Xero answered", row({ lastErrorCode: "400" }), none],
  ])("%s", (_name, operation, prompt) => expect(resolveInvoicePrompt(operation)).toEqual(prompt));

  it("a row stops naming its invoice once it has finished", () => {
    const named = { status: "FAILED", xeroObjectId: "inv-1", requestPayload: requestPayloadNamingInvoice(null) };
    expect(namesItsInvoice(named)).toBe(true);
    for (const over of [{ status: "SUCCEEDED" }, { status: "CANCELLED" }, { xeroObjectId: null }, { requestPayload: REQUEST }]) expect(namesItsInvoice({ ...named, ...over })).toBe(false);
  });
});
