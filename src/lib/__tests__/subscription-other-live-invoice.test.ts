import { beforeEach, describe, expect, it, vi } from "vitest";
import { Invoice } from "xero-node";

/**
 * The decisions of ALP-1343 (`INV-MONEY-059`) that need no database: what the
 * officer reads, a Xero read that must never stop the member's own invoice
 * being saved, and, over a fake transaction, what is recorded, found, retired
 * and excluded. The rows, links and locks are proved on PostgreSQL in
 * `subscription-second-live-invoice.realdb.test.ts`.
 */
const db = vi.hoisted(() => ({
  memberSubscription: { findMany: vi.fn() },
  xeroObjectLink: { updateMany: vi.fn(), findMany: vi.fn() },
  $transaction: vi.fn(),
}));
const tx = vi.hoisted(() => ({
  membershipSubscriptionChargeCoverage: { findMany: async () => [] },
  $executeRaw: vi.fn(),
  memberSubscription: { findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
  xeroObjectLink: { findMany: vi.fn(), updateMany: vi.fn() },
  xeroSyncOperation: { findFirst: vi.fn(), create: vi.fn() },
}));
const upsertLink = vi.hoisted(() => vi.fn());
const createAuditLog = vi.hoisted(() => vi.fn());
const queueHostingReview = vi.hoisted(() => vi.fn());
const settleHosting = vi.hoisted(() => vi.fn());
const callXeroApi = vi.hoisted(() => vi.fn());
const settleVoidedBills = vi.hoisted(() => vi.fn());
vi.mock("@/lib/subscription-void-cover-settle", () => ({ settleVoidedChargesOfRow: settleVoidedBills }));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/member-money/doors", () => ({ resolveSubscriptionMoneyPostingContext: async () => ({}), lockSubscriptionCharges: vi.fn() }));
vi.mock("@/lib/logger", () => ({ default: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/xero-sync", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-sync")),
  upsertXeroObjectLink: upsertLink,
}));
vi.mock("@/lib/audit", () => ({ createAuditLog }));
vi.mock("@/lib/adult-member-hosting-review", () => ({ enqueueHostingCoverageReevaluationForMember: queueHostingReview }));
vi.mock("@/lib/adult-member-hosting-coverage-drain", () => ({ settleHostingCoverageAfterCommit: settleHosting }));
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland" }));
vi.mock("@/lib/xero-api-client", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-client")),
  callXeroApi,
}));

import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import { explainXeroFailure } from "@/lib/xero-failure-explanation";
import { PRIMARY_INVOICE_REVIEW_ENTITY_TYPE } from "@/lib/xero-primary-invoice-review-task";
import { SECOND_LIVE_SUBSCRIPTION_INVOICE_CODE } from "@/lib/xero-operation-error-codes";
import {
  excludeOtherSubscriptionInvoice, findOtherLiveInvoices, readRetiredOtherInvoiceIds,
  readVoidedOtherInvoices, recordOtherLiveInvoices, retireVoidedOtherInvoices, secondLiveInvoiceMessage,
} from "@/lib/subscription-other-live-invoice";

import { OTHER_SUBSCRIPTION_INVOICE_ROLE } from "@/lib/subscription-cover-facts";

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

/** The fake transaction, where the code asks for a real one. */
const store = tx as unknown as Parameters<typeof recordOtherLiveInvoices>[0];
const OTHER_LINKS = { localModel: "MemberSubscription", xeroObjectType: "SUBSCRIPTION", role: OTHER_SUBSCRIPTION_INVOICE_ROLE };

describe("recording the invoice a row is moved off", () => {
  const record = (rowIds = ["row-1"], voided: string[] = []) => recordOtherLiveInvoices(store, {
    rowIds, invoice: { id: OWN, number: "INV-0202" }, seasonYear: 2026, voidedInvoiceIds: new Set(voided),
  });
  beforeEach(() => {
    tx.memberSubscription.findMany.mockResolvedValue([{ id: "row-1", xeroInvoiceId: OTHER, xeroInvoiceNumber: "INV-0101" }]);
    tx.xeroObjectLink.findMany.mockResolvedValue([]);
    tx.xeroSyncOperation.findFirst.mockResolvedValue(null);
    upsertLink.mockResolvedValue({ active: true });
  });

  it("locks the rows, reads them again, then writes one link and one task", async () => {
    await record();
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.memberSubscription.findMany.mock.invocationCallOrder[0]!);
    expect(upsertLink).toHaveBeenCalledExactlyOnceWith({
      ...OTHER_LINKS, createOnly: true, localId: "row-1", xeroObjectId: OTHER, xeroObjectNumber: "INV-0101", metadata: { seasonYear: 2026 },
    }, { store: tx });
    expect(tx.xeroSyncOperation.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ data: expect.objectContaining({
      localId: "row-1", status: "FAILED", replayable: false, lastErrorCode: SECOND_LIVE_SUBSCRIPTION_INVOICE_CODE,
      correlationKey: `second-live-subscription-invoice:row-1:${[OTHER, OWN].sort().join(":")}`,
    }) }));
  });

  it("asks only for rows on an invoice other than this one", async () => {
    await record();
    expect(tx.memberSubscription.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ["row-1"] }, AND: [{ xeroInvoiceId: { not: null } }, { xeroInvoiceId: { not: OWN } }] },
    }));
  });

  it("writes nothing for an invoice read as voided, or one the app recorded as something else", async () => {
    await record(["row-1"], [OTHER]);
    tx.xeroObjectLink.findMany.mockResolvedValue([{ xeroObjectId: OTHER }]);
    await record();
    expect(upsertLink).not.toHaveBeenCalled();
    expect(tx.xeroSyncOperation.create).not.toHaveBeenCalled();
  });

  it("raises no task for a link already retired, or for a pair already told", async () => {
    upsertLink.mockResolvedValueOnce({ active: false });
    await record();
    expect(tx.xeroSyncOperation.findFirst).not.toHaveBeenCalled();
    await record();
    const { data: told } = tx.xeroSyncOperation.create.mock.calls[0]![0];
    tx.xeroSyncOperation.create.mockClear();
    // The task as it was raised: with the same words to say, nothing is written at all.
    tx.xeroSyncOperation.findFirst.mockResolvedValue({ id: "told", manuallyResolvedAt: null, lastErrorMessage: told.lastErrorMessage });
    await record();
    expect(tx.xeroSyncOperation.create).not.toHaveBeenCalled();
  });

  it("takes no lock where the charge covers no row", async () => {
    await record([]);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });
});

describe("the other invoices the holds read", () => {
  it("lists every active one by row, and looks at nothing else, such as the member's contact", async () => {
    db.xeroObjectLink.findMany.mockResolvedValue([
      { localId: "row-1", xeroObjectId: "a", xeroObjectNumber: "INV-1" },
      { localId: "row-1", xeroObjectId: "b", xeroObjectNumber: null },
      { localId: "row-2", xeroObjectId: "c", xeroObjectNumber: "INV-3" },
    ]);
    const client = db as unknown as Parameters<typeof findOtherLiveInvoices>[0];
    expect(await findOtherLiveInvoices(client)).toEqual(new Map([
      ["row-1", [{ id: "a", number: "INV-1" }, { id: "b", number: null }]],
      ["row-2", [{ id: "c", number: "INV-3" }]],
    ]));
    expect(db.xeroObjectLink.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { ...OTHER_LINKS, active: true } }));
    expect(db.memberSubscription.findMany).not.toHaveBeenCalled();
    await findOtherLiveInvoices(client, "row-2");
    expect(db.xeroObjectLink.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { ...OTHER_LINKS, active: true, localId: "row-2" } }));
  });

  it("reads the retired ones for one row, and asks nothing without a row", async () => {
    expect(await readRetiredOtherInvoiceIds(undefined)).toEqual(new Set());
    expect(db.xeroObjectLink.findMany).not.toHaveBeenCalled();
    db.xeroObjectLink.findMany.mockResolvedValue([{ xeroObjectId: OTHER }]);
    expect(await readRetiredOtherInvoiceIds("row-1")).toEqual(new Set([OTHER]));
    expect(db.xeroObjectLink.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { ...OTHER_LINKS, localId: "row-1", active: false } }));
  });
});

describe("an officer's exclusion", () => {
  const exclude = () => excludeOtherSubscriptionInvoice({ memberId: "tom", seasonYear: 2026, invoiceId: OTHER }, "officer");
  beforeEach(() => {
    db.$transaction.mockImplementation(async (work: (client: typeof tx) => unknown) => work(tx));
    tx.memberSubscription.findUnique.mockResolvedValue({ id: "row-1" });
    tx.xeroObjectLink.updateMany.mockResolvedValue({ count: 1 });
    tx.memberSubscription.updateMany.mockResolvedValue({ count: 0 });
  });

  it("locks the row before it claims the link, then writes one audit entry", async () => {
    expect(await exclude()).toBe(true);
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.xeroObjectLink.updateMany.mock.invocationCallOrder[0]!);
    expect(tx.xeroObjectLink.updateMany).toHaveBeenNthCalledWith(1, {
      where: { ...OTHER_LINKS, localId: "row-1", xeroObjectId: OTHER, active: true }, data: { active: false },
    });
    expect(createAuditLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ category: "payment", memberId: "officer", targetId: "tom", entityId: "row-1" }), tx);
    // The row was not on that invoice, so what the member owes has not changed.
    expect(queueHostingReview).not.toHaveBeenCalled();
    expect(settleHosting).not.toHaveBeenCalled();
  });

  it("asks, after it commits, whether a voided bill this invoice covered is owed again (ALP-1396)", async () => {
    db.$transaction.mockImplementation(async (work: (client: typeof tx) => unknown) => {
      const answer = await work(tx);
      expect(settleVoidedBills).not.toHaveBeenCalled();
      return answer;
    });
    await exclude();
    expect(settleVoidedBills).toHaveBeenCalledExactlyOnceWith({ memberId: "tom", seasonYear: 2026 });
  });

  it("clears a row still on that invoice, and has the member's hosting looked at again", async () => {
    tx.memberSubscription.updateMany.mockResolvedValue({ count: 1 });
    expect(await exclude()).toBe(true);
    expect(tx.memberSubscription.updateMany).toHaveBeenCalledWith({
      where: { id: "row-1", xeroInvoiceId: OTHER }, data: expect.objectContaining({ status: "NOT_INVOICED", xeroInvoiceId: null }),
    });
    expect(queueHostingReview).toHaveBeenCalledTimes(1);
    expect(settleHosting).toHaveBeenCalledTimes(1);
  });

  it("changes nothing where there is no season row, or no active link", async () => {
    tx.memberSubscription.findUnique.mockResolvedValueOnce(null);
    expect(await exclude()).toBe(false);
    expect(tx.xeroObjectLink.updateMany).not.toHaveBeenCalled();
    tx.xeroObjectLink.updateMany.mockResolvedValue({ count: 0 });
    expect(await exclude()).toBe(false);
    expect(tx.memberSubscription.updateMany).not.toHaveBeenCalled();
    expect(createAuditLog).not.toHaveBeenCalled();
    expect(settleVoidedBills).not.toHaveBeenCalled();
  });
});
