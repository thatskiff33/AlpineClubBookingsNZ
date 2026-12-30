import { beforeEach, describe, expect, it, vi } from "vitest";
import { Invoice } from "xero-node";

/**
 * The parts of ALP-1343 (`INV-MONEY-059`) that need no database: what the
 * officer reads, and a Xero read that must never stop the member's own invoice
 * being saved. The rows, links and locks are proved on PostgreSQL in
 * `subscription-second-live-invoice.realdb.test.ts`.
 */
const db = vi.hoisted(() => ({
  memberSubscription: { findMany: vi.fn() },
  xeroObjectLink: { updateMany: vi.fn() },
}));
const callXeroApi = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/logger", () => ({ default: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/xero-api-client", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-client")),
  callXeroApi,
}));

import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import { explainXeroFailure } from "@/lib/xero-failure-explanation";
import { PRIMARY_INVOICE_REVIEW_ENTITY_TYPE } from "@/lib/xero-primary-invoice-review-task";
import { SECOND_LIVE_SUBSCRIPTION_INVOICE_CODE } from "@/lib/xero-operation-error-codes";
import { readVoidedOtherInvoices, retireVoidedOtherInvoices, secondLiveInvoiceMessage } from "@/lib/subscription-other-live-invoice";

const OTHER = "6d1f2a0e-3b7c-4f58-9a41-0c5e8b7d9f12";
const OWN = "b2c3d4e5-1f60-4a7b-8c9d-e0f1a2b3c4d5";
const session = { xero: {}, tenantId: "tenant" } as unknown as Parameters<typeof readVoidedOtherInvoices>[0];
const ask = (rowIds = ["row-1"]) => readVoidedOtherInvoices(session, { rowIds, invoiceId: OWN });

beforeEach(() => vi.resetAllMocks());

describe("what the officer reads", () => {
  // MUTATION: showing the number whatever it reads like blanks the whole message.
  it.each([
    ["INV-0101", "INV-0202", "INV-0101", "INV-0202"],
    ["INV-021234567", "INV-0202", OTHER, "INV-0202"],
    ["INV-0101", "20260700123", "INV-0101", OWN],
    [null, "INV-0202", OTHER, "INV-0202"],
  ])("names %s and %s so that the stored message survives redaction", (otherNumber, ownNumber, first, second) => {
    const message = secondLiveInvoiceMessage({ id: OTHER, number: otherNumber }, { id: OWN, number: ownNumber });
    expect(redactSensitiveText(message)).toBe(message);
    expect(message).toContain(`If ${first} already covers everyone billed on ${second}, void ${second} in Xero`);

    // Xero Operations shows it whole, and offers nothing to retry.
    const shown = explainXeroFailure({ code: SECOND_LIVE_SUBSCRIPTION_INVOICE_CODE, message, entityType: PRIMARY_INVOICE_REVIEW_ENTITY_TYPE });
    expect(shown).toMatchObject({ kind: "SECOND_LIVE_INVOICE", whatItMeans: message });
    expect(shown.nextStep).toContain("nothing to retry");
  });
});

describe("asking Xero whether the other invoice is still live", () => {
  it.each([
    [Invoice.StatusEnum.VOIDED, true],
    [Invoice.StatusEnum.DELETED, true],
    [Invoice.StatusEnum.PAID, false],
    [Invoice.StatusEnum.AUTHORISED, false],
  ])("%s is gone: %s", async (status, gone) => {
    db.memberSubscription.findMany.mockResolvedValue([{ xeroInvoiceId: OTHER }, { xeroInvoiceId: OTHER }]);
    callXeroApi.mockResolvedValue({ body: { invoices: [{ invoiceID: OTHER, status }] } });
    expect((await ask()).has(OTHER)).toBe(gone);
    // Two children on one family invoice cost one read.
    expect(callXeroApi).toHaveBeenCalledTimes(1);
  });

  it("never throws: an invoice Xero cannot be asked about counts as live", async () => {
    db.memberSubscription.findMany.mockResolvedValue([{ xeroInvoiceId: OTHER }]);
    callXeroApi.mockRejectedValue(new Error("Xero is down"));
    await expect(ask()).resolves.toEqual(new Set());
    db.memberSubscription.findMany.mockRejectedValue(new Error("no connection"));
    await expect(ask()).resolves.toEqual(new Set());
  });

  it("costs nothing where there is no other invoice", async () => {
    db.memberSubscription.findMany.mockResolvedValue([]);
    await ask();
    await ask([]);
    expect(db.memberSubscription.findMany).toHaveBeenCalledTimes(1);
    expect(callXeroApi).not.toHaveBeenCalled();
  });
});

it("retires only what Xero says is voided or deleted, and writes nothing for the rest", async () => {
  await retireVoidedOtherInvoices([{ invoiceID: OWN, status: Invoice.StatusEnum.PAID }, { status: Invoice.StatusEnum.VOIDED }]);
  expect(db.xeroObjectLink.updateMany).not.toHaveBeenCalled();
  await retireVoidedOtherInvoices([{ invoiceID: OTHER, status: Invoice.StatusEnum.VOIDED }, { invoiceID: OWN, status: Invoice.StatusEnum.AUTHORISED }]);
  expect(db.xeroObjectLink.updateMany).toHaveBeenCalledExactlyOnceWith({
    where: expect.objectContaining({ xeroObjectId: { in: [OTHER] }, active: true }),
    data: { active: false },
  });
});
