/**
 * #4369 (`INV-PAY-151`): the worker that records a failed card refund's money
 * back in the Stripe account. Provider fakes only. The frozen clock is the
 * suite's; this file reads no clock of its own.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { xeroClaim } from "@/lib/__tests__/helpers/xero-claim";

const mocks = vi.hoisted(() => ({
  operationFindUnique: vi.fn(),
  record: vi.fn(),
  voided: vi.fn(),
  linkFindFirst: vi.fn(),
  linkFindMany: vi.fn(),
  operationFindMany: vi.fn(),
  bookingFindUnique: vi.fn(),
  complete: vi.fn(),
  fail: vi.fn(),
  createInvoices: vi.fn(),
  createPayment: vi.fn(),
  lockDates: vi.fn(),
  start: vi.fn(),
  recordManifest: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    xeroSyncOperation: {
      findUnique: (...args: unknown[]) => mocks.operationFindUnique(...args),
      findFirst: async () => null,
      findMany: (...args: unknown[]) => mocks.operationFindMany(...args),
    },
    xeroObjectLink: {
      findFirst: (...args: unknown[]) => mocks.linkFindFirst(...args),
      findMany: (...args: unknown[]) => mocks.linkFindMany(...args),
    },
    booking: { findUnique: (...args: unknown[]) => mocks.bookingFindUnique(...args) },
  },
}));
vi.mock("@/lib/xero-sync", () => ({
  buildXeroIdempotencyKey: (...parts: unknown[]) => parts.filter((part) => part !== null && part !== undefined && part !== "").join(":"),
  startXeroSyncOperation: (...args: unknown[]) => mocks.start(...args),
  completeXeroSyncOperation: (...args: unknown[]) => mocks.complete(...args),
  failXeroSyncOperation: (...args: unknown[]) => mocks.fail(...args),
}));
vi.mock("@/lib/xero-tax-anchors", () => import("./support/xero-tax-anchors-baseline"));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
// ALP-1102: its transaction is proven on real PostgreSQL (`card-refund-void-hand-resolved-reversal.realdb.test.ts`).
vi.mock("@/lib/xero-reversal-invoice-record", () => ({
  ReversalInvoiceNotRecordedError: class ReversalInvoiceNotRecordedError extends Error {
    readonly invoiceId: string;
    constructor(readonly outcome: string, invoice: { invoiceId: string }) {
      super(outcome);
      this.invoiceId = invoice.invoiceId;
    }
    get closeHasAnother() {
      return this.outcome === "another-invoice" || this.outcome === "voided-invoice";
    }
  },
  recordCreatedReversalInvoice: (...args: unknown[]) => mocks.record(...args),
}));
vi.mock("@/lib/xero-reversal-invoice-reread", () => ({
  reversalVoidedBeforeReceipt: (...args: unknown[]) => mocks.voided(...args),
}));
// #4525 (M13): the recorder never throws (its own suite proves it); here, only what the sender hands it.
vi.mock("@/lib/member-money/doors", () => ({
  recordFailedLaterRefundReversalManifest: (...args: unknown[]) => mocks.recordManifest(...args),
}));

import { LineAmountTypes } from "xero-node";
import { resolveXeroTaxRendering } from "@/lib/xero-tax-anchors";
import { BASELINE_XERO_TAX_RENDERING } from "@/lib/xero-tax-rendering";
import {
  createXeroCardRefundReversalInvoice,
  REVERSAL_RUN_STOOD_DOWN,
  enqueueCardRefundReversalInvoiceOperation,
} from "@/lib/xero-card-refund-reversal-invoice";
import { refundReversalInvoiceReference } from "@/lib/xero-booking-invoice-reference";
import { NO_LIVE_REVERSAL_ADVICE } from "@/lib/xero-resolve-reversal-copy";
import { explainXeroFailure } from "@/lib/xero-failure-explanation";
import { ReversalInvoiceNotRecordedError } from "@/lib/xero-reversal-invoice-record";
import { ReversalInvoiceRecordFailedError } from "@/lib/xero-unrecorded-reversal-invoice";

const CLOSED_ON = "2026-07-01";
const PAYLOAD = {
  queueType: "CARD_REFUND_REVERSAL_INVOICE",
  bookingId: "booking-abcdefgh",
  paymentId: "pay-1",
  closeTaskId: "close-1",
  amountCents: 8_000,
  closedOn: CLOSED_ON,
};

function invoiceFrom(call: unknown[]) {
  const body = call[1] as { invoices: Array<Record<string, unknown>> };
  return body.invoices[0]!;
}

const providers = () => ({
  getAuthenticatedXeroClient: async () => ({
    tenantId: "tenant",
    xero: { accountingApi: { createInvoices: (...args: unknown[]) => mocks.createInvoices(...args) } },
  }),
  callXeroApi: async (run: () => Promise<unknown>) => run(),
  findOrCreateXeroContactForInvoicedParty: async () => "contact-1",
  createXeroPaymentForInvoice: (...args: unknown[]) => mocks.createPayment(...args),
  getResolvedAccountMapping: async () => ({ itemCode: null, code: "210", codeExplicitlyConfigured: true }),
  getXeroLockDates: () => mocks.lockDates(),
  retryXeroWriteWithContactRepair: async (options: { run: (arg: { contactId: string }) => Promise<{ body: unknown }> }) =>
    options.run({ contactId: "contact-1" }),
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.operationFindUnique.mockResolvedValue({ requestPayload: PAYLOAD });
  mocks.record.mockResolvedValue(undefined);
  mocks.voided.mockResolvedValue(false);
  mocks.linkFindFirst.mockResolvedValue(null);
  mocks.linkFindMany.mockResolvedValue([]);
  mocks.operationFindMany.mockResolvedValue([]);
  mocks.bookingFindUnique.mockResolvedValue({
    id: PAYLOAD.bookingId,
    memberId: "member-1",
    organisationId: null,
    member: { id: "member-1" },
    organisation: null,
  });
  mocks.lockDates.mockResolvedValue({ periodLockDate: null, endOfYearLockDate: null });
  mocks.createInvoices.mockResolvedValue({ body: { invoices: [{ invoiceID: "inv-1", invoiceNumber: "INV-1" }] } });
  mocks.createPayment.mockResolvedValue("xpay-1");
  mocks.complete.mockResolvedValue(undefined);
  mocks.fail.mockResolvedValue(undefined);
  mocks.start.mockResolvedValue({ id: "op-new" });
  mocks.recordManifest.mockResolvedValue(undefined);
});

describe("the failed-card-refund reversal invoice (#4369)", () => {
  it("carries the booking's tax treatment, so it undoes the note under the treatment that note used (#4632)", async () => {
    vi.mocked(resolveXeroTaxRendering).mockResolvedValueOnce({ lineAmountTypes: LineAmountTypes.NoTax });
    await createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never);
    expect(resolveXeroTaxRendering).toHaveBeenCalledWith({ kind: "booking", bookingId: PAYLOAD.bookingId });
    const invoice = invoiceFrom(mocks.createInvoices.mock.calls[0]!);
    expect(invoice.lineAmountTypes).toBe("NoTax");
    expect((invoice.lineItems as Array<Record<string, unknown>>)[0]).not.toHaveProperty("taxType");
  });

  it("is an inclusive hut-fee-refunds invoice, paid into Stripe, not emailed and not allocated", async () => {
    await createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never);
    expect(mocks.createInvoices).toHaveBeenCalledTimes(1);
    const invoice = invoiceFrom(mocks.createInvoices.mock.calls[0]!);
    expect(invoice).toMatchObject({
      type: "ACCREC",
      date: CLOSED_ON,
      dueDate: CLOSED_ON,
      status: "AUTHORISED",
      lineAmountTypes: "Inclusive",
      reference: refundReversalInvoiceReference(PAYLOAD.bookingId, CLOSED_ON),
    });
    expect(invoice).not.toHaveProperty("sentToContact");
    const line = (invoice.lineItems as Array<Record<string, unknown>>)[0]!;
    expect(line).toMatchObject({ quantity: 1, unitAmount: 80, taxType: "OUTPUT2", accountCode: "210" });
    expect(String(line.description)).toMatch(/money returned to the Stripe account/);
    expect(String(line.description)).toContain(PAYLOAD.bookingId.slice(0, 8));
    expect(mocks.createInvoices.mock.calls[0]![4]).toBe("payment:pay-1:card-refund-reversal:close-1");
    expect(mocks.createPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 8_000,
        role: "CARD_REFUND_REVERSAL_PAYMENT",
        date: CLOSED_ON,
        invoiceId: "inv-1",
      }),
    );
    expect(mocks.record).toHaveBeenCalledWith({
      claim: xeroClaim("op-1"),
      reversal: PAYLOAD,
      invoiceId: "inv-1",
      invoiceNumber: "INV-1",
      documentDate: CLOSED_ON,
      requestPayload: { ...PAYLOAD, invoices: [invoice] },
    });
    const completion = mocks.complete.mock.calls[0]![1] as Record<string, unknown>;
    expect(completion).toMatchObject({ status: "SUCCEEDED", xeroObjectId: "inv-1", xeroObjectNumber: "INV-1" });
    // The record writes the link; a completion writing it again would undo a void made in between.
    expect(completion).not.toHaveProperty("extraLinks");
  });

  it("#5235 review: copies the card note's coding, not today's mapping, after Hut Fee Refunds moved to an expense account", async () => {
    // The card note went to revenue 200 on item REF; the mapping is now expense 410 (the providers' 210 stands in).
    mocks.linkFindMany.mockResolvedValue([{ xeroObjectId: "cn-card" }, { xeroObjectId: "cn-bank" }]);
    mocks.operationFindMany.mockResolvedValue([
      // Newest first: the bank note the close raised is never the one copied.
      { requestPayload: { refundMethod: "internet-banking", creditNotes: [{ lineItems: [{ accountCode: "410" }] }] } },
      { requestPayload: { refundMethod: "card", creditNotes: [{ lineItems: [{ itemCode: "REF", accountCode: "200" }] }] } },
    ]);
    await createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never);
    const line = (invoiceFrom(mocks.createInvoices.mock.calls[0]!).lineItems as Array<Record<string, unknown>>)[0]!;
    expect(line).toMatchObject({ itemCode: "REF", accountCode: "200", taxType: "OUTPUT2", unitAmount: 80 });
    expect(mocks.operationFindMany.mock.calls[0]![0]).toMatchObject({
      where: { localId: "pay-1", status: "SUCCEEDED", xeroObjectId: { in: ["cn-card", "cn-bank"] } },
    });
  });

  it("#5235 review: a card note sent with only an item code keeps the line item-coded", async () => {
    mocks.linkFindMany.mockResolvedValue([{ xeroObjectId: "cn-card" }]);
    mocks.operationFindMany.mockResolvedValue([{ requestPayload: { creditNotes: [{ lineItems: [{ itemCode: "REF" }] }] } }]);
    await createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never);
    const line = (invoiceFrom(mocks.createInvoices.mock.calls[0]!).lineItems as Array<Record<string, unknown>>)[0]!;
    expect(line.itemCode).toBe("REF");
    expect(line).not.toHaveProperty("accountCode");
  });

  it("MUTATION: a lock on the close day dates the invoice the next open day and keeps the close day in the reference", async () => {
    mocks.lockDates.mockResolvedValue({
      periodLockDate: new Date("2026-07-01T00:00:00.000Z"),
      endOfYearLockDate: null,
    });
    await createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never);
    const invoice = invoiceFrom(mocks.createInvoices.mock.calls[0]!);
    expect(invoice.date).toBe("2026-07-02");
    expect(invoice.reference).toBe(refundReversalInvoiceReference(PAYLOAD.bookingId, CLOSED_ON));
    expect(mocks.createPayment).toHaveBeenCalledWith(expect.objectContaining({ date: "2026-07-02" }));
    expect(mocks.createInvoices).toHaveBeenCalledTimes(1);
  });

  it("when the lock date cannot be read, one lock refusal re-dates once and a second refusal fails", async () => {
    mocks.lockDates.mockRejectedValue(new Error("lock dates unread"));
    mocks.createInvoices
      .mockRejectedValueOnce(new Error("The document date cannot be before the period lock date"))
      .mockResolvedValueOnce({ body: { invoices: [{ invoiceID: "inv-1", invoiceNumber: "INV-1" }] } });
    await createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never);
    expect(invoiceFrom(mocks.createInvoices.mock.calls[0]!).date).toBe(CLOSED_ON);
    expect(invoiceFrom(mocks.createInvoices.mock.calls[1]!).date).toBe("2026-07-02");
    expect(invoiceFrom(mocks.createInvoices.mock.calls[1]!).reference).toContain("closed 2026-07-01");

    mocks.createInvoices.mockReset();
    mocks.createInvoices.mockRejectedValue(new Error("The document date cannot be before the end of year lock date"));
    mocks.complete.mockClear();
    await expect(
      createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never),
    ).rejects.toThrow(/end of year lock date/);
    expect(mocks.createInvoices).toHaveBeenCalledTimes(2);
    expect(mocks.fail).toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("MUTATION: a run left over when an officer recorded an invoice pays nothing onto it and writes nothing, whichever link it finds (ALP-1160)", async () => {
    const linked = (byHand: boolean) => {
      mocks.linkFindFirst.mockImplementation(async ({ where }: { where: { role: string } }) =>
        where.role === "CARD_REFUND_REVERSAL_INVOICE" ? { xeroObjectId: "inv-hand", xeroObjectNumber: "INV-7", active: true, metadata: { documentDate: CLOSED_ON, amountCents: 8_000 } } : null);
      mocks.linkFindMany.mockImplementation(async ({ where }: { where: { role?: string } }) =>
        where.role === "CARD_REFUND_REVERSAL_INVOICE" ? [{ metadata: { status: "VOIDED" } }, { metadata: byHand ? { recordedByHand: true } : {} }] : []);
    };
    linked(true);
    await expect(createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never)).resolves.toBe(REVERSAL_RUN_STOOD_DOWN);
    expect(mocks.createInvoices).not.toHaveBeenCalled();
    expect(mocks.createPayment).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.fail).not.toHaveBeenCalled();

    // One the app made itself goes on to its receipt.
    linked(false);
    await createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never);
    expect(mocks.createPayment).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: "inv-hand" }));
  });

  it("MUTATION: an answer recorded after that read keeps its row: a failed receipt, or a skip, that could not be written stands the run down (ALP-1160)", async () => {
    let byHand = false;
    mocks.linkFindMany.mockImplementation(async ({ where }: { where: { role?: string } }) =>
      where.role === "CARD_REFUND_REVERSAL_INVOICE" ? [{ metadata: byHand ? { recordedByHand: true } : {} }] : []);
    const send = () => createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never);
    mocks.createPayment.mockImplementation(async () => {
      byHand = true;
      throw new Error("Xero refused the receipt");
    });
    mocks.complete.mockResolvedValue(null);
    await expect(send()).resolves.toBe(REVERSAL_RUN_STOOD_DOWN);
    expect(mocks.complete).toHaveBeenLastCalledWith(xeroClaim("op-1"), expect.objectContaining({ status: "PARTIAL" }), { keepResolvedByHand: true, replacedByHand: expect.any(Function) });
    expect(mocks.recordManifest).not.toHaveBeenCalled();

    // A write refused for any other reason is no officer's answer: the invoice still goes to the export.
    byHand = false;
    mocks.createPayment.mockRejectedValue(new Error("Xero refused the receipt"));
    await expect(send()).resolves.toBe(REVERSAL_RUN_STOOD_DOWN);
    expect(mocks.recordManifest).toHaveBeenCalledTimes(1);

    // A receipt that landed is written over a resolved row, and warns the officers there.
    mocks.createPayment.mockResolvedValue("xpay-1");
    mocks.complete.mockResolvedValue({ id: "op-1" });
    await expect(send()).resolves.toBe("inv-1");
    expect(mocks.complete).toHaveBeenLastCalledWith(xeroClaim("op-1"), expect.objectContaining({ status: "SUCCEEDED" }), { replacedByHand: expect.any(Function) });

    mocks.voided.mockResolvedValue(true);
    mocks.complete.mockResolvedValue(null);
    await expect(send()).resolves.toBe(REVERSAL_RUN_STOOD_DOWN);
    expect(mocks.complete).toHaveBeenLastCalledWith(xeroClaim("op-1"), expect.objectContaining({ responsePayload: expect.objectContaining({ skipped: true }) }), { keepResolvedByHand: true });
  });

  it("an invoice already linked is not created again, and a voided one is not raised", async () => {
    mocks.linkFindFirst.mockImplementation(async (query: { where: { role: string } }) => {
      if (query.where.role === "CARD_REFUND_REVERSAL_INVOICE") {
        return { xeroObjectId: "inv-1", xeroObjectNumber: "INV-1", active: true, metadata: { documentDate: CLOSED_ON, amountCents: 8_000 } };
      }
      return { xeroObjectId: "xpay-1", active: true, metadata: {} };
    });
    await createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never);
    expect(mocks.createInvoices).not.toHaveBeenCalled();
    expect(mocks.createPayment).not.toHaveBeenCalled();

    mocks.linkFindFirst.mockResolvedValue({ xeroObjectId: "inv-void", active: false, metadata: { status: "VOIDED" } });
    await createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-2") }, providers() as never);
    expect(mocks.createInvoices).not.toHaveBeenCalled();
    // A run that stopped, or Xero's own notice, retired it before anyone was told (ALP-1102).
    expect(mocks.voided).toHaveBeenLastCalledWith("op-2", expect.objectContaining({ closeTaskId: "close-1" }));
    expect(mocks.complete).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ status: "SUCCEEDED", responsePayload: expect.objectContaining({ skipped: true }) }),
      { keepResolvedByHand: true },
    );
  });

  it("a stored document date that is not a real day is not used: the date is chosen afresh (ALP-580)", async () => {
    mocks.linkFindFirst.mockImplementation(async (query: { where: { role: string } }) =>
      query.where.role === "CARD_REFUND_REVERSAL_INVOICE"
        ? { xeroObjectId: "inv-1", xeroObjectNumber: "INV-1", active: true, metadata: { documentDate: "2026-02-30", amountCents: 8_000 } }
        : null,
    );
    await createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never);
    expect(mocks.createInvoices).not.toHaveBeenCalled();
    expect(mocks.createPayment).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: "inv-1", date: CLOSED_ON }));
  });

  it("a Stripe receipt that fails leaves the invoice recorded and completes partial", async () => {
    mocks.createPayment.mockRejectedValue(new Error("payment refused"));
    await createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never);
    expect(mocks.createInvoices).toHaveBeenCalledTimes(1);
    expect(mocks.complete).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: "PARTIAL", xeroObjectId: "inv-1" }),
      { keepResolvedByHand: true, replacedByHand: expect.any(Function) },
    );
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it.each([
    { when: "made by this run", onRecord: false },
    { when: "found on record by a Retry", onRecord: true },
  ])("MUTATION: an invoice $when is checked before its receipt, and once voided takes none (ALP-1102, `INV-INT-055`)", async ({ onRecord }) => {
    const send = () => createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never);
    let link = onRecord ? { xeroObjectId: "inv-1", xeroObjectNumber: "INV-1", active: true, metadata: { closeTaskId: "close-1" } } : null;
    mocks.linkFindFirst.mockImplementation(async ({ where }: { where: { role: string } }) => (where.role === "CARD_REFUND_REVERSAL_INVOICE" ? link : null));
    mocks.record.mockImplementation(async () => void (link = { xeroObjectId: "inv-1", xeroObjectNumber: "INV-1", active: true, metadata: { closeTaskId: "close-1" } }));

    // Live, or not read: paid as any other. Xero itself refuses a receipt on a voided one.
    await send();
    expect(mocks.voided).toHaveBeenCalledWith("op-1", expect.objectContaining({ bookingId: PAYLOAD.bookingId, paymentId: "pay-1", closeTaskId: "close-1" }));
    expect(mocks.voided.mock.invocationCallOrder[0]!).toBeLessThan(mocks.createPayment.mock.invocationCallOrder[0]!);

    if (!onRecord) link = null;
    mocks.createPayment.mockClear();
    mocks.complete.mockClear();
    mocks.voided.mockResolvedValue(true);
    expect(await send()).toBeNull();
    expect(mocks.createPayment).not.toHaveBeenCalled();
    expect(mocks.complete).toHaveBeenCalledWith(xeroClaim("op-1"), expect.objectContaining({ status: "SUCCEEDED", responsePayload: expect.objectContaining({ skipped: true }) }), { keepResolvedByHand: true });
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it("MUTATION: an invoice it could not record is not paid or completed; its row is failed only when the record itself failed", async () => {
    mocks.record.mockRejectedValue(new ReversalInvoiceNotRecordedError("resolved-by-hand", {} as never));
    await expect(createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never)).rejects.toBeInstanceOf(ReversalInvoiceNotRecordedError);
    expect(mocks.fail).not.toHaveBeenCalled();

    const lost = new Error("Xero made reversal invoice INV-1");
    mocks.record.mockRejectedValue(lost);
    await expect(createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never)).rejects.toBe(lost);
    // Never over what an officer who resolved the row meanwhile said.
    expect(mocks.fail).toHaveBeenCalledWith(xeroClaim("op-1"), lost, undefined, { keepResolvedByHand: true });

    expect(mocks.createPayment).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.recordManifest).not.toHaveBeenCalled();
  });

  // An id the panel's redaction would read as a phone number, were the message cut inside it.
  const LATE_INVOICE_ID = "20738599-7377-4e02-93ad-3521faf38953";

  it("MUTATION: a run whose close has another reversal fails its own row, saying what finishes it; one already on record or answered is left alone (ALP-1102, ALP-1160)", async () => {
    const said: string[] = [];
    for (const outcome of ["another-invoice", "voided-invoice"] as const) {
      const lost = new ReversalInvoiceNotRecordedError(outcome, { invoiceId: LATE_INVOICE_ID } as never);
      mocks.record.mockRejectedValue(lost);
      await expect(createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never)).rejects.toBe(lost);
      expect(mocks.fail).toHaveBeenLastCalledWith(xeroClaim("op-1"), lost, undefined, { keepResolvedByHand: true, lastErrorMessage: expect.stringMatching(/press Retry to finish this job: it makes no second invoice/i) });
      said.push((mocks.fail.mock.lastCall![3] as { lastErrorMessage: string }).lastErrorMessage);
    }
    // "voided" would read as Xero refusing the invoice.
    for (const message of said) expect(message).not.toMatch(/void/i);
    // Only where every one on record was voided is the replacement's button on the row.
    expect(said.map((message) => message.includes("Record its replacement"))).toEqual([false, true]);
    expect(said.map((message) => message.includes("record the one you are keeping, then take the other out of Xero"))).toEqual([false, true]);
    // With none live, Retry finishes the job but puts nothing back: the message says so.
    expect(said.map((message) => message.endsWith(NO_LIVE_REVERSAL_ADVICE))).toEqual([false, true]);
    // There the invoice Xero gave this run may be the live one: it is named, and Retry is offered only once none is.
    expect(said.map((message) => message.includes(`(Xero id ${LATE_INVOICE_ID}, `))).toEqual([false, true]);
    // The panel shows only a message's first 200 characters, and hides a sentence whose cut-off id reads as a phone number.
    const shown = explainXeroFailure({ code: null, message: said[1], entityType: "INVOICE" });
    expect(shown.whatItMeans).toMatch(/Record its replacement.*only if none is live, press Retry/i);

    mocks.fail.mockClear();
    for (const outcome of ["same-invoice", "resolved-by-hand"] as const) {
      mocks.record.mockRejectedValue(new ReversalInvoiceNotRecordedError(outcome, {} as never));
      await expect(createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never)).rejects.toMatchObject({ outcome });
    }
    expect(mocks.fail).not.toHaveBeenCalled();
    expect(mocks.createPayment).not.toHaveBeenCalled();
  });

  it("MUTATION: a failure it cannot write leaves the outbox the error that names an unrecorded invoice; any other error gives way to the write's own (ALP-1102)", async () => {
    const down = new Error("Can't reach database server");
    mocks.fail.mockRejectedValue(down);
    const unrecorded = new ReversalInvoiceRecordFailedError("inv-1", false);
    // The outbox passes over a run that lost to another reversal: thrown on, its row would stay RUNNING with nobody to fail it.
    const lostToAnother = new ReversalInvoiceNotRecordedError("another-invoice", {} as never);
    for (const [error, thrown] of [[unrecorded, unrecorded], [lostToAnother, down], [new Error("Xero timed out"), down]]) {
      mocks.record.mockRejectedValue(error);
      await expect(createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never)).rejects.toBe(thrown);
    }
    expect(mocks.fail).toHaveBeenCalledTimes(3);
  });

  it("records the reversal's export manifest after completing: the sent line on a send, the stored request on a replay, nothing when voided", async () => {
    await expect(createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never)).resolves.toBe("inv-1");
    expect(mocks.recordManifest).toHaveBeenCalledTimes(1);
    expect(mocks.complete.mock.invocationCallOrder[0]!).toBeLessThan(mocks.recordManifest.mock.invocationCallOrder[0]!);
    const sentLine = (invoiceFrom(mocks.createInvoices.mock.calls[0]!).lineItems as unknown[])[0];
    expect(mocks.recordManifest).toHaveBeenCalledWith({
      paymentId: "pay-1",
      bookingId: PAYLOAD.bookingId,
      closeTaskId: "close-1",
      invoiceId: "inv-1",
      legacyKey: "payment:pay-1:card-refund-reversal:close-1",
      source: { kind: "BUILT", lines: [sentLine], taxRendering: BASELINE_XERO_TAX_RENDERING },
    });

    mocks.recordManifest.mockClear();
    mocks.linkFindFirst.mockImplementation(async (query: { where: { role: string } }) =>
      query.where.role === "CARD_REFUND_REVERSAL_INVOICE"
        ? { xeroObjectId: "inv-1", xeroObjectNumber: "INV-1", active: true, metadata: { documentDate: CLOSED_ON } }
        : null);
    await expect(createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-2") }, providers() as never)).resolves.toBe("inv-1");
    expect(mocks.recordManifest).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: "inv-1", source: { kind: "REPLAY", operationId: "op-2" } }));

    mocks.recordManifest.mockClear();
    mocks.linkFindFirst.mockResolvedValue({ xeroObjectId: "inv-void", active: false, metadata: {} });
    await expect(createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-3") }, providers() as never)).resolves.toBeNull();
    expect(mocks.recordManifest).not.toHaveBeenCalled();
  });

  it("#4632: hands the recorder the very rendering it sent the invoice with, resolved once, not a second resolve or the baseline", async () => {
    const rendering = { lineAmountTypes: LineAmountTypes.Inclusive, taxType: "OUTPUT3" };
    vi.mocked(resolveXeroTaxRendering).mockResolvedValueOnce(rendering);
    await expect(createXeroCardRefundReversalInvoice({ syncOperation: xeroClaim("op-1") }, providers() as never)).resolves.toBe("inv-1");
    expect(resolveXeroTaxRendering).toHaveBeenCalledTimes(1);
    const invoice = invoiceFrom(mocks.createInvoices.mock.calls[0]!);
    expect((invoice.lineItems as Array<Record<string, unknown>>)[0]).toMatchObject({ taxType: "OUTPUT3" });
    const source = (mocks.recordManifest.mock.calls[0]![0] as { source: { kind: string; lines: unknown[]; taxRendering: unknown } }).source;
    expect(source.kind).toBe("BUILT");
    expect(source.taxRendering).toBe(rendering);
    expect(source.lines).toEqual(invoice.lineItems);
  });

  it("queues one row per close, and will not queue another after the invoice was voided", async () => {
    const store = {
      xeroSyncOperation: { findFirst: vi.fn<() => Promise<{ id: string } | null>>(async () => null) },
      xeroObjectLink: { findFirst: vi.fn<() => Promise<{ id: string } | null>>(async () => null) },
    };
    const queued = await enqueueCardRefundReversalInvoiceOperation({
      paymentId: "pay-1",
      bookingId: "booking-abcdefgh",
      closeTaskId: "close-1",
      amountCents: 8_000,
      closedOn: CLOSED_ON,
      store: store as never,
    });
    expect(queued.queueOperationId).toBe("op-new");
    expect(mocks.start).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "payment:pay-1:card-refund-reversal:close-1",
        localModel: "Payment",
        localId: "pay-1",
      }),
    );

    store.xeroSyncOperation.findFirst.mockResolvedValue({ id: "op-old" });
    expect(
      (await enqueueCardRefundReversalInvoiceOperation({
        paymentId: "pay-1",
        bookingId: "booking-abcdefgh",
        closeTaskId: "close-1",
        amountCents: 8_000,
        closedOn: CLOSED_ON,
        store: store as never,
      })).queueOperationId,
    ).toBe("op-old");

    store.xeroSyncOperation.findFirst.mockResolvedValue(null);
    store.xeroObjectLink.findFirst.mockResolvedValue({ id: "link-void" });
    expect(
      (await enqueueCardRefundReversalInvoiceOperation({
        paymentId: "pay-1",
        bookingId: "booking-abcdefgh",
        closeTaskId: "close-1",
        amountCents: 8_000,
        closedOn: CLOSED_ON,
        store: store as never,
      })).queueOperationId,
    ).toBeNull();
  });

});
