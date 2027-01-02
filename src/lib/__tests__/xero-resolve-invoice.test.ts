/**
 * ALP-1198 (`INV-INT-058`): what Resolve asks of an officer about a booking's own
 * failed invoice, or a change's failed extra invoice, whether Xero never answered
 * (ALP-1198) or refused it (ALP-1295): the number is asked for and checked before
 * anything is written, and a refusal writes nothing. The database halves are
 * `xero-unanswered-answers.realdb.test.ts` and `xero-resolve-refused-invoice.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { XeroSyncOperation } from "@prisma/client";

const m = vi.hoisted(() => ({
  prisma: {
    payment: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), findFirst: vi.fn() },
    booking: { findUnique: vi.fn(), findFirst: vi.fn() },
    xeroSyncOperation: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    xeroObjectLink: { findFirst: vi.fn() },
    paymentTransaction: { findFirst: vi.fn() },
    memberSubscription: { findFirst: vi.fn() },
    membershipSubscriptionCharge: { findMany: vi.fn() },
    member: { findUnique: vi.fn() },
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  },
  getInvoices: vi.fn(),
  getInvoice: vi.fn(),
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
  liveCopy: vi.fn(),
  overlapping: vi.fn(),
  withdraw: vi.fn(),
  worth: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: m.prisma }));
vi.mock("@/lib/xero-api-client", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-client")),
  getAuthenticatedXeroClient: async () => ({ xero: { accountingApi: { getInvoices: m.getInvoices, getInvoice: m.getInvoice } }, tenantId: "tenant" }),
  callXeroApi: async (call: () => Promise<unknown>) => call(),
}));
vi.mock("@/lib/bank-refund-void-answer", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/bank-refund-void-answer")), readPaymentHandMadeNoteExpectation: m.owner }));
vi.mock("@/lib/xero-primary-invoice-read", () => ({ readBookingForPrimaryInvoice: m.worth }));
vi.mock("@/lib/payment-transactions", () => ({ lockPaymentForRefundedTotal: async () => void m.order.push("payment row") }));
vi.mock("@/lib/schedule-after-response", () => ({ scheduleAfterResponse: (run: () => Promise<void>) => void m.after.push(run) }));
vi.mock("@/lib/xero-operation-queue", () => ({ enqueueXeroSyncOperationRetry: m.enqueueRetry, processQueuedXeroOperationRetries: m.processRetries }));
vi.mock("@/lib/xero-operation-resolve-guards", () => ({
  resolvePrecheckRefusal: m.precheck, findRetryRunningOrSince: m.retrySince, claimResolvedInXeroMark: m.claimMark,
  overtakenMarkRefusal: () => "Another attempt is on its way.", findQueuedLiveCopy: m.liveCopy, QUEUED_LIVE_COPY_REFUSAL: "A new copy is queued.",
  findRetryOverlappingMark: m.overlapping, retryRunningRefusal: () => "A retry is running.", withdrawResolvedInXeroMark: m.withdraw,
}));
vi.mock("@/lib/xero-supplementary-invoice-mark", () => ({ markSupplementaryInvoiceAttempt: m.markAttempt }));
vi.mock("@/lib/xero-supplementary-invoice-retry-source", () => ({
  findSupplementaryRetrySource: m.source, isRetriedCreate: (row: { queueType: string | null }) => row.queueType === "SUPPLEMENTARY_INVOICE",
}));
vi.mock("@/lib/organiser-billing", () => ({ resolveOrganiserBilling: m.organiser }));
vi.mock("@/lib/xero-sync", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/xero-sync")), upsertXeroObjectLink: m.upsertLink }));
vi.mock("@/lib/xero-inbound/invoice", () => ({ reconcileXeroInvoice: m.reconcile }));

import { buildXeroBookingInvoiceCorrelationKey } from "@/lib/xero-booking-invoice-key";
import { namesItsInvoice, requestNamingInvoice, requestWithOfficerCheck, wasNonReplayable } from "@/lib/xero-booking-invoice-mark";
import { readNamedBookingInvoice, readNamedInvoiceFromXero } from "@/lib/xero-named-invoice";
import { answerInvoiceResolve, resolveInvoicePrompt } from "@/lib/xero-resolve-invoice";
import {
  RESOLVE_BOOKING_INVOICE_NONE_MESSAGE, RESOLVE_BOOKING_INVOICE_NOT_OWED_MESSAGE, RESOLVE_BOOKING_INVOICE_NOT_OWED_SAY_SO_MESSAGE, RESOLVE_INVOICE_ANSWER_REQUIRED_MESSAGES,
  RESOLVE_INVOICE_ONE_ANSWER_MESSAGE, RESOLVE_EXTRA_INVOICE_OTHER_WAY_MESSAGE, RESOLVE_INVOICE_BUSY_MESSAGE, RESOLVE_INVOICE_CHANGED_MESSAGE,
  RESOLVE_INVOICE_NOT_ASKED_MESSAGE, RESOLVE_INVOICE_NO_REQUEST_MESSAGE, bookingInvoiceAlreadyLinkedMessage, bookingInvoiceAlreadyNamedMessage,
  bookingInvoiceBeingLinkedMessage, bookingInvoiceIsAnotherMessage, bookingInvoiceLinkWaitsMessage, extraInvoiceLinkedMessage, extraInvoiceLinkedUnreadMessage, invoiceUsedElsewhereMessage,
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
    lastErrorCode: "XERO_WRITE_UNANSWERED", manuallyResolvedAt: null, replayable: true, xeroObjectId: null, xeroObjectNumber: null, requestPayload: REQUEST,
    createdAt: READ_AT, updatedAt: READ_AT, ...over,
  }) as unknown as XeroSyncOperation;
/** One Xero refused, which leaves nothing there. */
const refusedRow = (over: Partial<XeroSyncOperation> = {}) => row({ lastErrorCode: "400", ...over });
/** One that stopped before it built the invoice: only what was queued is stored. */
const QUEUED = { queueType: "BOOKING_INVOICE", bookingId: "booking_1" };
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
  m.prisma.xeroSyncOperation.findMany.mockResolvedValue([]);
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
    ["no number", () => undefined, row(), undefined, 400, RESOLVE_INVOICE_ANSWER_REQUIRED_MESSAGES.booking],
    ["a payment that has gone", () => m.prisma.payment.findUnique.mockResolvedValue(null), row(), "INV-0042", 409, RESOLVE_INVOICE_CHANGED_MESSAGE],
    ["a booking with another invoice on record", () => m.prisma.payment.findUnique.mockResolvedValue(payment({ xeroInvoiceId: "inv-9", xeroInvoiceNumber: "INV-0009" })), row(), "INV-0042", 409, bookingInvoiceAlreadyLinkedMessage("INV-0009")],
    ["a row already named", () => undefined, row({ xeroObjectId: "inv-1", xeroObjectNumber: "INV-0042", requestPayload: requestPayloadNamingInvoice(REQUEST) as never }), "INV-0042", 409, bookingInvoiceAlreadyNamedMessage("INV-0042")],
    ["a booking marked paid by hand", () => m.prisma.payment.findUnique.mockResolvedValue(payment({ manuallyMarkedPaidAt: READ_AT })), row(), "INV-0042", 409, RESOLVE_BOOKING_INVOICE_NOT_OWED_MESSAGE],
    ["a joiner whose organiser pays", () => m.prisma.payment.findUnique.mockResolvedValue(payment({ booking: { organiserSettled: true, parentBookingId: "parent", importRow: null } })), row(), "INV-0042", 409, RESOLVE_BOOKING_INVOICE_NOT_OWED_MESSAGE],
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

  it("asks nothing where the booking's invoice is linked already, and refuses an answer of a row that asks none", async () => {
    m.prisma.payment.findUnique.mockResolvedValue(payment({ xeroInvoiceId: "inv-1", xeroInvoiceNumber: "INV-0042" }));
    expect(await answer(row())).toBeNull();
    expect(await answer(row(), { invoiceNumber: "INV-0042" })).toBeNull();
    expect(await answer(refusedRow(), { billedAnotherWay: true })).toBeNull();
    const reversal = row({ correlationKey: "payment:pay_1:reversal:v1" });
    expect(await answer(reversal)).toBeNull();
    expect(await answer(reversal, { invoiceNumber: "INV-0042" })).toEqual(refused(409, RESOLVE_INVOICE_NOT_ASKED_MESSAGE));
    expect(await answer(reversal, { billedAnotherWay: true })).toEqual(refused(409, RESOLVE_INVOICE_NOT_ASKED_MESSAGE));
  });
});

describe("a booking's own invoice Xero cannot have (ALP-1295)", () => {
  const claimOf = () => m.prisma.xeroSyncOperation.updateMany.mock.calls[0]![0];
  const stored = (operation: XeroSyncOperation) => (m.prisma.xeroSyncOperation.findUnique.mockResolvedValue(operation), operation);
  beforeEach(() => {
    m.claimMark.mockResolvedValue(true);
    m.worth.mockResolvedValue({ booking: { finalPriceCents: 19_000, payment: { changeFeeCents: 1_000 } }, markedModificationIdsAtBuild: ["edit_1"] });
  });

  it.each([200, 240, 230])("after a refused Retry only the first or current amount is accepted: $%i", async (total) => {
    const operation = stored(refusedRow({ requestPayload: { invoices: [{ lineItems: [{ quantity: 1, unitAmount: 240 }] }], createSending: { earlierSendUnanswered: true, cents: 20_000, billedChangeIds: ["first"] } } }));
    expect(resolveInvoicePrompt(operation)).toMatchObject({ resolveInvoiceAsk: "booking", resolveInvoiceAmountCents: 20_000 });
    m.worth.mockResolvedValue({ booking: { finalPriceCents: 23_000, payment: { changeFeeCents: 1_000 } }, markedModificationIdsAtBuild: ["now"] });
    inXero(found({ total }));
    const result = await answer(operation, { invoiceNumber: "INV-0042" });
    if (total === 230) {
      expect(result).toEqual(refused(409, /200\.00 or .*240\.00/));
      nothingWritten();
      return;
    }
    expect(result).toMatchObject({ metadata: { amountCents: total * 100 } });
    expect(claimOf().data.requestPayload).toMatchObject({ markedModificationIdsAtBuild: total === 200 ? ["first"] : ["now"] });
  });

  it.each([[200, ["first"]], [240, ["second"]], [260, ["now"]], [250, null]] as const)("MUTATION: every amount sent without an answer is accepted, and the worth now: $%i", async (total, marked) => {
    const operation = stored(row({ requestPayload: { invoices: [{ lineItems: [{ quantity: 1, unitAmount: 240 }] }], markedModificationIdsAtBuild: ["second"], createSending: { earlierSendUnanswered: true, cents: 20_000, billedChangeIds: ["first"] } } }));
    m.worth.mockResolvedValue({ booking: { finalPriceCents: 26_000, payment: { changeFeeCents: 0 } }, markedModificationIdsAtBuild: ["now"] });
    inXero(found({ total }));
    const result = await answer(operation, { invoiceNumber: "INV-0042" });
    if (marked === null) return expect(result).toEqual(refused(409, /200\.00 or .*260\.00 or .*240\.00/));
    expect(result).toMatchObject({ metadata: { amountCents: total * 100 } });
    expect(claimOf().data.requestPayload).toMatchObject({ markedModificationIdsAtBuild: marked });
  });

  it("MUTATION: an invoice the app made on a Retry and named is for that Retry's amount, not the first send's", () => {
    const requestPayload = requestPayloadNamingInvoice({ invoices: [{ lineItems: [{ quantity: 1, unitAmount: 240 }] }], createSending: { earlierSendUnanswered: true, cents: 20_000, billedChangeIds: [] } });
    expect(resolveInvoicePrompt(row({ replayable: false, xeroObjectId: "inv-1", xeroObjectNumber: "INV-1", requestPayload: requestPayload as never }))).toMatchObject({ resolveInvoiceAmountCents: 24_000 });
  });

  it.each(["inv-1", "inv-2"])("another row already names the booking invoice: %s", async (invoiceId) => {
    m.prisma.xeroSyncOperation.findMany.mockResolvedValue([row({ id: "other", xeroObjectId: invoiceId, xeroObjectNumber: "INV-1", requestPayload: requestPayloadNamingInvoice(REQUEST) as never })]);
    expect(await answer(stored(refusedRow()), { invoiceNumber: "INV-0042" })).toEqual(refused(409, bookingInvoiceAlreadyNamedMessage("INV-1")));
    nothingWritten();
  });

  it("MUTATION: a bare mark is refused, and the number of the invoice made by hand is named on the row", async () => {
    expect(await answer(refusedRow())).toEqual(refused(400, RESOLVE_INVOICE_ANSWER_REQUIRED_MESSAGES["booking-or-none"]));
    nothingWritten();
    expect(await answer(stored(refusedRow()), { invoiceNumber: "INV-0042" })).toMatchObject({ message: bookingInvoiceBeingLinkedMessage("INV-0042") });
    expect(claimOf().data).toMatchObject({ xeroObjectId: "inv-1", requestPayload: requestPayloadNamingInvoice(REQUEST) });
    // The booking has changed since the refused request, which raised nothing: a Retry would bill what it is worth now.
    m.worth.mockResolvedValue({ booking: { finalPriceCents: 15_000, payment: { changeFeeCents: 0 } }, markedModificationIdsAtBuild: [] });
    expect(await answer(refusedRow(), { invoiceNumber: "INV-0042" })).toEqual(refused(409, /200\.00 in Xero, not .*150\.00/));
    expect(m.claimMark).not.toHaveBeenCalled();
  });

  it("MUTATION: where no request was stored it must come to the booking's worth now, kept on the row with the edits already billed", async () => {
    const queued = stored(refusedRow({ requestPayload: QUEUED }));
    inXero(found({ total: 190 }));
    expect(await answer(queued, { invoiceNumber: "INV-0042" })).toEqual(refused(409, /190\.00 in Xero, not .*200\.00, so it does not bill this booking/));
    nothingWritten();
    inXero(found());
    expect(await answer(queued, { invoiceNumber: "INV-0042" })).toMatchObject({ metadata: { amountCents: 20_000 } });
    const named = { ...queued, ...claimOf().data } as XeroSyncOperation;
    expect(named.requestPayload).toMatchObject(QUEUED);
    m.prisma.xeroSyncOperation.findMany.mockResolvedValue([named]);
    expect(await readNamedBookingInvoice("booking_1")).toMatchObject({ namedBy: "officer", askedCents: 20_000, checkedFeeCents: 1_000, markedModificationIdsAtBuild: ["edit_1"] });
  });

  it("MUTATION: a non-replayable row takes the number, which lifts the mark so that its run can link the invoice", async () => {
    await answer(stored(row({ replayable: false })), { invoiceNumber: "INV-0042" });
    expect(claimOf().data).toMatchObject({ replayable: true });
    expect(wasNonReplayable(claimOf().data.requestPayload)).toBe(true);
  });

  describe("one that is non-replayable and names its invoice", () => {
    const named = (number: string | null = "INV-0007") => stored(row({ replayable: false, xeroObjectId: "inv-known", xeroObjectNumber: number, requestPayload: requestNamingInvoice(REQUEST, "app") as never }));
    /** Xero's answer for the known invoice, read by its id. */
    const knownIs = (status: string) => m.getInvoice.mockResolvedValue({ body: { invoices: [{ invoiceID: "inv-known", status, total: 200 }] } });

    it("MUTATION: takes that one's number, and refuses another's while it stands", async () => {
      knownIs("AUTHORISED");
      m.prisma.xeroSyncOperation.findMany.mockResolvedValue([named()]);
      inXero(found({ invoiceID: "inv-known", invoiceNumber: "INV-0007" }));
      expect(await answer(named(), { invoiceNumber: "INV-0007" })).toMatchObject({ metadata: { invoiceId: "inv-known" } });
      m.prisma.xeroSyncOperation.updateMany.mockClear();
      inXero(found());
      for (const number of ["INV-0007", null]) expect(await answer(named(number), { invoiceNumber: "INV-0042" })).toEqual(refused(409, bookingInvoiceIsAnotherMessage(number)));
      expect(m.prisma.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
    });

    it("MUTATION: takes another's once it is voided, for what the booking is worth now", async () => {
      knownIs("VOIDED");
      m.worth.mockResolvedValue({ booking: { finalPriceCents: 24_000, payment: { changeFeeCents: 0 } }, markedModificationIdsAtBuild: [] });
      inXero(found({ total: 240 }));
      expect(await answer(named(), { invoiceNumber: "INV-0042" })).toMatchObject({ metadata: { invoiceId: "inv-1", amountCents: 24_000 } });
    });

    it("records nothing where Xero cannot be asked about it, or the booking has gone", async () => {
      m.getInvoice.mockRejectedValue(new Error("Xero down"));
      expect(await answer(named(), { invoiceNumber: "INV-0042" })).toEqual(refused(409, /Xero/));
      nothingWritten();
      m.worth.mockResolvedValue({ booking: null, markedModificationIdsAtBuild: [] });
      expect(await answer(refusedRow(), { invoiceNumber: "INV-0042" })).toEqual(refused(409, RESOLVE_INVOICE_CHANGED_MESSAGE));
    });
  });

  it("MUTATION: every send Xero never answered is kept on the row as its invoice is named, since the link's run replaces the error code that says so", async () => {
    const first = { earlierSendUnanswered: true, cents: 20_000, billedChangeIds: ["first"], laterUnansweredSends: [] };
    m.worth.mockResolvedValue({ booking: { finalPriceCents: 26_000, payment: { changeFeeCents: 0 } }, markedModificationIdsAtBuild: ["first", "second", "third"] });
    const operation = stored(row({ requestPayload: { invoices: [{ lineItems: [{ quantity: 1, unitAmount: 240 }] }], markedModificationIdsAtBuild: ["second"], createSending: first } }));
    expect(await answer(operation, { invoiceNumber: "INV-0042" })).toMatchObject({ metadata: { amountCents: 20_000 } });
    expect(claimOf().data.requestPayload).toMatchObject({ markedModificationIdsAtBuild: ["first"], createSending: { ...first, laterUnansweredSends: [{ cents: 24_000, billedChangeIds: ["second"] }] } });
  });

  it.each([["one the app may have made", row()], ["one it says it never made", refusedRow()]])("MUTATION: another amount on %s never tells an officer to void an invoice that may be right", async (_name, operation) => {
    inXero(found({ total: 150 }));
    const said = (await answer(operation, { invoiceNumber: "INV-0042" })) as { refused: { message: string } };
    expect(said.refused.message).toMatch(/If you made or changed it in Xero yourself and nothing is paid on it, void it there\..*Otherwise leave it as it is: do not void it, remove a payment or press Retry\. Ask the treasurer/);
  });

  it("MUTATION: a copy queued while Xero was read refuses the number under the lock", async () => {
    stored(refusedRow());
    m.liveCopy.mockResolvedValue({ id: "copy" });
    expect(await answer(refusedRow(), { invoiceNumber: "INV-0042" })).toEqual(refused(409, "A new copy is queued."));
    nothingWritten();
  });

  it("MUTATION: none is needed is a plain mark, which loses to any change since the row was read", async () => {
    expect(await answer(refusedRow(), { billedAnotherWay: true })).toEqual({ message: RESOLVE_BOOKING_INVOICE_NONE_MESSAGE, metadata: { billedAnotherWay: true } });
    expect(m.claimMark).toHaveBeenCalledWith(expect.objectContaining({ id: "op_1", reason: "Found it in Xero", resolvedById: "officer", asRead: READ_AT }));
    expect(m.getInvoices).not.toHaveBeenCalled();
    m.claimMark.mockResolvedValue(false);
    expect(await answer(refusedRow(), { billedAnotherWay: true })).toEqual(refused(409, RESOLVE_INVOICE_CHANGED_MESSAGE));
  });

  it("takes the mark back where a retry ran beside it", async () => {
    m.overlapping.mockResolvedValue({ id: "retry" });
    expect(await answer(refusedRow(), { billedAnotherWay: true })).toEqual(refused(409, "A retry is running."));
    expect(m.withdraw).toHaveBeenCalledTimes(1);
  });

  it("can be closed even where its payment is gone", async () => {
    m.prisma.payment.findUnique.mockResolvedValue(null);
    expect(await answer(refusedRow(), { billedAnotherWay: true })).toMatchObject({ message: RESOLVE_BOOKING_INVOICE_NONE_MESSAGE });
  });

  it.each<[string, () => void, XeroSyncOperation, { invoiceNumber?: string; billedAnotherWay?: true }, number, string]>([
    ["both answers", () => undefined, refusedRow(), { invoiceNumber: "INV-0042", billedAnotherWay: true }, 400, RESOLVE_INVOICE_ONE_ANSWER_MESSAGE],
    ["a number for a booking settled another way", () => m.prisma.payment.findUnique.mockResolvedValue(payment({ manuallyMarkedPaidAt: READ_AT })), refusedRow(), { invoiceNumber: "INV-0042" }, 409, RESOLVE_BOOKING_INVOICE_NOT_OWED_SAY_SO_MESSAGE],
    ["none is needed while a run is going", () => m.precheck.mockResolvedValue("A retry is running."), refusedRow(), { billedAnotherWay: true }, 409, "A retry is running."],
    // MUTATION: `createMayBeInXero` no longer asked.
    ["none is needed where Xero never answered", () => undefined, row(), { billedAnotherWay: true }, 400, RESOLVE_INVOICE_ANSWER_REQUIRED_MESSAGES.booking],
  ])("refuses %s, and marks nothing", async (_name, arrange, operation, offered, status, message) => {
    arrange();
    expect(await answer(operation, offered)).toEqual(refused(status, message));
    expect(m.claimMark).not.toHaveBeenCalled();
    nothingWritten();
  });
});

describe("a named invoice voided before its link (ALP-1295)", () => {
  it.each([[true, /marked non-replayable, so the app makes no other/, { replayable: false }], [false, /Press Retry in background/, {}]] as const)("MUTATION: non-replayable before it was named: %s", async (nonReplayable, says, restored) => {
    const requestPayload = requestPayloadNamingInvoice(requestWithOfficerCheck(QUEUED, { checkedCents: 20_000, checkedFeeCents: 2_500, nonReplayable }));
    m.prisma.xeroSyncOperation.findUnique.mockResolvedValue({ requestPayload });
    const xero = { accountingApi: { getInvoice: async () => ({ body: { invoices: [{ invoiceID: "inv-1", status: "VOIDED" }] } }) } } as never;
    const named = { namedBy: "officer", operationId: "op_1", invoiceId: "inv-1", invoiceNumber: "INV-0042", askedCents: 20_000, checkedCents: 20_000, markedModificationIdsAtBuild: [] } as const;
    await expect(readNamedInvoiceFromXero(named, "booking_1", { xero, tenantId: "tenant" })).rejects.toThrow(says);
    const { data } = m.prisma.xeroSyncOperation.updateMany.mock.calls[0]![0];
    expect(data).toEqual({ ...restored, xeroObjectType: null, xeroObjectId: null, xeroObjectNumber: null, xeroObjectUrl: null, requestPayload: QUEUED });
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

  it.each([
    ["whoever owns the booking", null, { member: { xeroContactId: "contact-1" } }],
    ["the organiser it bills", { combinedInvoiceId: "combined-1", organiserMemberId: "organiser" }, { member: { xeroContactId: "contact-2" } }],
  ])("MUTATION: one refused before it was built is checked against its queued amount and %s", async (_name, billing, owner) => {
    m.organiser.mockResolvedValue(billing);
    m.prisma.booking.findUnique.mockResolvedValue({ id: "booking_1", payment: null, ...owner });
    m.prisma.member.findUnique.mockResolvedValue({ xeroContactId: "contact-1" });
    const queued = extra({ lastErrorCode: "400", requestPayload: null });
    expect(await answer(queued, { invoiceNumber: "INV-0042" })).toMatchObject({ message: extraInvoiceLinkedMessage("INV-0042") });
    inXero(found({ total: 199 }));
    expect(await answer(queued, { invoiceNumber: "INV-0042" })).toEqual(refused(409, /199\.00 in Xero, not .*200\.00/));
  });

  it("billed another way: the mark alone, and nothing is read from Xero", async () => {
    expect(await answer(extra(), { billedAnotherWay: true })).toEqual({ message: RESOLVE_EXTRA_INVOICE_OTHER_WAY_MESSAGE, metadata: { billedAnotherWay: true } });
    expect(m.claimMark).toHaveBeenCalledWith(expect.objectContaining({ id: "op_1", reason: "Found it in Xero", resolvedById: "officer" }), m.prisma);
    expect(m.getInvoices).not.toHaveBeenCalled();
    expect(m.upsertLink).not.toHaveBeenCalled();
  });

  it.each<[string, () => void, XeroSyncOperation, { invoiceNumber?: string; billedAnotherWay?: true }, number, string]>([
    ["no answer where Xero refused it", () => undefined, extra({ lastErrorCode: "400" }), {}, 400, RESOLVE_INVOICE_ANSWER_REQUIRED_MESSAGES.extra],
    ["no answer", () => undefined, extra(), {}, 400, RESOLVE_INVOICE_ANSWER_REQUIRED_MESSAGES.extra],
    ["both answers", () => undefined, extra(), { invoiceNumber: "INV-0042", billedAnotherWay: true }, 400, RESOLVE_INVOICE_ONE_ANSWER_MESSAGE],
    ["a run still going", () => m.precheck.mockResolvedValue("A retry is running."), extra(), { billedAnotherWay: true }, 409, "A retry is running."],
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
    ["an extra invoice that was only queued", extra({ requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", bookingId: "booking_1", bookingModificationId: "edit_1", priceDiffCents: 9_000, changeFeeCents: 500 } }), { resolveInvoiceAsk: "extra", resolveInvoiceAmountCents: 9_500 }],
    ["a booking's invoice that stored none", row({ requestPayload: null }), { resolveInvoiceAsk: "booking", resolveInvoiceAmountCents: null }],
    ["a Retry whose first send stored no lines", refusedRow({ requestPayload: { ...REQUEST, createSending: { earlierSendUnanswered: true, cents: null } } }), { resolveInvoiceAsk: "booking", resolveInvoiceAmountCents: null }],
    ["one already named", row({ xeroObjectId: "inv-1", xeroObjectNumber: null, requestPayload: requestPayloadNamingInvoice(REQUEST) as never }), { ...none, resolveRefusal: bookingInvoiceAlreadyNamedMessage(null) }],
    ["one marked non-replayable, which has no Retry to settle it (ALP-1295)", row({ replayable: false }), { resolveInvoiceAsk: "booking-or-none", resolveInvoiceAmountCents: 20_000 }],
    ["one resolved already", row({ manuallyResolvedAt: READ_AT }), none],
    ["another invoice of the same payment", row({ correlationKey: "payment:pay_1:reversal:v1" }), none],
    ["a failure Xero answered, for what the booking is worth now", refusedRow(), { resolveInvoiceAsk: "booking-or-none", resolveInvoiceAmountCents: null }],
    ["an extra invoice Xero refused", extra({ lastErrorCode: "400" }), { resolveInvoiceAsk: "extra", resolveInvoiceAmountCents: 20_000 }],
    ["an older one Xero answered with its own error", row({ lastErrorCode: "503", responsePayload: { response: { statusCode: 503 } } }), { resolveInvoiceAsk: "booking", resolveInvoiceAmountCents: 20_000 }],
  ])("%s", (_name, operation, prompt) => expect(resolveInvoicePrompt(operation)).toEqual(prompt));

  it("a row stops naming its invoice once it has finished", () => {
    const named = { status: "FAILED", xeroObjectId: "inv-1", requestPayload: requestPayloadNamingInvoice(null) };
    expect(namesItsInvoice(named)).toBe(true);
    for (const over of [{ status: "SUCCEEDED" }, { status: "CANCELLED" }, { xeroObjectId: null }, { requestPayload: REQUEST }]) expect(namesItsInvoice({ ...named, ...over })).toBe(false);
  });
});
