import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ALP-1312 (`INV-INT-058`): an officer's Retry of a booking invoice's missing card
 * payment links it only once it is on the invoice in Xero, and closes on a payment
 * known by its amount alone only with finance asked. The same on real PostgreSQL:
 * `xero-card-payment-recovery.realdb.test.ts`.
 */
const mocks = vi.hoisted(() => ({
  getInvoice: vi.fn(),
  createPayments: vi.fn(),
  callXeroApi: vi.fn(),
  completeXeroSyncOperation: vi.fn(),
  failXeroSyncOperation: vi.fn(),
  raiseTask: vi.fn(),
  otherWritersLinks: vi.fn(),
  repairSends: vi.fn(),
  otherSends: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/xero-api-client", () => ({
  getAuthenticatedXeroClient: async () => ({ xero: { accountingApi: { getInvoice: mocks.getInvoice, createPayments: mocks.createPayments } }, tenantId: "tenant" }),
  callXeroApi: mocks.callXeroApi,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    payment: { findUnique: async () => ({ stripePaymentIntentId: "pi_card" }), findUniqueOrThrow: async () => ({ bookingId: "book_1" }) },
    paymentTransaction: { findMany: async () => [{ id: "txn_card", kind: "PRIMARY", stripePaymentIntentId: "pi_card" }, { id: "txn_old", kind: "PRIMARY", stripePaymentIntentId: "pi_old" }, { id: "txn_release", kind: "ADDITIONAL", stripePaymentIntentId: "pi_release" }, { id: "txn_cash", kind: "ADDITIONAL", stripePaymentIntentId: null }] },
    xeroObjectLink: { findMany: () => mocks.otherWritersLinks() },
    xeroSyncOperation: { findMany: (args: { where: { idempotencyKey?: string } }) => (args.where.idempotencyKey ? mocks.repairSends() : mocks.otherSends(args)) },
  },
}));
vi.mock("@/lib/xero-sync", () => ({ startXeroSyncOperation: async () => ({ id: "op_payment" }), completeXeroSyncOperation: mocks.completeXeroSyncOperation, failXeroSyncOperation: mocks.failXeroSyncOperation }));
vi.mock("@/lib/xero-mappings", () => ({ getAccountMapping: async () => "606", getResolvedAccountMapping: vi.fn() }));
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland" }));
vi.mock("@/lib/xero-primary-invoice-review-task", () => ({ raisePrimaryInvoiceReviewTask: mocks.raiseTask }));

import { cardPaymentGone, cardPaymentNotChecked } from "@/lib/xero-card-payment-not-confirmed";
import { explainXeroFailure } from "@/lib/xero-failure-explanation";
import { createXeroPaymentForInvoice } from "@/lib/xero-invoice-payments";
import { markXeroWriteUnanswered } from "@/lib/xero-json";
import { unfinishedStepsMessage } from "@/lib/xero-sync-error-text";
import { confirmRepairPayment, findRepairPayment, closingOnRepairPayment, repairFailureFields } from "@/lib/xero-unfinished-card-invoice";

const CENTS = 5_997;
const repair = { invoiceId: "inv_1", linkRole: "INVOICE_PAYMENT", amountCents: CENTS, reference: "Club invoice payment pay_1", idempotencyKey: "payment:pay_1:invoice-payment:v1" };
const operation = { localModel: "Payment", localId: "pay_1", requestPayload: null };
const onInvoice = (...payments: object[]) => ({ body: { invoices: [{ invoiceID: "inv_1", payments }] } });
const there = (over: object = {}) => ({ paymentID: "xpay_1", amount: 59.97, status: "AUTHORISED", ...over });

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.callXeroApi.mockImplementation((call: () => unknown) => call());
  mocks.createPayments.mockResolvedValue({ body: { payments: [{ paymentID: "xpay_1" }] } });
  mocks.otherWritersLinks.mockResolvedValue([]);
  mocks.repairSends.mockResolvedValue([]);
  mocks.otherSends.mockResolvedValue([]);
});

describe("the look after an answered card payment", () => {
  const send = (localModel = "Payment") =>
    createXeroPaymentForInvoice({ ...repair, localModel, localId: "pay_1", role: repair.linkRole, metadata: {}, confirmAnswered: confirmRepairPayment(localModel, repair) });

  it("reads the invoice once, counted like every other read, and only then links the payment", async () => {
    mocks.getInvoice.mockResolvedValue(onInvoice(there()));
    await expect(send()).resolves.toBe("xpay_1");
    expect(mocks.getInvoice).toHaveBeenCalledTimes(1);
    expect(mocks.callXeroApi.mock.calls.map(([, meta]) => [meta.operation, meta.resourceType])).toEqual([["createPayments", "PAYMENT"], ["getInvoice", "INVOICE"]]);
    expect(mocks.getInvoice.mock.invocationCallOrder[0]).toBeLessThan(mocks.completeXeroSyncOperation.mock.invocationCallOrder[0]!);
  });

  it.each([
    ["is not on the invoice", []],
    ["is there as deleted", [there({ status: "DELETED" })]],
    ["is another of the same cents", [there({ paymentID: "xpay_other" })]],
  ])("MUTATION: links nothing where the answered payment %s", async (_what, payments) => {
    mocks.getInvoice.mockResolvedValue(onInvoice(...payments));
    await expect(send()).rejects.toMatchObject({ code: "CARD_PAYMENT_NOT_ON_INVOICE", message: expect.stringMatching(/no longer on the invoice.*again after ten minutes/) });
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
    expect(mocks.failXeroSyncOperation).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: links nothing where the answered payment is there one cent out", async () => {
    mocks.getInvoice.mockResolvedValue(onInvoice(there({ amount: 59.96 })));
    await expect(send()).rejects.toThrow(/different amount/);
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("MUTATION: links nothing, and says the payment may be in Xero, where the invoice cannot be read", async () => {
    const cause = Object.assign(new Error("Service Unavailable"), { response: { statusCode: 503 } });
    mocks.getInvoice.mockRejectedValue(cause);
    const error = await send().catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ code: "XERO_WRITE_UNANSWERED", cause });
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
    expect(repairFailureFields(error, false)).toEqual({ lastErrorCode: "XERO_WRITE_UNANSWERED", lastErrorMessage: expect.stringMatching(/^Xero accepted the card payment/) });
  });

  it("MUTATION: looks at nothing where Xero refused the payment", async () => {
    mocks.createPayments.mockRejectedValue(new Error("Refused"));
    await expect(send()).rejects.toThrow("Refused");
    expect(mocks.getInvoice).not.toHaveBeenCalled();
  });

  it("is asked for a booking's own invoice only", async () => {
    expect(confirmRepairPayment("BookingModification", repair)).toBeUndefined();
    await expect(send("BookingModification")).resolves.toBe("xpay_1");
    expect(mocks.getInvoice).not.toHaveBeenCalled();
  });

  it("MUTATION: a payment found gone is not one that may be in Xero, whatever the row said before", async () => {
    mocks.getInvoice.mockResolvedValue(onInvoice());
    const error = await send().catch((thrown: unknown) => thrown);
    expect(repairFailureFields(error, true)).toEqual({ lastErrorCode: "CARD_PAYMENT_NOT_ON_INVOICE", lastErrorMessage: expect.stringMatching(/^Xero answered with a card payment/) });
  });
});

describe("a row whose payment could not be looked for", () => {
  it("MUTATION: keeps saying Xero accepted it, and that Retry is safe, when the next Retry stops too", () => {
    const first = repairFailureFields(cardPaymentNotChecked(new Error("503")), false);
    const next = repairFailureFields(new Error("Service Unavailable"), true, first.lastErrorMessage);
    expect(next).toEqual({ lastErrorCode: "XERO_WRITE_UNANSWERED", lastErrorMessage: expect.stringMatching(/^Xero accepted the card payment.*The last Retry stopped here: Service Unavailable$/) });
    expect(next.lastErrorMessage).not.toContain("timed out");
    expect(explainXeroFailure({ entityType: "INVOICE", code: next.lastErrorCode, message: next.lastErrorMessage, documentInXero: true })).toMatchObject({ kind: "CARD_PAYMENT_NOT_CHECKED", nextStep: expect.stringMatching(/^Press Retry/) });
    // The same where the invoice checks that run first are what stopped it.
    expect(unfinishedStepsMessage("Not finished.", { unansweredStep: cardPaymentNotChecked(undefined) })).toMatch(/^Not finished\. Xero accepted the card payment/);
    // Nor does an earlier try's stored error, which the payload still holds, take its place (ALP-1270 marks it).
    const earlierTry = markXeroWriteUnanswered(JSON.stringify({ response: { statusCode: 503 } }));
    expect(unfinishedStepsMessage("Not finished.", { paymentError: earlierTry, unansweredStep: cardPaymentNotChecked(undefined) })).toMatch(/^Not finished\. Xero accepted the card payment/);
    // A row with no such message is one Xero never answered, as before.
    expect(repairFailureFields(new Error("Service Unavailable"), true, "Refused").lastErrorMessage).toContain("timed out");
  });
});

describe("the payment's own row, which can outlast the invoice's", () => {
  it.each([cardPaymentGone(), cardPaymentNotChecked(undefined)])("MUTATION: says how to close it once the invoice's operation has closed ($code)", ({ code, message }) => {
    const nextStep = (entityType: string) => explainXeroFailure({ entityType, code, message }).nextStep;
    expect(nextStep("PAYMENT")).toContain("If that operation has closed, use “Resolve (fixed in Xero)” on this one.");
    expect(nextStep("INVOICE")).not.toContain("Resolve");
  });
});

describe("what a Retry closes on", () => {
  it("MUTATION: the app's own reference first, though a payment of the same cents is there", async () => {
    mocks.getInvoice.mockResolvedValue(onInvoice(there({ paymentID: "xpay_bank" }), there({ paymentID: "xpay_ours", reference: "Stripe pi_card" })));
    const found = await findRepairPayment(operation, repair);
    expect(found).toMatchObject({ paymentId: "xpay_ours", amountCents: CENTS, reference: "Stripe pi_card" });
    await closingOnRepairPayment("pay_1", "inv_1", found!);
    expect(mocks.raiseTask).not.toHaveBeenCalled();
  });

  it("MUTATION: a payment of the same cents alone is unproven, and finance is asked", async () => {
    // Xero types this field as text and sends it as a Date (`xero-provider-dates.ts`).
    mocks.getInvoice.mockResolvedValue(onInvoice(there({ paymentID: "xpay_bank", date: new Date("2026-06-29T00:00:00.000Z") })));
    const found = await findRepairPayment(operation, repair);
    expect(found).toMatchObject({ paymentId: "xpay_bank", amountCents: CENTS, unproven: true, date: "2026-06-29", extraLinks: [{ xeroObjectId: "xpay_bank", createOnly: true }] });
    expect(found).not.toHaveProperty("reference");
    await closingOnRepairPayment("pay_1", "inv_1", found!, "officer");
    expect(mocks.raiseTask).toHaveBeenCalledExactlyOnceWith({ kind: "UNPROVEN_CARD_PAYMENT", bookingId: "book_1", xeroInvoiceId: "inv_1", gapCents: CENTS, xeroPaymentId: "xpay_bank", xeroPaymentDate: "2026-06-29", figures: { xeroPaymentId: "xpay_bank" }, createdByMemberId: "officer" });
  });

  it.each([
    ["another writer linked as its own", [{ xeroObjectId: "xpay_bank" }], null],
    ["was on the invoice before an officer named it", [], { paymentIdsOnNamedInvoice: ["xpay_bank"] }],
  ])("MUTATION: a payment of the same cents that %s is not taken", async (_what, otherLinks, requestPayload) => {
    mocks.getInvoice.mockResolvedValue(onInvoice(there({ paymentID: "xpay_bank" })));
    mocks.otherWritersLinks.mockResolvedValue(otherLinks);
    await expect(findRepairPayment({ ...operation, requestPayload }, repair)).resolves.toBeNull();
  });

  it("MUTATION: a payment under one of the booking's additional captures is that one's, not this card payment, though nothing links it", async () => {
    mocks.getInvoice.mockResolvedValue(onInvoice(there({ paymentID: "xpay_release", reference: "Stripe pi_release" })));
    await expect(findRepairPayment(operation, repair)).resolves.toBeNull();
  });

  it("MUTATION: one under an earlier primary capture, which an old link does not name, may be ours: nothing is sent beside it", async () => {
    mocks.getInvoice.mockResolvedValue(onInvoice(there({ paymentID: "xpay_old", reference: "Stripe pi_old" })));
    await expect(findRepairPayment(operation, repair)).resolves.toMatchObject({ paymentId: "xpay_old", unproven: true });
  });

  const release = (over: object = {}) => ({ requestPayload: { payments: [{ invoice: { invoiceID: "inv_1" }, amount: 59.97, reference: "Stripe pi_card", ...over }] } });
  it.each([
    ["of the same invoice, cents and reference", release(), true],
    ["of other cents", release({ amount: 59.96 }), false],
    ["on another invoice", release({ invoice: { invoiceID: "inv_2" } }), false],
    ["under another reference", release({ reference: "Stripe pi_release" }), false],
    ["that Xero refused outright", { ...release(), responsePayload: { response: { statusCode: 400 } } }, false],
    ["that Xero answered with a fault of its own", { ...release(), responsePayload: { response: { statusCode: 503 } } }, true],
  ])("MUTATION: beside another writer's unrecorded send %s, one under our reference is unproven: %s", async (_what, sent, unproven) => {
    mocks.getInvoice.mockResolvedValue(onInvoice(there({ reference: "Stripe pi_card" })));
    mocks.otherSends.mockResolvedValue([sent]);
    const found = await findRepairPayment(operation, repair);
    expect(found?.unproven ?? false).toBe(unproven);
    // No receipt is kept of an unproven one as this card payment's.
    expect(found?.reference).toBe(unproven ? undefined : "Stripe pi_card");
    expect(mocks.otherSends).toHaveBeenCalledWith(expect.objectContaining({ where: { direction: "OUTBOUND", entityType: "PAYMENT", localModel: "PaymentTransaction", localId: { in: ["txn_card", "txn_old", "txn_release", "txn_cash"] }, xeroObjectId: null } }));
  });
});
